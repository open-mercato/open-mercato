import type {
  ChannelAdapter,
  OAuthClientConfig,
  RefreshedCredentials,
  TenantScope,
} from './adapter'
import type { ChannelCredentialsService } from './channel-credentials'
import { resolveOAuthClientCredentials } from './oauth-client-config'

type CredentialsScope = TenantScope & { userId?: string | null }

export type RefreshCredentialsIfNeededInput = {
  adapter: ChannelAdapter
  channelId: string
  /** The channel's `credentialsRef`; a user-owned channel's refreshed tokens are written to that row. */
  credentialsRef?: string | null
  /** Current decrypted credential blob. May contain `expiresAt` (Date or ISO string). */
  credentials: Record<string, unknown>
  scope: CredentialsScope
  /** Refresh window — refresh when token expires within this many ms. Defaults to 60s. */
  refreshWindowMs?: number
  /** Force a refresh regardless of expiry — used after a 401 response from the provider. */
  force?: boolean
  /**
   * How long a pending refresh for this channel is handed to later callers.
   * Past this deadline later callers stop waiting on it and continue with their
   * stored credentials; no second refresh starts while it is unsettled.
   * Defaults to 2 minutes; `Infinity` waits on the pending refresh indefinitely.
   */
  inFlightTtlMs?: number
}

export type RefreshCredentialsIfNeededResult = {
  refreshed: boolean
  /** The latest credential blob to use for the outbound call. */
  credentials: Record<string, unknown>
}

const DEFAULT_REFRESH_WINDOW_MS = 60_000
const DEFAULT_IN_FLIGHT_TTL_MS = 120_000

/**
 * In-process single-flight for credential refresh, keyed by `channelId`. The
 * outbound-delivery worker runs at concurrency 10 in ONE process, so two
 * concurrent sends on the same channel can both pass `shouldRefresh` and both
 * call `adapter.refreshCredentials`. With rotating refresh-token providers
 * (Gmail) the second exchange invalidates the first's token and
 * flaps the channel to `requires_reauth`. Coalescing concurrent refreshes for
 * the same channel onto one in-flight promise prevents that race for the common
 * single-process case. Entries are deleted in `finally` once settled.
 *
 * A refresh that never settles (e.g. a token exchange whose response body is
 * never closed) would otherwise be handed to every later caller forever, so an
 * entry older than `inFlightTtlMs` is no longer shared: later callers proceed
 * with their stored credentials instead of hanging on it.
 */
type InFlightRefresh = { promise: Promise<RefreshCredentialsIfNeededResult>; startedAt: number }
const inFlightRefreshes = new Map<string, InFlightRefresh>()

/**
 * Refresh OAuth credentials when an access token is near expiry, or when the
 * caller forces it (e.g. after a 401 response).
 *
 * Behaviour:
 *   - No-op when the adapter does not implement `refreshCredentials?`.
 *   - No-op when the credential blob has no `expiresAt` AND `force !== true`.
 *   - Returns the refreshed credentials in-memory; persistence to
 *     `integration_credentials` happens via the `CredentialsService` if it
 *     is registered AND exposes `save()` (best-effort — failures are logged
 *     but don't block the outbound call).
 */
export async function refreshCredentialsIfNeeded(
  input: RefreshCredentialsIfNeededInput,
  deps?: { credentialsService?: ChannelCredentialsService | null; logger?: (...args: unknown[]) => void },
): Promise<RefreshCredentialsIfNeededResult> {
  const log = deps?.logger ?? (() => {})
  if (typeof input.adapter.refreshCredentials !== 'function') {
    return { refreshed: false, credentials: input.credentials }
  }

  const refreshWindow = input.refreshWindowMs ?? DEFAULT_REFRESH_WINDOW_MS
  if (!input.force && !shouldRefresh(input.credentials, refreshWindow)) {
    return { refreshed: false, credentials: input.credentials }
  }

  // Coalesce concurrent refreshes for the same channel onto one in-flight
  // promise so rotating refresh tokens are not exchanged twice in parallel.
  const existing = inFlightRefreshes.get(input.channelId)
  if (existing) {
    const inFlightTtl = input.inFlightTtlMs ?? DEFAULT_IN_FLIGHT_TTL_MS
    if (Date.now() - existing.startedAt <= inFlightTtl) return existing.promise
    log(
      '[communication_channels] credential refresh still pending past its deadline; continuing with stored credentials for channel',
      input.channelId,
    )
    return { refreshed: false, credentials: input.credentials }
  }

  const refreshCredentials = input.adapter.refreshCredentials.bind(input.adapter)
  const refreshPromise = runRefresh(input, refreshCredentials, deps, log).finally(() => {
    inFlightRefreshes.delete(input.channelId)
  })
  inFlightRefreshes.set(input.channelId, { promise: refreshPromise, startedAt: Date.now() })
  return refreshPromise
}

async function runRefresh(
  input: RefreshCredentialsIfNeededInput,
  refreshCredentials: NonNullable<ChannelAdapter['refreshCredentials']>,
  deps: { credentialsService?: ChannelCredentialsService | null; logger?: (...args: unknown[]) => void } | undefined,
  log: (...args: unknown[]) => void,
): Promise<RefreshCredentialsIfNeededResult> {
  // Resolve the tenant's OAuth client config (clientId/clientSecret) the admin
  // stored under the `channel_<providerKey>` integration at TENANT scope
  // (userId = null). The adapter uses it for the token-endpoint call. We always
  // resolve at tenant scope here — never the channel's per-user scope — because
  // the per-user row holds the user's tokens, not the client app credentials.
  let oauthClient: OAuthClientConfig | undefined
  const issuingClientId =
    typeof input.credentials.oauthClientId === 'string' && input.credentials.oauthClientId.trim().length > 0
      ? input.credentials.oauthClientId.trim()
      : undefined
  if (deps?.credentialsService) {
    try {
      const raw = await resolveOAuthClientCredentials(
        deps.credentialsService,
        input.adapter.providerKey,
        { tenantId: input.scope.tenantId, organizationId: input.scope.organizationId },
        {
          fallbackProviderKeys: input.adapter.oauthClientFallbackProviderKeys,
          matchClientId: issuingClientId,
        },
      )
      oauthClient = safeParseOAuthClient(raw)
    } catch (resolveErr) {
      log(
        '[communication_channels] resolving OAuth client config failed:',
        resolveErr instanceof Error ? resolveErr.message : resolveErr,
      )
    }
  }

  let result: RefreshedCredentials
  try {
    result = await refreshCredentials({
      channelId: input.channelId,
      credentials: input.credentials,
      scope: input.scope,
      oauthClient,
    })
  } catch (err) {
    log('[communication_channels] refreshCredentials failed:', err instanceof Error ? err.message : err)
    // Return current credentials — caller may still attempt the send with the old token.
    return { refreshed: false, credentials: input.credentials }
  }

  const rawNext = result?.credentials ?? input.credentials
  const next =
    issuingClientId && typeof rawNext.oauthClientId !== 'string'
      ? { ...rawNext, oauthClientId: issuingClientId }
      : rawNext
  if (deps?.credentialsService) {
    try {
      await saveRefreshedCredentials(
        deps.credentialsService,
        input,
        result.expiresAt ? { ...next, expiresAt: result.expiresAt.toISOString() } : next,
      )
    } catch (saveErr) {
      log('[communication_channels] persisting refreshed credentials failed:', saveErr instanceof Error ? saveErr.message : saveErr)
    }
  }

  return { refreshed: true, credentials: next }
}

async function saveRefreshedCredentials(
  service: ChannelCredentialsService,
  input: RefreshCredentialsIfNeededInput,
  credentials: Record<string, unknown>,
): Promise<void> {
  const integrationId = `channel_${input.adapter.providerKey}`
  if (!input.scope.userId) {
    await service.save?.(integrationId, credentials, input.scope)
    return
  }
  if (!input.credentialsRef) return
  await service.saveById?.(input.credentialsRef, integrationId, credentials, input.scope)
}

function shouldRefresh(credentials: Record<string, unknown>, windowMs: number): boolean {
  const expiresAtRaw = credentials?.expiresAt
  if (!expiresAtRaw) return false
  const expiresAt = parseExpiresAt(expiresAtRaw)
  if (!expiresAt) return false
  return expiresAt.getTime() - Date.now() <= windowMs
}

function parseExpiresAt(raw: unknown): Date | null {
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw : null
  if (typeof raw === 'string' || typeof raw === 'number') {
    const date = new Date(raw)
    return Number.isFinite(date.getTime()) ? date : null
  }
  return null
}

/**
 * Parse a raw `channel_<provider>` client-credential row into the
 * `OAuthClientConfig` shape adapters expect. Returns `undefined` when the row is
 * missing or malformed — the Gmail adapter then fails refresh (legacy
 * `credentials._client` fallback was removed — see #3828 / UPGRADE_NOTES).
 */
function safeParseOAuthClient(raw: unknown): OAuthClientConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const clientId = typeof record.clientId === 'string' ? record.clientId : undefined
  if (!clientId) return undefined
  const clientSecret =
    typeof record.clientSecret === 'string' ? record.clientSecret : undefined
  const scopes = Array.isArray(record.scopes)
    ? record.scopes.filter((value): value is string => typeof value === 'string')
    : undefined
  return {
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  }
}
