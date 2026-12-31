import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
<<<<<<< HEAD
=======
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../../../../../data/entities'
import {
  ChannelAccessDeniedError,
  assertCanManageChannel,
  channelOrgScopeWhereFromFilter,
} from '../../../../../lib/access-control'
import {
  buildChannelCommandOrgContext,
  hasTenantWideChannelWriteAccess,
  isOutOfScopeOrglessPersonalChannel,
  organizationAccessDeniedResponse,
  resolveChannelRequestOrgScope,
  withScopedAuthOrg,
} from '../../../../../lib/request-org-scope'
>>>>>>> 6613900ff3 (fix(communication_channels): require all-organization access to modify or delete tenant-wide channels (#14666) (#14692))
import {
  COMMUNICATION_CHANNELS_SET_INBOUND_SOURCES_COMMAND_ID,
  type SetInboundSourcesCommandInput,
  type SetInboundSourcesResult,
} from '../../../../../commands/set-inbound-sources'
import { inboundSourcesBodySchema } from '../../../../../lib/inbound-sources'
import { checkInboundSourcesRateLimit, loadInboundSourcesUserFeatures } from '../../../../../lib/inbound-sources-route'
import { validateRouteMutationGuard } from '../../../../../lib/route-mutation-guard'

/**
 * Choose the IMAP folders / Gmail labels a channel reads inbound mail from.
 * `null` restores the provider default (INBOX). Access is checked per channel
 * in the command (personal: owner with `connect_user_channel`; shared:
 * `channel.inbound_sources.manage`). The optimistic-lock header
 * carries the setting's own version, which polls never move.
 * See .ai/specs/2026-11-29-channel-inbound-sources.md.
 */
export const metadata = {
  path: '/communication_channels/channels/[id]/inbound-sources',
  PUT: {
    requireAuth: true,
  },
}

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
  auth?: AuthContext
}

type BodyErrorCode = 'empty' | 'too_many' | 'invalid_entry' | 'invalid_body'

function bodyErrorCode(issue: z.ZodIssue): BodyErrorCode {
  if (issue.path.length <= 1 && issue.code === 'too_small') return 'empty'
  if (issue.path.length <= 1 && issue.code === 'too_big') return 'too_many'
  if (issue.path.length > 1) return 'invalid_entry'
  return 'invalid_body'
}

const BODY_ERROR_MESSAGES: Record<BodyErrorCode, [string, string]> = {
  empty: ['communication_channels.profile.inboundSources.errors.empty', 'Select at least one source.'],
  too_many: ['communication_channels.inboundSources.errors.tooMany', 'Too many sources selected'],
  invalid_entry: ['communication_channels.inboundSources.errors.invalidEntry', 'A source name is empty, too long or contains control characters'],
  invalid_body: ['communication_channels.inboundSources.errors.invalidBody', 'Invalid inbound sources'],
}

async function validationErrorBody(error: z.ZodError) {
  const { translate } = await resolveTranslations()
  const fieldErrors: Record<string, string> = {}
  const codes: Record<string, BodyErrorCode> = {}
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.join('.') : 'inboundSources'
    if (fieldErrors[key]) continue
    const code = bodyErrorCode(issue)
    const [i18nKey, fallback] = BODY_ERROR_MESSAGES[code]
    fieldErrors[key] = translate(i18nKey, fallback)
    codes[key] = code
  }
  return {
    error: translate('communication_channels.inboundSources.errors.invalidBody', 'Invalid inbound sources'),
    code: 'invalid_inbound_sources',
    fieldErrors,
    codes,
  }
}

export async function PUT(req: Request, context: RouteContext): Promise<Response> {
  const { id } = await context.params
  if (!z.string().uuid().safeParse(id).success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('communication_channels.inboundSources.errors.invalidChannelId', 'Invalid channel id') },
      { status: 400 },
    )
  }
  const auth = context.auth ?? null
  if (!auth?.sub || !auth?.tenantId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const parsed = inboundSourcesBodySchema.safeParse(await readJsonSafe(req, null))
  if (!parsed.success) {
    return NextResponse.json(
      await validationErrorBody(parsed.error),
      { status: 422 },
    )
  }

  const limited = await checkInboundSourcesRateLimit({ tenantId: auth.tenantId as string, userId: auth.sub as string, channelId: id })
  if (limited) return limited

  const container = await createRequestContainer()
<<<<<<< HEAD
=======
  const orgScope = await resolveChannelRequestOrgScope({ container, auth, request: req })
  if (!orgScope.ok) return orgScope.response
  if (orgScope.isEmpty) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('communication_channels.inboundSources.errors.notFound', 'Channel not found') },
      { status: 404 },
    )
  }
  const { orgFilter, organizationId } = orgScope
  const em = container.resolve('em') as EntityManager
  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id,
      tenantId: auth.tenantId as string,
      ...channelOrgScopeWhereFromFilter(orgFilter),
      deletedAt: null,
    },
    undefined,
    { tenantId: auth.tenantId as string, organizationId },
  )
  if (!channel || isOutOfScopeOrglessPersonalChannel(channel, orgScope)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('communication_channels.inboundSources.errors.notFound', 'Channel not found') },
      { status: 404 },
    )
  }
  const channelOrgId = (channel as { organizationId?: string | null }).organizationId ?? null
  const targetOrganizationId = channelOrgId ?? organizationId
  const userFeatures = await loadInboundSourcesUserFeatures(
    container,
    auth.sub as string,
    auth.tenantId as string,
    targetOrganizationId,
  )
  if ((channel as { userId?: string | null }).userId == null && channelOrgId === null) {
    try {
      assertCanManageChannel(
        { userId: null },
        auth.sub as string,
        userFeatures,
        'communication_channels.channel.inbound_sources.manage',
      )
    } catch (err) {
      if (err instanceof ChannelAccessDeniedError) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          { error: translate('communication_channels.inboundSources.errors.notFound', 'Channel not found') },
          { status: 404 },
        )
      }
      throw err
    }
    if (
      !(await hasTenantWideChannelWriteAccess({
        container,
        auth,
        orgScope,
        requiredFeatures: ['communication_channels.channel.inbound_sources.manage'],
      }))
    ) {
      return organizationAccessDeniedResponse()
    }
  }

>>>>>>> 6613900ff3 (fix(communication_channels): require all-organization access to modify or delete tenant-wide channels (#14666) (#14692))
  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth,
    input: {
      resourceKind: 'communication_channels.channel',
      resourceId: id,
      operation: 'update',
      mutationPayload: { inboundSources: parsed.data.inboundSources },
    },
  })
  if ('response' in guard) return guard.response

<<<<<<< HEAD
  const organizationId = (auth as { orgId?: string | null }).orgId ?? null
  const userFeatures = await loadInboundSourcesUserFeatures(container, auth.sub as string, auth.tenantId as string, organizationId)
=======
>>>>>>> 6613900ff3 (fix(communication_channels): require all-organization access to modify or delete tenant-wide channels (#14666) (#14692))
  const commandBus = container.resolve('commandBus') as CommandBus
  try {
    const { result } = await commandBus.execute<SetInboundSourcesCommandInput, SetInboundSourcesResult>(
      COMMUNICATION_CHANNELS_SET_INBOUND_SOURCES_COMMAND_ID,
      {
        input: {
          scope: { tenantId: auth.tenantId as string, organizationId, userId: auth.sub as string, userFeatures },
          channelId: id,
          inboundSources: parsed.data.inboundSources,
          expectedVersion: readOptimisticLockExpected(req),
        },
        ctx: {
          container,
          auth: auth as never,
          organizationScope: null,
          selectedOrganizationId: organizationId,
          organizationIds: organizationId ? [organizationId] : null,
        },
      },
    )
    if (!result.unchanged) await guard.afterSuccess()
    const { previousSources: _previousSources, channelOrganizationId: _channelOrganizationId, ...body } = result
    return NextResponse.json(body, { status: 200 })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    throw err
  }
}

const responseSchema = z.object({
  channelId: z.string().uuid(),
  inboundSources: z.array(z.string()).nullable(),
  version: z.string().nullable(),
  unchanged: z.boolean(),
  pushStatus: z.enum(['active', 'failed', 'deferred']).optional(),
  issues: z
    .array(z.object({ source: z.string(), code: z.enum(['not_found', 'unavailable']), message: z.string().optional() }))
    .optional(),
})

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    PUT: {
      summary: 'Choose the inbound sources (IMAP folders, Gmail labels) of a channel',
      tags: ['CommunicationChannels'],
      requestBody: {
        required: true,
        contentType: 'application/json',
        schema: inboundSourcesBodySchema,
      },
      responses: [
        { status: 200, description: 'Setting saved (or already at that value)', schema: responseSchema },
        { status: 400, description: 'Invalid channel id, or the provider cannot read selected sources' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Organization access is denied for a tenant-wide channel' },
        { status: 404, description: 'Channel not found or not manageable by the caller' },
        { status: 409, description: 'Stale version (optimistic lock), `channel_not_connected`, or `inbound_sources_changed` (another save changed the selection between validation and the lock)' },
        { status: 422, description: 'Invalid, unknown or non-inbound sources' },
        { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
        { status: 502, description: 'The mail provider could not be reached' },
        { status: 503, description: '`channel_busy`: the channel row could not be locked within the database lock timeout; `inbound_sources_frozen`: changes are frozen while an operator runs the rollback procedure' },
      ],
    },
  },
}

export default PUT
