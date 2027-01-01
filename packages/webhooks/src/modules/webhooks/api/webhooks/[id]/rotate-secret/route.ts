import { z } from 'zod'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { LockMode } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { generateWebhookSecret } from '@open-mercato/shared/lib/webhooks'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
import { emitWebhooksEvent } from '../../../../events'
import { tryResolve } from '../../../../lib/tryResolve'
import { findScopedWebhook, json, resolveWebhookRequestScope } from '../../../helpers'

const logger = createLogger('webhooks').child({ component: 'secret-rotation' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['webhooks.secrets'] },
}

interface RouteContext {
  params: Promise<{ id: string }>
  auth?: AuthContext | null
}

const rotateSecretResponseSchema = z.object({
  success: z.literal(true),
  secret: z.string(),
  previousSecretSetAt: z.string().nullable(),
})

const errorSchema = z.object({ error: z.string() })

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const scope = await resolveWebhookRequestScope(request, context.auth)
  if (scope instanceof Response) return scope

  const params = await context.params
  const em = scope.em.fork()

  let rotationResult:
    | { status: 'not_found' }
    | {
        status: 'rotated'
        webhookId: string
        organizationId: string
        tenantId: string
        secret: string
        previousSecretSetAt: string | null
      }

  try {
    rotationResult = await em.transactional(async (tx) => {
      const webhook = await findScopedWebhook(tx, scope, params.id, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
      })
      if (!webhook) {
        return { status: 'not_found' as const }
      }

      await enforceCommandOptimisticLockWithGuards(scope.container, {
        resourceKind: 'webhooks.endpoint',
        resourceId: webhook.id,
        current: webhook.updatedAt ?? null,
        request,
      })

      webhook.previousSecret = webhook.secret
      webhook.previousSecretSetAt = new Date()
      webhook.secret = generateWebhookSecret()
      await tx.flush()
      const audit = tryResolve<ActionLogService>(scope.container, 'actionLogService')
      await audit?.log({
        actorUserId: scope.auth?.sub ?? null,
        tenantId: webhook.tenantId,
        organizationId: webhook.organizationId,
        commandId: 'webhooks.secret.rotated',
        resourceKind: 'webhooks.endpoint',
        resourceId: webhook.id,
      }, tx)

      return {
        status: 'rotated' as const,
        webhookId: webhook.id,
        organizationId: webhook.organizationId,
        tenantId: webhook.tenantId,
        secret: webhook.secret,
        previousSecretSetAt: webhook.previousSecretSetAt?.toISOString() ?? null,
      }
    })
  } catch (err) {
    if (isCrudHttpError(err)) return json(err.body, { status: err.status })
    throw err
  }

  if (rotationResult.status === 'not_found') {
    return json({ error: 'Webhook not found' }, { status: 404 })
  }

  const rateLimiter = tryResolve<{ trustProxyDepth?: number }>(scope.container, 'rateLimiterService')
  const clientIp = getClientIp(request, rateLimiter?.trustProxyDepth ?? 0)
  logger.info('Webhook signing secret rotated', {
    actorId: scope.auth?.sub ?? null,
    tenantId: rotationResult.tenantId,
    organizationId: rotationResult.organizationId,
    webhookId: rotationResult.webhookId,
    clientIp,
  })

  await emitWebhooksEvent('webhooks.secret.rotated', {
    webhookId: rotationResult.webhookId,
    organizationId: rotationResult.organizationId,
    tenantId: rotationResult.tenantId,
  })

  return json({
    success: true,
    secret: rotationResult.secret,
    previousSecretSetAt: rotationResult.previousSecretSetAt,
  })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Rotate webhook secret',
  description: 'Generates a new webhook signing secret and keeps the previous secret available for dual-sign verification.',
  methods: {
    POST: {
      summary: 'Rotate secret',
      description: 'Returns the new secret once. Store it immediately; future reads only expose a masked value.',
      pathParams: z.object({ id: z.string().uuid() }),
      responses: [{ status: 200, description: 'Secret rotated', schema: rotateSecretResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Webhook not found', schema: errorSchema },
        { status: 409, description: 'Optimistic lock conflict', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
  },
}
