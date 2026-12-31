import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  EXTERNAL_EMAIL_BUDGET_SERVICE,
  type ExternalEmailBudgetService,
} from '@open-mercato/core/helpers/email/externalEmailBudget'
import {
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '../../../../../data/entities'
import { getChannelAdapter } from '../../../../../lib/adapter-registry-singleton'
import {
  ChannelAccessDeniedError,
  assertCanManageChannel,
  channelOrgScopeWhereFromFilter,
} from '../../../../../lib/access-control'
import {
  channelNotFoundResponse,
  hasTenantWideChannelWriteAccess,
  isOutOfScopeOrglessPersonalChannel,
  organizationAccessDeniedResponse,
  resolveChannelRequestOrgScope,
  withScopedAuthOrg,
} from '../../../../../lib/request-org-scope'
import { refreshCredentialsIfNeeded } from '../../../../../lib/credential-refresh'
import {
  MAX_OUTBOUND_RECIPIENT_LENGTH,
  validateOutboundRecipient,
} from '../../../../../lib/outbound-recipient'
import { validateRouteMutationGuard } from '../../../../../lib/route-mutation-guard'
import { resolveChannelCredentials } from '../../../../../lib/channel-credentials'
import { isChannelEmailDeliveryDisabled } from '../../../../../lib/email-delivery-policy'
import { isOperatorEmailCredentials } from '../../../../../lib/system-email-provider-config'

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
}

export const metadata = {
  path: '/communication_channels/channels/[id]/test-send',
  POST: {
    // Owner self-service: a user may send a test from their OWN mailbox (gated
    // by `connect_user_channel`). Test-sending from a shared/tenant-wide channel
    // still requires `manage` — enforced per channel type by `assertCanManageChannel`.
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

// `to` is deliberately NOT typed as an email here, and deliberately optional.
// The recipient shape depends on the provider (an email address for Gmail/IMAP,
// a channel snowflake for Discord), and the adapter is only known once the
// channel is loaded — so the schema accepts any non-empty single-line string and
// `validateOutboundRecipient` applies the provider-appropriate rules below,
// defaulting to email. Whether the recipient may be left out is provider-derived
// too: an adapter that carries its own outbound target (Discord's
// `defaultChannelId`) accepts a body with no `to` and posts there, which is the
// smoke test the Discord spec documents; an email provider has no such default
// and `validateOutboundRecipient` still refuses the request. The CR/LF rejection
// stays at the schema level so a header-injection attempt is refused before the
// request reaches the channel lookup or the mutation guard.
const bodySchema = z.object({
  to: z.string().min(1).max(MAX_OUTBOUND_RECIPIENT_LENGTH).regex(/^[^\r\n]*$/).optional(),
  subject: z.string().min(1).max(500).optional(),
  body: z.string().max(50_000).optional(),
})

const budgetSubjectSchema = z.string().uuid()
const emailAddressSchema = z.string().email()

async function resolveCallerEmail(
  em: EntityManager,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  fallbackOrgId: string | null,
): Promise<string | null> {
  if (typeof auth.email === 'string') {
    const normalized = auth.email.trim()
    if (emailAddressSchema.safeParse(normalized).success) {
      return normalized.toLowerCase()
    }
  }
  const rawUserId = auth.isApiKey ? auth.userId : auth.sub
  if (typeof rawUserId !== 'string' || !budgetSubjectSchema.safeParse(rawUserId).success) {
    return null
  }
  const actorTenantId =
    typeof auth.actorTenantId === 'string' && auth.actorTenantId.trim().length > 0
      ? auth.actorTenantId.trim()
      : (auth.tenantId as string)
  const actorOrgId =
    typeof auth.actorOrgId === 'string' && auth.actorOrgId.trim().length > 0
      ? auth.actorOrgId.trim()
      : fallbackOrgId
  const user = await findOneWithDecryption(
    em,
    User,
    { id: rawUserId, tenantId: actorTenantId, deletedAt: null },
    { fields: ['id', 'email'] },
    { tenantId: actorTenantId, organizationId: actorOrgId },
  )
  if (typeof user?.email !== 'string') return null
  const normalized = user.email.trim()
  return emailAddressSchema.safeParse(normalized).success ? normalized.toLowerCase() : null
}

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
}

type CredentialsServiceLike = {
  resolve: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<Record<string, unknown> | null>
  save?: (
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<void>
}

/**
 * Admin diagnostic — send a test message via the adapter without creating a
 * platform `Message`. Useful for verifying credentials + outbound connectivity
 * after a channel is configured.
 *
 * The result is NOT persisted to `ExternalMessage` / `MessageChannelLink` — it
 * is a one-shot probe.
 */
export async function POST(req: Request, context: RouteContext): Promise<Response> {
  const { id } = await context.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid channel id' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: z.infer<typeof bodySchema>
  try {
    body = bodySchema.parse(await readJsonSafe(req, null))
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Invalid request body' },
      { status: 422 },
    )
  }

  const container = await createRequestContainer()
  const orgScope = await resolveChannelRequestOrgScope({ container, auth, request: req })
  if (!orgScope.ok) return orgScope.response
  if (orgScope.isEmpty) {
    return channelNotFoundResponse()
  }
  const { orgFilter, organizationId } = orgScope
  const em = (container.resolve('em') as EntityManager).fork()
  const dscope = { tenantId: auth.tenantId as string, organizationId }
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
    dscope,
  )
  if (!channel || isOutOfScopeOrglessPersonalChannel(channel, orgScope)) {
    return channelNotFoundResponse()
  }
  const channelOrgId = (channel as { organizationId?: string | null }).organizationId ?? null
  // Resolve credentials at the channel's OWN org, not the caller's selected org.
  // Tenant-wide channels store `organization_id = NULL` and their credentials
  // live at `organization_id = tenantId` (see connect-credential-channel.ts), so
  // the read key must be `channel.organizationId ?? tenantId` — keying on the
  // session org would resolve `{}` for a tenant-wide channel viewed from a
  // non-null org.
  const channelCredentialsOrg = channel.organizationId ?? (auth.tenantId as string)
  // Load features via RBAC service so admin bypass (`communication_channels.admin`,
  // wildcards, super-admin) is honoured. The `auth` object from
  // `getAuthFromRequest` carries identity only — feature ACLs live in the RBAC
  // service and must be loaded per request.
  let userFeatures: string[] = []
  try {
    const rbac = container.resolve('rbacService') as RbacServiceLike
    const acl = await rbac.loadAcl(auth.sub as string, {
      tenantId: auth.tenantId as string,
      organizationId: channelOrgId ?? organizationId,
    })
    userFeatures = acl?.isSuperAdmin ? ['*'] : Array.isArray(acl?.features) ? acl.features : []
  } catch {
    userFeatures = []
  }
  try {
    assertCanManageChannel(
      { userId: channel.userId },
      auth.sub as string,
      userFeatures,
      'communication_channels.manage',
    )
  } catch (err) {
    if (err instanceof ChannelAccessDeniedError) {
      return channelNotFoundResponse()
    }
    const status = (err as { statusCode?: number }).statusCode ?? 403
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Access denied' },
      { status },
    )
  }
  if (
    channel.userId == null &&
    channelOrgId === null &&
    !(await hasTenantWideChannelWriteAccess({
      container,
      auth,
      orgScope,
      requiredFeatures: ['communication_channels.manage'],
    }))
  ) {
    return organizationAccessDeniedResponse()
  }
  if (!channel.isActive || channel.status !== 'connected') {
    const { t } = await resolveTranslations()
    if (!channel.isActive) {
      return NextResponse.json(
        { error: t('communication_channels.errors.pollNowDisabled', 'Channel is disabled') },
        { status: 409 },
      )
    }
    const statusKeys: Record<string, string> = {
      connected: 'communication_channels.status.connected',
      disconnected: 'communication_channels.status.disconnected',
      error: 'communication_channels.status.error',
      requires_reauth: 'communication_channels.status.requiresReauth',
    }
    const statusKey = statusKeys[channel.status]
    const statusLabel = statusKey ? t(statusKey, channel.status) : channel.status
    return NextResponse.json(
      { error: t(
        'communication_channels.errors.sendNotConnected',
        "Channel is in status '{status}' (not connected)",
        { status: statusLabel },
      ) },
      { status: 409 },
    )
  }

  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth: withScopedAuthOrg(auth, channelOrgId ?? organizationId),
    input: {
      resourceKind: 'communication_channels.channel',
      resourceId: channel.id,
      operation: 'custom',
      mutationPayload: body as unknown as Record<string, unknown>,
    },
  })
  if ('response' in guard) return guard.response

  if (isChannelEmailDeliveryDisabled(channel)) {
    const { t } = await resolveTranslations()
    return NextResponse.json(
      { error: t('communication_channels.errors.emailDeliveryDisabled', 'Email delivery is disabled') },
      { status: 503 },
    )
  }

  const adapter = getChannelAdapter(channel.providerKey)
  if (!adapter) {
    return NextResponse.json(
      { error: `No adapter registered for provider '${channel.providerKey}'` },
      { status: 404 },
    )
  }

  if (adapter.channelScope === 'tenant' && channel.userId) {
    const { t } = await resolveTranslations()
    return NextResponse.json(
      {
        error: t(
          'communication_channels.errors.providerTenantScoped',
          'This provider is tenant-scoped and cannot be used through a personal channel.',
        ),
        code: 'provider_is_tenant_scoped',
      },
      { status: 403 },
    )
  }

  const recipientCheck = validateOutboundRecipient(body.to, adapter.capabilities)
  if (!recipientCheck.ok) {
    return NextResponse.json({ error: recipientCheck.error }, { status: 422 })
  }

  // Resolve credentials + optionally refresh.
  let credentials: Record<string, unknown> = {}
  let credentialsService: CredentialsServiceLike | null = null
  try {
    credentialsService = container.resolve('integrationCredentialsService') as CredentialsServiceLike
  } catch {
    credentialsService = null
  }
  // A tenant-wide channel keys its credentials by provider at the channel's org,
  // so it resolves them even without a `credentialsRef`: the system email env
  // preset (`ensureSystemEmailChannel`) creates the row with none and saves the
  // credentials separately under `channel_<provider>`, exactly what
  // `sendSystemEmail` reads. A user-owned channel still needs its ref — the
  // credentials service falls back from the user's row to the org-wide one, and
  // a mailbox must never test-send through the shared account.
  const resolvesCredentials = Boolean(channel.credentialsRef) || !channel.userId
  if (resolvesCredentials && credentialsService) {
    credentials =
      (await resolveChannelCredentials(credentialsService, channel, {
        tenantId: auth.tenantId as string,
        organizationId: channelCredentialsOrg,
        userId: channel.userId ?? null,
      }).catch(() => null)) ?? {}
  }
  const credentialScope = {
    tenantId: auth.tenantId as string,
    organizationId: channelCredentialsOrg,
    userId: channel.userId ?? null,
  }
  const refreshed = await refreshCredentialsIfNeeded(
    {
      adapter,
      channelId: channel.id,
      credentialsRef: channel.credentialsRef,
      credentials,
      scope: credentialScope,
    },
    { credentialsService },
  )
  credentials = refreshed.credentials

  const isEmailChannel =
    adapter.capabilities?.recipientFormat !== 'provider-native' &&
    (channel.channelType === 'email' || adapter.channelType === 'email')

  if (isEmailChannel) {
    const recipientEmail = typeof body.to === 'string' ? body.to : ''
    if (!recipientEmail) {
      const { t } = await resolveTranslations()
      return NextResponse.json(
        {
          error: t(
            'communication_channels.errors.sendRecipientRequired',
            'At least one recipient is required',
          ),
        },
        { status: 422 },
      )
    }
    if (isOperatorEmailCredentials(channel.providerKey, credentials)) {
      let callerEmail: string | null
      try {
        callerEmail = await resolveCallerEmail(em, auth, organizationId)
      } catch (err) {
        return toRouteErrorResponse(err, {
          request: req,
          module: 'communication_channels',
          code: 'communication_channels.test_send_caller_email_failed',
          status: 503,
        })
      }
      if (!callerEmail || recipientEmail.trim().toLowerCase() !== callerEmail) {
        const { t } = await resolveTranslations()
        return NextResponse.json(
          {
            error: t(
              'communication_channels.errors.testSendOperatorOwnEmailOnly',
              'Test sends on channels using operator email credentials may only be addressed to your own email address.',
            ),
          },
          { status: 403 },
        )
      }
    }

    const budget = tryResolve<ExternalEmailBudgetService>(container, EXTERNAL_EMAIL_BUDGET_SERVICE)
    const rawBudgetSubject = auth.isApiKey ? (auth.userId ?? auth.keyId) : auth.sub
    const parsedBudgetSubject = budgetSubjectSchema.safeParse(rawBudgetSubject)
    if (!budget || !parsedBudgetSubject.success) {
      const { t } = await resolveTranslations()
      return NextResponse.json(
        { error: t(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) },
        { status: 503 },
      )
    }

    let budgetResponse: Response | null
    try {
      budgetResponse = await budget.reserve(
        { tenantId: auth.tenantId as string, userId: parsedBudgetSubject.data },
        recipientEmail,
      )
    } catch (err) {
      return toRouteErrorResponse(err, {
        request: req,
        module: 'communication_channels',
        code: 'communication_channels.test_send_budget_failed',
        status: 503,
      })
    }
    if (budgetResponse) {
      return budgetResponse
    }
  }

  try {
    const converted = await adapter.convertOutbound({
      body: body.body ?? 'Test message from Open Mercato',
      bodyFormat: 'text',
    })
    const result = await adapter.sendMessage({
      content: converted.content,
      credentials,
      scope: {
        tenantId: auth.tenantId as string,
        organizationId: channelCredentialsOrg,
      },
      // `to` is omitted from the metadata rather than passed as `undefined` when
      // the caller left it out, so an adapter reading `metadata.to` sees no key
      // at all and falls through to its own configured target.
      metadata: {
        ...(body.to !== undefined ? { to: body.to } : {}),
        subject: body.subject ?? 'Test send',
        testSend: true,
      },
    })
    await guard.afterSuccess()
    return NextResponse.json({
      status: result.status,
      externalMessageId: result.externalMessageId,
      providerError: result.error ?? null,
    })
  } catch (err) {
    return toRouteErrorResponse(err, {
      request: req,
      module: 'communication_channels',
      code: 'communication_channels.test_send_failed',
      status: 502,
      body: (message) => ({ status: 'failed', error: message }),
    })
  }
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    POST: {
      summary: 'Diagnostic — send a test message through the channel without persisting',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 200, description: 'Test send result' },
        { status: 400, description: 'Invalid channel id or organization scope' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Not allowed to manage this channel or send to this recipient' },
        { status: 404, description: 'Channel or adapter not found' },
        { status: 409, description: 'Channel not connected' },
        { status: 422, description: 'Invalid request body' },
        { status: 429, description: 'External email budget exhausted' },
        { status: 502, description: 'Provider error' },
        { status: 503, description: 'Email delivery or external email budget unavailable' },
      ],
    },
  },
}
export default POST
