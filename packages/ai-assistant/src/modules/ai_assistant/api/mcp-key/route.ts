import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportAiAssistantError } from '../../lib/report-ai-assistant-error'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getPasswordHasher, PasswordHasherBusyError } from '@open-mercato/shared/lib/auth/passwordHasher'
import { getAiKeyOwnerAuth, getAiRequestContainer } from '../request-scope'
import { createApiKey } from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getUserRoleIds } from '../../lib/user-role-ids'

const logger = createLogger('ai_assistant')
const DEFAULT_MCP_KEY_TTL_DAYS = 90
const MAX_MCP_KEY_TTL_DAYS = 365

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['api_keys.create'] },
}

const bodySchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional().nullable(),
  ttlDays: z.number().int().min(1).max(MAX_MCP_KEY_TTL_DAYS).optional(),
  expiresAt: z.coerce.date().optional(),
  password: z.string().min(1).max(256).optional(),
})

/**
 * POST /api/ai_assistant/mcp-key
 *
 * Creates a persistent MCP API key (`omk_...`) for use in `.mcp.json`. Unlike a
 * raw `POST /api/api_keys/keys` call — which assigns no roles unless the client
 * passes them — this endpoint resolves the **caller's own roles** server-side
 * and binds the key to the caller, so its role grants remain bounded by the
 * user's effective ACL.
 */
export async function POST(req: NextRequest) {
  const auth = await getAiKeyOwnerAuth(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const raw = await req.json().catch(() => ({}))
    const parsed = bodySchema.safeParse(raw ?? {})
    if (!parsed.success) {
      const { t } = await resolveTranslations()
      return NextResponse.json({ error: t('ai_assistant.errors.invalidKeyRequest') }, { status: 400 })
    }
    const body = parsed.data

    if (auth.isApiKey || !auth.tenantId) {
      const { t } = await resolveTranslations()
      return NextResponse.json({ error: t('api.errors.forbidden') }, { status: 403 })
    }
    const container = await getAiRequestContainer(req)
    const em = container.resolve<EntityManager>('em')

    if (typeof em?.findOne === 'function') {
      const user = await em.findOne(User, { id: auth.sub, tenantId: auth.tenantId, deletedAt: null })
      if (user?.passwordHash) {
        if (!body.password) {
          const { t } = await resolveTranslations()
          return NextResponse.json({ error: t('api.errors.forbidden') }, { status: 403 })
        }
        let verified = false
        try {
          verified = await getPasswordHasher().verify(body.password, user.passwordHash)
        } catch (verifyErr) {
          if (verifyErr instanceof PasswordHasherBusyError) {
            const { t } = await resolveTranslations()
            return NextResponse.json(
              { error: t('ai_assistant.errors.serviceBusy', 'Authentication service is busy. Please try again shortly.') },
              { status: 503 },
            )
          }
          throw verifyErr
        }
        if (!verified) {
          const { t } = await resolveTranslations()
          return NextResponse.json({ error: t('api.errors.forbidden') }, { status: 403 })
        }
      } else if (user && body.password !== undefined) {
        const { t } = await resolveTranslations()
        return NextResponse.json({ error: t('api.errors.forbidden') }, { status: 403 })
      } else if (user && !user.passwordHash) {
        const sudoService = tryResolve<{
          validateToken?: (token: string, target: string, opts?: Record<string, unknown>) => Promise<boolean>
        }>(container, 'sudoChallengeService')
        if (sudoService?.validateToken) {
          const sudoToken = req.headers.get('x-sudo-token') ?? ''
          const sudoValid = sudoToken
            ? await sudoService.validateToken(sudoToken, 'api_keys.create', {
                expectedUserId: auth.sub,
                tenantId: auth.tenantId,
                organizationId: auth.orgId ?? null,
              })
            : false
          if (!sudoValid) {
            const { t } = await resolveTranslations()
            return NextResponse.json({ error: t('api.errors.forbidden') }, { status: 403 })
          }
        }
      }
    }

    const now = Date.now()
    const maxExpiryMs = now + MAX_MCP_KEY_TTL_DAYS * 24 * 60 * 60 * 1000
    const defaultExpiryMs = now + (body.ttlDays ?? DEFAULT_MCP_KEY_TTL_DAYS) * 24 * 60 * 60 * 1000
    const requestedExpiryMs = body.expiresAt ? body.expiresAt.getTime() : defaultExpiryMs
    if (!Number.isFinite(requestedExpiryMs) || requestedExpiryMs <= now || requestedExpiryMs > maxExpiryMs) {
      const { t } = await resolveTranslations()
      return NextResponse.json({ error: t('ai_assistant.errors.invalidKeyRequest') }, { status: 400 })
    }
    const expiresAt = new Date(requestedExpiryMs)

    const roleIds = await getUserRoleIds(em, auth.sub, auth.tenantId)

    const { record, secret } = await createApiKey(em, {
      name: body.name ?? `MCP Config - ${new Date().toISOString().slice(0, 10)}`,
      description: body.description ?? 'Generated from AI Assistant settings for MCP client',
      tenantId: auth.tenantId ?? null,
      organizationId: auth.orgId ?? null,
      roles: roleIds,
      createdBy: auth.sub,
      sessionUserId: auth.sub,
      expiresAt,
    })

    return NextResponse.json({
      id: record.id,
      name: record.name,
      keyPrefix: record.keyPrefix,
      secret,
      tenantId: record.tenantId ?? null,
      organizationId: record.organizationId ?? null,
      roles: roleIds,
      expiresAt: (record.expiresAt ?? expiresAt).toISOString(),
    }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    reportAiAssistantError(error, 'ai_assistant.mcp_key_post_failed')
    logger.error('MCP Key — Error', { err: error })
    return NextResponse.json(
      { error: 'Failed to create MCP API key' },
      { status: 500 },
    )
  }
}

const responseSchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  secret: z.string().describe('Full API key value (omk_...). Shown once.'),
  tenantId: z.string().uuid().nullable(),
  organizationId: z.string().uuid().nullable(),
  roles: z.array(z.string()).describe('Role ids inherited from the calling user.'),
  expiresAt: z.string().datetime().describe('ISO-8601 expiration timestamp (default 90 days, max 365 days).'),
})

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Create MCP API key',
  description:
    'Creates a time-limited MCP API key (default 90 days, max 365 days) that inherits the calling user\'s roles, requiring password confirmation for password-authenticated accounts.',
  methods: {
    POST: {
      summary: 'Generate MCP API key',
      description:
        'Generates a time-limited `omk_` API key scoped to the calling user\'s tenant/organization and carrying the caller\'s own roles.',
      requestBody: {
        contentType: 'application/json',
        schema: bodySchema,
      },
      responses: [
        { status: 200, description: 'API key created', schema: responseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid key request or expiry outside allowed bounds', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden or password verification failed', schema: errorSchema },
        { status: 500, description: 'Failed to create MCP API key', schema: errorSchema },
      ],
    },
  },
}
