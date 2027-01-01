import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createWebhookDelivery, processWebhookDeliveryJob } from '../../../../lib/delivery'
import { isWebhookIntegrationEnabled } from '../../../../lib/integration-state'
import { canRevealWebhookCredentialHeaders, findScopedDelivery, findScopedWebhook, json, resolveWebhookRequestScope, serializeDeliveryDetail } from '../../../helpers'

export const MAX_TEST_DELIVERY_TIMEOUT_MS = 10_000
const TEST_EVENT_PREFIX = 'webhooks.test.'
const DEFAULT_TEST_EVENT_TYPE = 'webhooks.test.ping'

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['webhooks.test'],
    rateLimit: {
      points: 20,
      duration: 60,
      keyPrefix: 'webhooks:test',
    },
  },
}

interface RouteContext {
  params: Promise<{ id: string }>
  auth?: AuthContext | null
}

const requestBodySchema = z.object({
  eventType: z.string().min(1).max(255).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
}).strict()

const testResponseSchema = z.object({
  success: z.literal(true),
  delivery: z.object({
    id: z.string(),
    webhookId: z.string(),
    eventType: z.string(),
    messageId: z.string(),
    status: z.string(),
    responseStatus: z.number().nullable(),
    errorMessage: z.string().nullable(),
    attemptNumber: z.number(),
    maxAttempts: z.number(),
    targetUrl: z.string(),
    durationMs: z.number().nullable(),
    enqueuedAt: z.string(),
    lastAttemptAt: z.string().nullable(),
    deliveredAt: z.string().nullable(),
    createdAt: z.string(),
    payload: z.record(z.string(), z.unknown()),
    responseBody: z.string().nullable(),
    responseHeaders: z.record(z.string(), z.string()).nullable(),
    nextRetryAt: z.string().nullable(),
    updatedAt: z.string(),
  }),
})

const errorSchema = z.object({ error: z.string() })

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const scope = await resolveWebhookRequestScope(request, context.auth)
  if (scope instanceof Response) return scope

  const { translate } = await resolveTranslations()
  const params = await context.params
  // Keep the test delivery's flushes separate from the request's pending changes.
  const em = scope.em.fork()
  const webhook = await findScopedWebhook(em, scope, params.id)

  if (!webhook) {
    return json({ error: translate('webhooks.errors.notFound', 'Webhook not found') }, { status: 404 })
  }

  const integrationEnabled = await isWebhookIntegrationEnabled(em, {
    tenantId: webhook.tenantId,
    organizationId: webhook.organizationId,
  })
  if (!integrationEnabled) {
    return json({ error: translate('webhooks.errors.integrationDisabled', 'Custom Webhooks integration is disabled') }, { status: 409 })
  }

  const parsed = requestBodySchema.safeParse(await request.json().catch(() => ({})))
  if (!parsed.success) {
    return json({ error: translate('webhooks.errors.invalidRequest', 'Invalid request payload'), details: parsed.error.flatten() }, { status: 400 })
  }

  const eventType = parsed.data.eventType ?? DEFAULT_TEST_EVENT_TYPE
  if (!eventType.startsWith(TEST_EVENT_PREFIX)) {
    const rbacService = scope.container.resolve('rbacService') as RbacService
    const canManage = scope.auth?.sub
      ? await rbacService.userHasAllFeatures(scope.auth.sub, ['webhooks.manage'], {
          tenantId: webhook.tenantId,
          organizationId: webhook.organizationId,
        })
      : false
    if (!canManage) {
      return json(
        { error: translate('webhooks.errors.customEventPermission', 'Custom non-test event types require webhooks.manage permission') },
        { status: 403 },
      )
    }
  }

  const revealSecrets = await canRevealWebhookCredentialHeaders(scope.container, scope.auth, webhook)
  const delivery = await createWebhookDelivery({
    em,
    webhook,
    eventId: eventType,
    payload: parsed.data.payload ?? {
      ping: true,
      test: true,
      webhookId: webhook.id,
      testedAt: new Date().toISOString(),
    },
  })

  await processWebhookDeliveryJob(em, {
    deliveryId: delivery.id,
    tenantId: delivery.tenantId,
    organizationId: delivery.organizationId,
  }, {
    scheduleRetries: false,
    resolver: scope.container,
    timeoutMs: MAX_TEST_DELIVERY_TIMEOUT_MS,
  })

  // The worker updated the delivery outside the identity map that still holds the queued row.
  const completed = await findScopedDelivery(em.fork(), scope, delivery.id)
  if (!completed) return json({ error: translate('webhooks.errors.deliveryNotFound', 'Delivery not found') }, { status: 404 })

  return json({
    success: true,
    delivery: serializeDeliveryDetail(completed, revealSecrets),
  })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Send test webhook delivery',
  description: 'Creates and sends a synchronous test delivery for a webhook endpoint.',
  methods: {
    POST: {
      summary: 'Test webhook',
      description: 'Creates a synthetic event payload and delivers it immediately without using the queue. Non-test event types outside the webhooks.test.* namespace require webhooks.manage.',
      pathParams: z.object({ id: z.string().uuid() }),
      requestBody: {
        contentType: 'application/json',
        schema: requestBodySchema,
        description: 'Optional custom event type and payload for the test delivery.',
      },
      responses: [{ status: 200, description: 'Test delivery result', schema: testResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid request payload', schema: errorSchema },
        { status: 403, description: 'Forbidden — organization scope denied or custom non-test event type requires webhooks.manage', schema: errorSchema },
        { status: 409, description: 'Webhook integration disabled', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Webhook not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
      ],
    },
  },
}
