import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportAiAssistantError } from '../../lib/report-ai-assistant-error'
import { checkAiChatRateLimit } from '../../lib/rate-limit'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAiRequestAuth, getAiRequestContainer } from '../request-scope'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  generateSessionToken,
  createSessionApiKey,
} from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getUserRoleIds } from '../../lib/user-role-ids'

const logger = createLogger('ai_assistant')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['ai_assistant.view'] },
}

const SESSION_TTL_MINUTES = 120 // 2 hours

/**
 * POST /api/ai_assistant/session-key
 *
 * Creates an ephemeral session API key for programmatic LLM access.
 * The key inherits the user's permissions and expires after 2 hours.
 */
export async function POST(req: NextRequest) {
  const auth = await getAiRequestAuth(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    if (auth.isApiKey || !auth.tenantId) {
      const { t } = await resolveTranslations()
      return NextResponse.json({ error: t('api.errors.forbidden') }, { status: 403 })
    }
    const container = await getAiRequestContainer(req)
    const limited = await checkAiChatRateLimit({ req, container, userId: auth.sub, tenantId: auth.tenantId })
    if (limited) return limited
    const em = container.resolve<EntityManager>('em')

    // Get user's role IDs from database
    const userRoleIds = await getUserRoleIds(em, auth.sub, auth.tenantId)

    // Generate session token and create ephemeral key
    const sessionToken = generateSessionToken()
    const expiresAt = new Date(Date.now() + SESSION_TTL_MINUTES * 60 * 1000)

    await createSessionApiKey(em, {
      sessionToken,
      userId: auth.sub,
      userRoles: userRoleIds,
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
      ttlMinutes: SESSION_TTL_MINUTES,
      ownerSessionId: auth.sid ?? null,
    }, {
      encryptionService: tryResolve<TenantDataEncryptionService>(container, 'tenantEncryptionService'),
    })

    return NextResponse.json({
      sessionToken,
      expiresAt: expiresAt.toISOString(),
    }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    reportAiAssistantError(error, 'ai_assistant.session_key_post_failed')
    logger.error('Session Key — Error', { err: error })
    return NextResponse.json(
      { error: 'Failed to create session key' },
      { status: 500 }
    )
  }
}

// OpenAPI documentation
const responseSchema = z.object({
  sessionToken: z.string().describe('Ephemeral session token for MCP tool calls'),
  expiresAt: z.string().describe('ISO 8601 timestamp when the token expires'),
})

const errorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  summary: 'Create session API key',
  description:
    'Creates an ephemeral session API key for programmatic LLM access to MCP tools. The key inherits the authenticated user\'s permissions and expires after 2 hours.',
  methods: {
    POST: {
      summary: 'Generate session key',
      description:
        'Generates a new session token that can be included in MCP tool calls via the _sessionToken parameter. The token inherits the calling user\'s roles and organization context.',
      responses: [
        {
          status: 200,
          description: 'Session key created successfully',
          schema: responseSchema,
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized, or the session has ended', schema: errorSchema },
        { status: 500, description: 'Failed to create session key', schema: errorSchema },
      ],
    },
  },
}
