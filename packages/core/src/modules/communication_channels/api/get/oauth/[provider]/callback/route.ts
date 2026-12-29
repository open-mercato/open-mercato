import { NextResponse } from 'next/server'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getAppBaseUrl, toAbsoluteUrl } from '@open-mercato/shared/lib/url'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createConnectedChannelRow, MailboxAlreadyConnectedError } from '../../../../../lib/connect-channel'
import { getChannelAdapter } from '../../../../../lib/adapter-registry-singleton'
import { resolveOAuthClientCredentials } from '../../../../../lib/oauth-client-config'
<<<<<<< HEAD
=======
import {
  isCalendarOnlyChannelType,
  resolveProviderRequiredConnectFeatures,
} from '../../../../../lib/provider-policy'
import { resolveValidatedOrganizationScopeForOAuth } from '../../../../../lib/oauth-org-scope'
>>>>>>> 523837e637 (fix(communication_channels): enforce validated selected organization across OAuth routes (#14755) (#14759))
import {
  COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME,
  consumeOAuthStateOnce,
  DEFAULT_OAUTH_RETURN_URL,
  normalizeOAuthReturnUrl,
  OAuthStateError,
  verifyOAuthState,
  type OAuthStateConsumeStore,
} from '../../../../../lib/oauth-state'
import { OAUTH_RESULT_QUERY_PARAM } from '../../../../../lib/oauth-result'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { persistChannelCredentials, type ChannelCredentialsService } from '../../../../../lib/channel-credentials'

const logger = createLogger('communication_channels').child({ component: 'oauth-callback' })

export const metadata = {
  path: '/communication_channels/oauth/[provider]/callback',
  // No auth feature gate — the state cookie carries identity. The route still
  // verifies the session below to bind the callback to its initiator.
  GET: { requireAuth: true },
}

type RouteContext = {
  params: Promise<{ provider: string }> | { provider: string }
}

type CredentialsServiceLike = Pick<ChannelCredentialsService, 'saveInstance'> & {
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

function redirectWithFlash(
  req: Request,
  returnUrl: string,
  flash: { type: 'connected' | 'error'; code?: string; provider?: string; channelId?: string },
): Response {
  const base = new URL(
    normalizeOAuthReturnUrl(returnUrl, DEFAULT_OAUTH_RETURN_URL),
    getAppBaseUrl(req),
  )
  base.searchParams.set(OAUTH_RESULT_QUERY_PARAM, flash.type)
  if (flash.code) base.searchParams.set('code', flash.code)
  if (flash.provider) base.searchParams.set('provider', flash.provider)
  if (flash.channelId) base.searchParams.set('channelId', flash.channelId)
  const response = NextResponse.redirect(base.toString(), 302)
  response.cookies.set({
    name: COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME,
    value: '',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  })
  return response
}

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  const { provider } = await context.params
  const url = new URL(req.url)
  const code = url.searchParams.get('code') ?? ''
  const stateParam = url.searchParams.get('state') ?? ''
  const error = url.searchParams.get('error')

  if (error) {
    return redirectWithFlash(req, DEFAULT_OAUTH_RETURN_URL, { type: 'error', code: error, provider })
  }
  if (!code || !stateParam) {
    return redirectWithFlash(req, DEFAULT_OAUTH_RETURN_URL, {
      type: 'error',
      code: 'missing_code_or_state',
      provider,
    })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return redirectWithFlash(req, DEFAULT_OAUTH_RETURN_URL, {
      type: 'error',
      code: 'unauthorized',
      provider,
    })
  }

  const adapter = getChannelAdapter(provider)
  if (!adapter || typeof adapter.exchangeOAuthCode !== 'function') {
    return redirectWithFlash(req, DEFAULT_OAUTH_RETURN_URL, {
      type: 'error',
      code: 'unknown_provider',
      provider,
    })
  }

  const cookieValue = req.headers.get('cookie') ?? ''
  const stateCookie = parseCookie(cookieValue, COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME)

  let statePayload
  try {
    statePayload = verifyOAuthState({
      cookie: stateCookie,
      expectedUserId: auth.sub as string,
      expectedProviderKey: provider,
      expectedState: stateParam,
    })
  } catch (err) {
    const errCode = err instanceof OAuthStateError ? err.code : 'invalid_state'
    return redirectWithFlash(req, DEFAULT_OAUTH_RETURN_URL, {
      type: 'error',
      code: errCode,
      provider,
    })
  }

  // Defense-in-depth: the signed state is minted for a specific tenant at
  // initiate time and `verifyOAuthState` already binds it to `auth.sub`. Assert
  // the session tenant matches too, so a token/session anomaly can never create
  // a channel under a different tenant than the one that started the flow.
  if (statePayload.tenantId !== auth.tenantId) {
    return redirectWithFlash(req, DEFAULT_OAUTH_RETURN_URL, {
      type: 'error',
      code: 'tenant_mismatch',
      provider,
    })
  }

  const returnUrl = normalizeOAuthReturnUrl(statePayload.returnUrl, DEFAULT_OAUTH_RETURN_URL)

  // Exchange the code via the adapter.
  const container = await createRequestContainer()

<<<<<<< HEAD
=======
  // Validate active organization scope and detect organization switch between initiate and callback.
  const validatedOrgScope = await resolveValidatedOrganizationScopeForOAuth({
    container,
    auth,
    request: req,
  })
  if (validatedOrgScope.rejected || validatedOrgScope.empty) {
    return redirectWithFlash(req, returnUrl, {
      type: 'error',
      code: 'organization_mismatch',
      provider,
    })
  }
  const currentOrgId =
    !isCalendarOnlyChannelType(adapter.channelType) &&
    validatedOrgScope.isAllOrganizations &&
    validatedOrgScope.scope.allowedIds === null &&
    !auth.orgId?.trim()
      ? null
      : validatedOrgScope.organizationId
  const stateOrgId = statePayload.organizationId ?? null
  const isOrgLessReconnect = Boolean(statePayload.reconnectChannelId && stateOrgId === null)
  const orgMismatch = validatedOrgScope.isAllOrganizations
    ? (stateOrgId !== null && !validatedOrgScope.isOrganizationPermitted(stateOrgId)) ||
      (!isOrgLessReconnect && stateOrgId === null && Array.isArray(validatedOrgScope.scope.allowedIds))
    : (currentOrgId !== null && stateOrgId !== null && currentOrgId !== stateOrgId) ||
      (!isOrgLessReconnect && currentOrgId !== null && stateOrgId === null)
  if (orgMismatch) {
    return redirectWithFlash(req, returnUrl, {
      type: 'error',
      code: 'organization_mismatch',
      provider,
    })
  }

>>>>>>> 523837e637 (fix(communication_channels): enforce validated selected organization across OAuth routes (#14755) (#14759))
  // Single-use consume: reject a captured valid cookie replayed within the TTL.
  const resolved = (() => { try { return container.resolve('cache') } catch { return null } })()
  if (
    !resolved ||
    typeof (resolved as OAuthStateConsumeStore).has !== 'function' ||
    typeof (resolved as OAuthStateConsumeStore).set !== 'function'
  ) {
    return redirectWithFlash(req, returnUrl, { type: 'error', code: 'state_store_unavailable', provider })
  }
  const oauthStateStore = resolved as OAuthStateConsumeStore
  try {
    await consumeOAuthStateOnce(oauthStateStore, statePayload)
  } catch (err) {
    const errCode = err instanceof OAuthStateError ? err.code : 'invalid_state'
    return redirectWithFlash(req, returnUrl, {
      type: 'error',
      code: errCode,
      provider,
    })
  }
  const credentialsService = (() => {
    try {
      return container.resolve('integrationCredentialsService') as CredentialsServiceLike
    } catch {
      return null
    }
  })()
  // Resolve the tenant's OAuth client app config from the `channel_<provider>`
  // integration (userId = null). Same source the `initiate` route uses; a
  // missing row means the provider was never configured, so bounce back with an
  // actionable code rather than attempting an exchange with empty credentials.
  const oauthClientCredentials = await resolveOAuthClientCredentials(credentialsService, provider, {
    tenantId: statePayload.tenantId,
    organizationId: statePayload.organizationId ?? null,
  }, { requireComplete: true })
  if (!oauthClientCredentials) {
    return redirectWithFlash(req, returnUrl, {
      type: 'error',
      code: 'oauth_client_not_configured',
      provider,
    })
  }

  // Must byte-for-byte match the redirect_uri sent at authorize time (the
  // `initiate` route), including behind a reverse proxy — derive it from the
  // configured app origin rather than the raw request URL.
  const redirectUri = toAbsoluteUrl(req, `/api/communication_channels/oauth/${provider}/callback`)

  let exchange
  try {
    exchange = await adapter.exchangeOAuthCode({
      code,
      redirectUri,
      credentials: oauthClientCredentials,
      scope: {
        tenantId: statePayload.tenantId,
        organizationId: statePayload.organizationId ?? statePayload.tenantId,
      },
      stateExtra: statePayload.extra,
    })
  } catch (err) {
    logger.warn(
      'code exchange failed for provider',
      { provider, err },
    )
    return redirectWithFlash(req, returnUrl, {
      type: 'error',
      code: 'exchange_failed',
      provider,
    })
  }

  // Persist the encrypted credentials in the channel's own per-user
  // `integration_credentials` row, once the channel to connect is known.
  const em = (container.resolve('em') as EntityManager).fork()
  const integrationsAvailable = !hasEnabledModulesRegistry() || isModuleEnabled('integrations')
  let persistedRef: string | null = null
  const persistCredentials = async (target: { channelId: string; organizationId: string | null; em: EntityManager }) =>
    (persistedRef = await persistChannelCredentials(integrationsAvailable ? credentialsService : null, {
      providerKey: provider,
      channelId: target.channelId,
      em: target.em,
      credentials: {
        ...exchange.credentials,
        userId: auth.sub,
        expiresAt: exchange.expiresAt ? exchange.expiresAt.toISOString() : undefined,
      },
      scope: {
        tenantId: statePayload.tenantId,
        organizationId: target.organizationId ?? statePayload.tenantId,
        userId: auth.sub as string,
      },
    }))

  const externalIdentifier = exchange.externalIdentifier ?? null
  const displayName = exchange.displayName ?? externalIdentifier ?? `${provider} channel`
  // Fail-safe: if credentials persistence failed (no `credentialsRef` available),
  // create the channel in `requires_reauth` so workers don't poll a channel that
  // has no usable credentials. The user can re-run the OAuth flow to recover
  // (see review R2-H4 / F6, 2026-05-26).
  let channel
  try {
    channel = await createConnectedChannelRow({
      em,
      adapter,
      providerKey: provider,
      displayName,
      externalIdentifier,
      credentialsRefId: null,
      persistCredentials,
      userId: auth.sub as string,
      scope: { tenantId: statePayload.tenantId, organizationId: statePayload.organizationId ?? null },
      adoptUnidentifiedChannel: Boolean(externalIdentifier),
      initialChannelState: exchange.initialChannelState,
    })
  } catch (err) {
    // Same mailbox already connected via another provider — don't create a second
    // channel that double-ingests every message; send the user back with a flash.
    if (err instanceof MailboxAlreadyConnectedError) {
      logger.warn('mailbox already connected via another provider', { existingProviderKey: err.existingProviderKey })
      return redirectWithFlash(req, returnUrl, {
        type: 'error',
        code: 'mailbox_already_connected',
        provider,
      })
    }
    throw err
  }

  if (!persistedRef) {
    return redirectWithFlash(req, returnUrl, { type: 'error', code: 'credentials_persist_failed', provider })
  }

  // Spec C § Phase C5 — best-effort push registration for OAuth providers
  // that support it (Gmail). Same shape as the credential-connect
  // path: failures persist as `pushStatus='failed'` on channelState and DO
  // NOT fail the connect — polling fallback covers until the operator clicks
  // "Re-register push" on the channels page.
  const adapterSupportsPush =
    typeof adapter.registerPush === 'function' && typeof adapter.unregisterPush === 'function'
  if (
    adapterSupportsPush &&
    statePayload.organizationId &&
    provider === 'gmail'
  ) {
    try {
      const { pushRegister } = await import('../../../../../commands/push-register')
      await pushRegister({
        container,
        scope: {
          tenantId: statePayload.tenantId,
          organizationId: statePayload.organizationId,
          userId: auth.sub as string,
        },
        input: { channelId: channel.id },
      })
    } catch (err) {
      logger.warn(
        'best-effort pushRegister failed for channel',
        { channelId: channel.id, err },
      )
    }
  }

  return redirectWithFlash(req, returnUrl, {
    type: 'connected',
    provider,
    channelId: channel.id,
  })
}

function parseCookie(header: string, name: string): string | null {
  if (!header) return null
  const segments = header.split(';')
  for (const segment of segments) {
    const trimmed = segment.trim()
    if (trimmed.startsWith(`${name}=`)) {
      return decodeURIComponent(trimmed.slice(name.length + 1))
    }
  }
  return null
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    GET: {
      summary: 'OAuth callback — exchange code, persist credentials, create per-user channel',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 302, description: 'Redirect back to returnUrl with flash query params' },
      ],
    },
  },
}
export default GET
