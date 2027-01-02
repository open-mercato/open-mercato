import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportAiAssistantError } from '../../lib/report-ai-assistant-error'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAiKeyOwnerAuth, getAiRequestContainer } from '../request-scope'
import type {
  CreateApiKeyCommandResult,
  CreatePersonalApiKeyCommandInput,
} from '@open-mercato/core/modules/api_keys/commands/keys'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getUserRoleIds } from '../../lib/user-role-ids'

const logger = createLogger('ai_assistant')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['api_keys.create'] },
}

const bodySchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional().nullable(),
})

/**
 * POST /api/ai_assistant/mcp-key
 *
 * Creates a persistent MCP API key (`omk_...`) for use in `.mcp.json`. Unlike a
 * raw `POST /api/api_keys/keys` call — which assigns no roles unless the client
 * passes them — this endpoint resolves the **caller's own roles** server-side
 * and binds the key to the caller, so its role grants remain bounded by the
 * user's effective ACL. The key is revoked when the caller's password changes.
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

    const roleIds = await getUserRoleIds(em, auth.sub, auth.tenantId)

    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<CreatePersonalApiKeyCommandInput, CreateApiKeyCommandResult>(
      'api_keys.personal_keys.create',
      {
        input: {
          name: body.name ?? `MCP Config - ${new Date().toISOString().slice(0, 10)}`,
          description: body.description ?? 'Generated from AI Assistant settings for MCP client',
          organizationId: auth.orgId ?? null,
          roleIds,
        },
        ctx: {
          container,
          auth,
          organizationScope: null,
          selectedOrganizationId: auth.orgId ?? null,
          organizationIds: auth.orgId ? [auth.orgId] : null,
          request: req,
        },
      },
    )

    return NextResponse.json({
      id: result.id,
      name: result.name,
      keyPrefix: result.keyPrefix,
      secret: result.secret,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      roles: roleIds,
    }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    const rejection = getCommandInterceptorHttpRejection(error)
    if (rejection) {
      return NextResponse.json(rejection.body, { status: rejection.status })
    }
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
})

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Create MCP API key',
  description:
    'Creates a persistent MCP API key that inherits the calling user\'s roles, for use in an MCP client `.mcp.json`.',
  methods: {
    POST: {
      summary: 'Generate MCP API key',
      description:
        'Generates a persistent `omk_` API key scoped to the calling user\'s tenant/organization and carrying the caller\'s own roles, so the key has the same ACL as the user. The key is revoked when the user\'s password changes.',
      responses: [
        { status: 200, description: 'API key created', schema: responseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or reserved key name', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'The caller has no tenant or is itself an API key', schema: errorSchema },
        { status: 500, description: 'Failed to create MCP API key', schema: errorSchema },
      ],
    },
  },
}
