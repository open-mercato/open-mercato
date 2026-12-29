import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { toAbsoluteUrl } from '@open-mercato/shared/lib/url'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { getChannelAdapter } from '../../../../../lib/adapter-registry-singleton'
import { resolveOAuthClientCredentials } from '../../../../../lib/oauth-client-config'
import {
  COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME,
  COMMUNICATION_CHANNELS_OAUTH_STATE_TTL_MS,
  createOAuthState,
  DEFAULT_OAUTH_RETURN_URL,
  isSafeOAuthReturnUrl,
  normalizeOAuthReturnUrl,
  OAuthStateError,
} from '../../../../../lib/oauth-state'

const logger = createLogger('communication_channels').child({ component: 'oauth-initiate' })

export const metadata = {
  path: '/communication_channels/oauth/[provider]/initiate',
  POST: {
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

const initiateBodySchema = z.object({
  channelType: z.literal('email').optional(),
  /** Where to send the user after the callback succeeds. Defaults to the profile page. */
  returnUrl: z.string().min(1).max(2048).refine(isSafeOAuthReturnUrl, {
    message: 'returnUrl must be a same-origin path',
  }).optional(),
  /** Optional pre-filled email — Google `login_hint`. */
  loginHint: z.string().email().optional(),
})

type RouteContext = {
  params: Promise<{ provider: string }> | { provider: string }
}

type CredentialsServiceLike = {
  resolve: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string },
  ) => Promise<Record<string, unknown> | null>
}

/**
 * Default profile redirect — matches the per-user channels page registered by
 * slice 3d (the `/backend/profile/communication-channels` route).
 */
function defaultRedirectUri(req: Request, providerKey: string): string {
  // Derive the origin from the configured app URL / forwarded headers rather
  // than the raw request origin, so the redirect_uri matches the value the
  // provider has registered even when the app sits behind a reverse proxy.
  return toAbsoluteUrl(req, `/api/communication_channels/oauth/${providerKey}/callback`)
}

function oauthStateErrorResponse(err: unknown): Response | null {
  if (err instanceof OAuthStateError) {
    if (err.code === 'missing_secret') {
      logger.error('OAuth state secret is not configured', { err })
      getTelemetryRuntime()?.reportError(err, {
        module: 'communication_channels',
        code: 'communication_channels.missing_secret',
      })
      return NextResponse.json({ error: 'OAuth is not available', code: err.code }, { status: 500 })
    }
    return NextResponse.json({ error: err.message, code: err.code }, { status: 500 })
  }
  return null
}

export async function POST(req: Request, context: RouteContext): Promise<Response> {
  const { provider } = await context.params
  if (!/^[a-z0-9_-]+$/i.test(provider)) {
    return NextResponse.json({ error: 'Invalid provider' }, { status: 400 })
  }

  const adapter = getChannelAdapter(provider)
  if (!adapter) {
    return NextResponse.json(
      { error: `No ChannelAdapter for provider: ${provider}` },
      { status: 404 },
    )
  }
  if (typeof adapter.buildOAuthAuthorizeUrl !== 'function') {
    return NextResponse.json(
      { error: `Provider '${provider}' does not support OAuth (no buildOAuthAuthorizeUrl)` },
      { status: 400 },
    )
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: z.infer<typeof initiateBodySchema>
  try {
    const json = await readJsonSafe(req, {})
    body = initiateBodySchema.parse(json ?? {})
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Invalid request body' },
      { status: 422 },
    )
  }

  const container = await createRequestContainer()
<<<<<<< HEAD
=======
  const validatedOrgScope = await resolveValidatedOrganizationScopeForOAuth({
    container,
    auth,
    request: req,
  })
  if (validatedOrgScope.rejected || validatedOrgScope.empty) {
    return NextResponse.json(
      { error: t('communication_channels.profile.connect.organizationMismatch'), code: 'organization_mismatch' },
      { status: 403 },
    )
  }
  const activeOrganizationId =
    !isCalendarOnlyChannelType(adapter.channelType) &&
    validatedOrgScope.isAllOrganizations &&
    validatedOrgScope.scope.allowedIds === null &&
    !auth.orgId?.trim()
      ? null
      : validatedOrgScope.organizationId

  // Server-side reconnect binding: validate owner, tenant, organization, and
  // provider BEFORE evaluating org-scoped RBAC and integration enabled state so
  // All-organizations reconnects check policy against the target channel's org
  // and non-owned channel UUIDs return a masked 404 (no 403/404 divergence).
  let boundReconnectChannelId: string | undefined
  let boundExpectedSubject: string | undefined
  let reconnectOrgId: string | null | undefined
  let resolvedLoginHint = body.loginHint
  if (body.reconnectChannelId) {
    const em = (() => {
      try {
        return (container.resolve('em') as EntityManager).fork()
      } catch {
        return null
      }
    })()
    if (!em) {
      return NextResponse.json({ error: t('communication_channels.profile.connect.oauthFailed') }, { status: 500 })
    }
    const targetChannel = await findOneWithDecryption(
      em,
      CommunicationChannel,
      {
        id: body.reconnectChannelId,
        tenantId: auth.tenantId as string,
        deletedAt: null,
      },
      undefined,
      { tenantId: auth.tenantId as string, organizationId: activeOrganizationId },
    )
    if (
      !targetChannel ||
      targetChannel.userId !== (auth.sub as string) ||
      targetChannel.providerKey !== provider
    ) {
      return NextResponse.json(
        { error: t('communication_channels.profile.connect.reconnectInvalid'), code: 'reconnect_target_invalid' },
        { status: 404 },
      )
    }
    const targetOrgId = targetChannel.organizationId ?? null
    if (targetOrgId !== null) {
      if (validatedOrgScope.isAllOrganizations) {
        if (!validatedOrgScope.isOrganizationPermitted(targetOrgId)) {
          return NextResponse.json(
            { error: t('communication_channels.profile.connect.organizationMismatch'), code: 'organization_mismatch' },
            { status: 403 },
          )
        }
      } else if (activeOrganizationId === null || targetOrgId !== activeOrganizationId) {
        return NextResponse.json(
          { error: t('communication_channels.profile.connect.organizationMismatch'), code: 'organization_mismatch' },
          { status: 403 },
        )
      }
    }
    boundReconnectChannelId = targetChannel.id
    reconnectOrgId = targetOrgId
    const storedSubject =
      targetChannel.channelState &&
      typeof targetChannel.channelState === 'object' &&
      typeof (targetChannel.channelState as Record<string, unknown>).providerSubject === 'string'
        ? ((targetChannel.channelState as Record<string, unknown>).providerSubject as string).trim()
        : ''
    if (storedSubject) {
      boundExpectedSubject = storedSubject
    }
    if (!resolvedLoginHint && targetChannel.externalIdentifier && targetChannel.externalIdentifier.includes('@')) {
      const parsedHint = z.string().email().safeParse(targetChannel.externalIdentifier.trim())
      if (parsedHint.success) {
        resolvedLoginHint = parsedHint.data
      }
    }
  }

  const policyOrganizationId = boundReconnectChannelId
    ? (reconnectOrgId ?? activeOrganizationId)
    : activeOrganizationId

  if (
    !boundReconnectChannelId &&
    activeOrganizationId === null &&
    Array.isArray(validatedOrgScope.scope.allowedIds)
  ) {
    return NextResponse.json(
      { error: t('communication_channels.profile.connect.organizationMismatch'), code: 'organization_mismatch' },
      { status: 403 },
    )
  }

  // Enforce provider-specific connect policy (for example `calendar_sync.connect`
  // for calendar providers) alongside the route's `connect_user_channel` gate.
  const extraRequiredFeatures = resolveProviderRequiredConnectFeatures(adapter)
  if (extraRequiredFeatures.length > 0) {
    const rbac = (() => {
      try {
        return container.resolve('rbacService') as RbacServiceLike
      } catch {
        return null
      }
    })()
    if (!rbac || typeof rbac.userHasAllFeatures !== 'function') {
      return NextResponse.json(
        { error: t('communication_channels.profile.connect.permissionDenied'), code: 'missing_required_feature' },
        { status: 403 },
      )
    }
    const allowed = await rbac.userHasAllFeatures(auth.sub as string, extraRequiredFeatures, {
      tenantId: auth.tenantId as string,
      organizationId: policyOrganizationId,
    })
    if (!allowed) {
      return NextResponse.json(
        { error: t('communication_channels.profile.connect.permissionDenied'), code: 'missing_required_feature' },
        { status: 403 },
      )
    }
  }

  // Reject disabled calendar provider integrations fail-closed when state service is available.
  // Messaging providers (Gmail, MS365, etc.) preserve their existing default initiation behavior.
  const stateService = isCalendarOnlyChannelType(adapter.channelType)
    ? (() => {
        try {
          return container.resolve('integrationStateService') as IntegrationStateServiceLike
        } catch {
          return null
        }
      })()
    : null
  const integrationId = `channel_${provider}`
  if (stateService && typeof stateService.isEnabled === 'function') {
    let enabled: boolean
    try {
      if (policyOrganizationId) {
        enabled = await stateService.isEnabled(integrationId, {
          tenantId: auth.tenantId as string,
          organizationId: policyOrganizationId,
        })
      } else if (validatedOrgScope.filter.organizationIds && validatedOrgScope.filter.organizationIds.length > 0) {
        const checks = await Promise.all(
          validatedOrgScope.filter.organizationIds.map((orgId) =>
            stateService.isEnabled(integrationId, {
              tenantId: auth.tenantId as string,
              organizationId: orgId,
            }),
          ),
        )
        enabled = checks.some(Boolean)
      } else {
        enabled = getIntegration(integrationId)?.defaultState?.isEnabled !== false
      }
    } catch (err) {
      logger.warn('integrationStateService.isEnabled failed during OAuth initiate', { provider, err })
      getTelemetryRuntime()?.reportError(err, {
        module: 'communication_channels',
        code: 'communication_channels.oauth_initiate.integration_state_failed',
      })
      return NextResponse.json(
        { error: t('communication_channels.profile.connect.providerUnavailable'), code: 'provider_status_unavailable' },
        { status: 503 },
      )
    }
    if (!enabled) {
      return NextResponse.json(
        {
          error: t('communication_channels.profile.connect.providerDisabled'),
          code: 'provider_disabled',
        },
        { status: 409 },
      )
    }
  }

>>>>>>> 523837e637 (fix(communication_channels): enforce validated selected organization across OAuth routes (#14755) (#14759))
  const credentialsService = (() => {
    try {
      return container.resolve('integrationCredentialsService') as CredentialsServiceLike
    } catch {
      return null
    }
  })()
  // OAuth client credentials are tenant-level — the admin configures them under
  // the `channel_<provider>` integration in the Integrations UI (stored at
  // userId = null). A missing row means the provider has not been set up yet;
  // we surface that as an actionable error instead of handing an empty object to
  // the adapter (which would throw a cryptic Zod "expected string" message).
  const credentials = await resolveOAuthClientCredentials(credentialsService, provider, {
    tenantId: auth.tenantId as string,
    organizationId: (auth as { orgId?: string | null }).orgId ?? null,
  }, { requireComplete: true })
  if (!credentials) {
    return NextResponse.json(
      {
        error:
          `${provider} is not configured for this workspace yet. An administrator must add the OAuth Client ID and Secret under Integrations before mailboxes can be connected.`,
        code: 'oauth_client_not_configured',
      },
      { status: 409 },
    )
  }

  const redirectUri = defaultRedirectUri(req, provider)
  let stateEnvelope: ReturnType<typeof createOAuthState>
  try {
    stateEnvelope = createOAuthState({
      userId: auth.sub as string,
      tenantId: auth.tenantId as string,
      organizationId: (auth as { orgId?: string | null }).orgId ?? null,
      providerKey: provider,
      returnUrl: normalizeOAuthReturnUrl(body.returnUrl, DEFAULT_OAUTH_RETURN_URL),
    })
  } catch (err) {
    const response = oauthStateErrorResponse(err)
    if (response) return response
    throw err
  }

  let result
  try {
    result = await adapter.buildOAuthAuthorizeUrl({
      state: stateEnvelope.stateParam,
      nonce: stateEnvelope.payload.nonce,
      redirectUri,
      credentials,
      scope: {
        tenantId: auth.tenantId as string,
        organizationId:
          (auth as { orgId?: string | null }).orgId ?? (auth.tenantId as string),
      },
      loginHint: body.loginHint,
    })
  } catch (err) {
    if (err instanceof OAuthStateError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 500 })
    }
    const message = err instanceof Error ? err.message : 'Failed to build OAuth authorize URL'
    return NextResponse.json({ error: message }, { status: 502 })
  }

  // If the adapter packed extras (PKCE verifier, scopes), bake them into the
  // state cookie now so the callback handler can pass them to exchangeOAuthCode.
  let finalCookie: string
  if (result.extra) {
    try {
      finalCookie = (await import('../../../../../lib/oauth-state')).encryptOAuthState({
        ...stateEnvelope.payload,
        extra: { ...(stateEnvelope.payload.extra ?? {}), ...result.extra },
      })
    } catch (err) {
      const response = oauthStateErrorResponse(err)
      if (response) return response
      throw err
    }
  } else {
    finalCookie = stateEnvelope.cookie
  }

  const response = NextResponse.json({ authorizeUrl: result.authorizeUrl })
  response.cookies.set({
    name: COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME,
    value: finalCookie,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: Math.floor(COMMUNICATION_CHANNELS_OAUTH_STATE_TTL_MS / 1000),
  })
  return response
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    POST: {
      summary: 'Start a per-user channel OAuth flow',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 200, description: 'Authorize URL + state cookie set' },
        { status: 400, description: 'Invalid provider or unsupported (no OAuth)' },
        { status: 401, description: 'Unauthorized' },
        { status: 409, description: 'OAuth client configuration is missing or incomplete' },
        { status: 422, description: 'Invalid request body' },
        { status: 500, description: 'OAuth state secret missing or state encryption failed' },
        { status: 502, description: 'Adapter failed to build authorize URL' },
      ],
    },
  },
}
export default POST
