import { NextResponse } from 'next/server'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getAppBaseUrl, toAbsoluteUrl } from '@open-mercato/shared/lib/url'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  ChannelSubjectMismatchError,
  createConnectedChannelRow,
  MailboxAlreadyConnectedError,
  ReconnectTargetInvalidError,
} from '../../../../../lib/connect-channel'
import {
  ChannelRevocationInProgressError,
  withOAuthReconnectFence,
} from '../../../../../lib/credential-revocation-fence'
import { getChannelAdapter } from '../../../../../lib/adapter-registry-singleton'
import { resolveOAuthClientCredentials } from '../../../../../lib/oauth-client-config'
import {
  isCalendarOnlyChannelType,
  resolveProviderRequiredConnectFeatures,
} from '../../../../../lib/provider-policy'
import { resolveValidatedOrganizationScopeForOAuth } from '../../../../../lib/oauth-org-scope'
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
import { emitCommunicationChannelsEvent } from '../../../../../events'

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

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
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

  const auth = await getAuthFromRequest(req)
  const cookieValue = req.headers.get('cookie') ?? ''
  const stateCookie = parseCookie(cookieValue, COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME)

  // Handle provider-side cancellation / error (e.g. `error=access_denied`).
  // Verify the state cookie when possible so the user returns to the page that
  // started the flow (such as Calendar Hub) instead of losing context, and
  // consume the state nonce when valid so cancelled states cannot be replayed.
  if (error) {
    let errorReturnUrl = DEFAULT_OAUTH_RETURN_URL
    if (auth?.sub && auth.tenantId && stateCookie) {
      try {
        const verified = verifyOAuthState({
          cookie: stateCookie,
          expectedUserId: auth.sub as string,
          expectedProviderKey: provider,
          expectedState: stateParam || undefined,
        })
        if (verified.tenantId === auth.tenantId) {
          errorReturnUrl = normalizeOAuthReturnUrl(verified.returnUrl, DEFAULT_OAUTH_RETURN_URL)
          try {
            const container = await createRequestContainer()
            const cache = (() => { try { return container.resolve('cache') } catch { return null } })()
            if (
              cache &&
              typeof (cache as OAuthStateConsumeStore).has === 'function' &&
              typeof (cache as OAuthStateConsumeStore).set === 'function'
            ) {
              await consumeOAuthStateOnce(cache as OAuthStateConsumeStore, verified)
            }
          } catch {
            // Best-effort consumption on cancellation error
          }
        }
      } catch {
        // Fall back safely to default returnUrl on invalid/expired state
      }
    }
    return redirectWithFlash(req, errorReturnUrl, { type: 'error', code: error, provider })
  }
  if (!code || !stateParam) {
    return redirectWithFlash(req, DEFAULT_OAUTH_RETURN_URL, {
      type: 'error',
      code: 'missing_code_or_state',
      provider,
    })
  }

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
  const exchangeOAuthCode = adapter.exchangeOAuthCode.bind(adapter)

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

  // Enforce connect permissions on the callback leg too (for example
  // `calendar_sync.connect` + `communication_channels.connect_user_channel`).
  const extraRequiredFeatures = resolveProviderRequiredConnectFeatures(adapter)
  const rbac = (() => {
    try {
      return container.resolve('rbacService') as RbacServiceLike
    } catch {
      return null
    }
  })()
  if (extraRequiredFeatures.length > 0) {
    const requiredFeatures = Array.from(
      new Set(['communication_channels.connect_user_channel', ...extraRequiredFeatures]),
    )
    if (!rbac || typeof rbac.userHasAllFeatures !== 'function') {
      return redirectWithFlash(req, returnUrl, {
        type: 'error',
        code: 'forbidden',
        provider,
      })
    }
    const allowed = await rbac.userHasAllFeatures(auth.sub as string, requiredFeatures, {
      tenantId: statePayload.tenantId,
      organizationId: statePayload.organizationId ?? currentOrgId ?? null,
    })
    if (!allowed) {
      return redirectWithFlash(req, returnUrl, {
        type: 'error',
        code: 'forbidden',
        provider,
      })
    }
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
    organizationId: statePayload.organizationId ?? currentOrgId ?? null,
  }, {
    requireComplete: true,
    fallbackProviderKeys: adapter.oauthClientFallbackProviderKeys,
  })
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

  // Resolve the EM up front for optional OAuth reconnect fencing (serialized
  // against concurrent disconnect/delete credential revocation so an in-flight
  // provider revoke never kills a newly exchanged OAuth grant).
  const rawEmForFence = tryResolve<EntityManager>(container, 'em')
  // Fork per-request EM so fence transactions stay isolated from any shared request identity map.
  const emForFence = rawEmForFence && typeof rawEmForFence.fork === 'function'
    ? rawEmForFence.fork()
    : (rawEmForFence ?? null)

  let channel
  let persistedRef: string | null = null
  try {
    const fenced = await withOAuthReconnectFence(
      emForFence,
      {
        tenantId: statePayload.tenantId,
        userId: auth.sub as string,
        providerKey: provider,
      },
      async () => {
        let exchanged
        try {
          exchanged = await exchangeOAuthCode({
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
          return {
            errorResponse: redirectWithFlash(req, returnUrl, {
              type: 'error',
              code: 'exchange_failed',
              provider,
            }),
          }
        }

        // Persist the encrypted credentials in the channel's own per-user
        // `integration_credentials` row, once the channel to connect is known.
        const em = emForFence ?? (container.resolve('em') as EntityManager).fork()
        const integrationsAvailable = !hasEnabledModulesRegistry() || isModuleEnabled('integrations')
        const issuingClientId =
          typeof oauthClientCredentials.clientId === 'string' && oauthClientCredentials.clientId.trim().length > 0
            ? oauthClientCredentials.clientId.trim()
            : undefined
        const persistCredentials = async (target: { channelId: string; organizationId: string | null; em: EntityManager }) =>
          (persistedRef = await persistChannelCredentials(integrationsAvailable ? credentialsService : null, {
            providerKey: provider,
            channelId: target.channelId,
            em: target.em,
            credentials: {
              ...exchanged.credentials,
              ...(issuingClientId ? { oauthClientId: issuingClientId } : {}),
              userId: auth.sub,
              expiresAt: exchanged.expiresAt ? exchanged.expiresAt.toISOString() : undefined,
            },
            scope: {
              tenantId: statePayload.tenantId,
              organizationId: target.organizationId ?? statePayload.tenantId,
              userId: auth.sub as string,
            },
          }))

        // Fast-fail subject mismatch when state bound an expectedSubject for reconnect
        // before touching the database or persisting credentials.
        const exchangeSubject =
          typeof exchanged.providerSubject === 'string' && exchanged.providerSubject.trim().length > 0
            ? exchanged.providerSubject.trim()
            : null
        if (statePayload.expectedSubject && exchangeSubject !== statePayload.expectedSubject) {
          return {
            errorResponse: redirectWithFlash(req, returnUrl, {
              type: 'error',
              code: 'account_mismatch',
              provider,
            }),
          }
        }

        const externalIdentifier = exchanged.externalIdentifier ?? null
        const displayName = exchanged.displayName ?? externalIdentifier ?? `${provider} channel`
        // Fail-safe: if credentials persistence failed (no `credentialsRef` available),
        // create the channel in `requires_reauth` so workers don't poll a channel that
        // has no usable credentials. The user can re-run the OAuth flow to recover
        // (see review R2-H4 / F6, 2026-05-26).
        const created = await createConnectedChannelRow({
          em,
          adapter,
          providerKey: provider,
          displayName,
          externalIdentifier,
          credentialsRefId: null,
          persistCredentials,
          userId: auth.sub as string,
          scope: { tenantId: statePayload.tenantId, organizationId: statePayload.organizationId ?? null },
          adoptUnidentifiedChannel: Boolean(externalIdentifier) && !statePayload.reconnectChannelId,
          initialChannelState: exchanged.initialChannelState,
          ...(exchangeSubject ? { providerSubject: exchangeSubject } : {}),
          ...(statePayload.reconnectChannelId ? { reconnectChannelId: statePayload.reconnectChannelId } : {}),
        })
        return { channel: created }
      },
    )
    if ('errorResponse' in fenced && fenced.errorResponse) {
      return fenced.errorResponse
    }
    channel = fenced.channel
  } catch (err) {
    if (err instanceof ChannelRevocationInProgressError) {
      return redirectWithFlash(req, returnUrl, {
        type: 'error',
        code: 'revocation_in_progress',
        provider,
      })
    }
    if (err instanceof ChannelSubjectMismatchError) {
      return redirectWithFlash(req, returnUrl, {
        type: 'error',
        code: 'account_mismatch',
        provider,
      })
    }
    if (err instanceof ReconnectTargetInvalidError) {
      return redirectWithFlash(req, returnUrl, {
        type: 'error',
        code: 'reconnect_target_invalid',
        provider,
      })
    }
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
    await emitCommunicationChannelsEvent(
      'communication_channels.channel.requires_reauth',
      {
        channelId: channel.id,
        providerKey: channel.providerKey,
        channelType: channel.channelType,
        reason: 'credentials_persist_failed',
        tenantId: statePayload.tenantId,
        organizationId: channel.organizationId ?? null,
      },
      { persistent: true },
    )
    return redirectWithFlash(req, returnUrl, { type: 'error', code: 'credentials_persist_failed', provider })
  }

  await emitCommunicationChannelsEvent(
    'communication_channels.channel.connected',
    {
      channelId: channel.id,
      providerKey: channel.providerKey,
      channelType: channel.channelType,
      userId: channel.userId ?? null,
      tenantId: statePayload.tenantId,
      organizationId: channel.organizationId ?? null,
    },
    { persistent: true },
  )

  // Spec C § Phase C5 — best-effort push registration for OAuth providers
  // that support it (Gmail). Same shape as the credential-connect
  // path: failures persist as `pushStatus='failed'` on channelState and DO
  // NOT fail the connect — polling fallback covers until the operator clicks
  // "Re-register push" on the channels page.
  const adapterSupportsPush =
    typeof adapter.registerPush === 'function' && typeof adapter.unregisterPush === 'function'
  const pushScopeOrgId = statePayload.organizationId
  const pushUrlAllowed =
    typeof adapter.resolvePushNotificationUrl !== 'function' ||
    (pushScopeOrgId
      ? adapter.resolvePushNotificationUrl({
          scope: { tenantId: statePayload.tenantId, organizationId: pushScopeOrgId },
        }) !== null
      : false)
  if (adapterSupportsPush && pushScopeOrgId && pushUrlAllowed) {
    try {
      const { pushRegister } = await import('../../../../../commands/push-register')
      await pushRegister({
        container,
        scope: {
          tenantId: statePayload.tenantId,
          organizationId: pushScopeOrgId,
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
