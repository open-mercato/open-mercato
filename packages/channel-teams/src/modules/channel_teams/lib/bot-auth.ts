import { createHash } from 'node:crypto'
import { z } from 'zod'
import { fetchWithTimeout } from '@open-mercato/shared/lib/http/fetchWithTimeout'

export const BOT_FRAMEWORK_SCOPE = 'https://api.botframework.com/.default'
export const TOKEN_EXPIRY_SKEW_MS = 5 * 60 * 1000
export const TOKEN_FAILURE_BACKOFF_MS = 5_000
const TOKEN_REQUEST_TIMEOUT_MS = 10_000
const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export type BotAuthCredentials = {
  appId: string
  clientSecret: string
  entraTenantId: string
}

export type BotAuthScope = {
  tenantId?: string | null
  organizationId?: string | null
}

/** `invalid_credentials`: Entra rejected the app/secret/tenant (400/401). `transient`: retry later. */
export type BotAuthErrorKind = 'invalid_credentials' | 'transient'

export class BotAuthError extends Error {
  readonly status: number
  readonly kind: BotAuthErrorKind
  readonly code: string | null
  constructor(message: string, status: number, kind: BotAuthErrorKind, code: string | null = null) {
    super(message)
    this.name = 'BotAuthError'
    this.status = status
    this.kind = kind
    this.code = code
  }
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().positive(),
})

type CachedToken = { token: string; expiresAt: number }
type CachedFailure = { error: BotAuthError; until: number }

const tokenCache = new Map<string, CachedToken>()
const failureCache = new Map<string, CachedFailure>()
const inFlight = new Map<string, Promise<string>>()

export function buildTokenEndpoint(entraTenantId: string): string {
  if (!GUID_PATTERN.test(entraTenantId)) {
    throw new BotAuthError('[internal] Entra tenant id must be a GUID', 0, 'invalid_credentials', 'invalid_tenant_id')
  }
  return `https://login.microsoftonline.com/${entraTenantId.toLowerCase()}/oauth2/v2.0/token`
}

// The secret fingerprint makes a rotated secret miss the cache instead of reusing the old token.
function cacheKey(credentials: BotAuthCredentials, scope: BotAuthScope): string {
  const secretFingerprint = createHash('sha256').update(credentials.clientSecret).digest('hex').slice(0, 16)
  return [
    scope.tenantId ?? '',
    scope.organizationId ?? '',
    credentials.entraTenantId.toLowerCase(),
    credentials.appId.toLowerCase(),
    secretFingerprint,
  ].join(':')
}

async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: unknown; error_description?: unknown }
    const description = typeof body.error_description === 'string' ? body.error_description : ''
    const aadsts = description.match(/AADSTS\d+/)?.[0]
    const error = typeof body.error === 'string' ? body.error.slice(0, 64) : null
    return [error, aadsts].filter(Boolean).join(' ') || null
  } catch {
    return null
  }
}

async function requestToken(credentials: BotAuthCredentials): Promise<{ token: string; expiresInMs: number }> {
  const endpoint = buildTokenEndpoint(credentials.entraTenantId)
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: credentials.appId,
    client_secret: credentials.clientSecret,
    scope: BOT_FRAMEWORK_SCOPE,
  })
  let response: Response
  try {
    response = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      redirect: 'manual',
      timeoutMs: TOKEN_REQUEST_TIMEOUT_MS,
    })
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error'
    throw new BotAuthError(`[internal] Bot token request failed (${name})`, 0, 'transient', 'network')
  }
  if (!response.ok) {
    const code = await readErrorCode(response)
    const kind: BotAuthErrorKind = response.status === 400 || response.status === 401 ? 'invalid_credentials' : 'transient'
    throw new BotAuthError(`[internal] Bot token request rejected: HTTP ${response.status}${code ? ` ${code}` : ''}`, response.status, kind, code)
  }
  let json: unknown
  try {
    json = await response.json()
  } catch {
    json = null
  }
  const parsed = tokenResponseSchema.safeParse(json)
  if (!parsed.success) {
    throw new BotAuthError('[internal] Bot token response malformed', response.status, 'transient', 'malformed_response')
  }
  return { token: parsed.data.access_token, expiresInMs: parsed.data.expires_in * 1000 }
}

/**
 * Bot Framework access token for a single-tenant bot (client credentials against the tenant-specific
 * Entra endpoint). Cached in memory only, until `expires_in - 5 min`; concurrent callers share one
 * request; a failure is replayed for {@link TOKEN_FAILURE_BACKOFF_MS} so a burst of jobs does not
 * hammer Entra. Errors never carry the secret or the token.
 */
export async function getBotAccessToken(credentials: BotAuthCredentials, scope: BotAuthScope = {}): Promise<string> {
  const key = cacheKey(credentials, scope)
  const now = Date.now()
  const cached = tokenCache.get(key)
  if (cached && cached.expiresAt > now) return cached.token
  const failure = failureCache.get(key)
  if (failure && failure.until > now) throw failure.error
  const pending = inFlight.get(key)
  if (pending) return pending

  const request = requestToken(credentials)
    .then(({ token, expiresInMs }) => {
      failureCache.delete(key)
      const expiresAt = Date.now() + expiresInMs - TOKEN_EXPIRY_SKEW_MS
      if (expiresAt > Date.now()) tokenCache.set(key, { token, expiresAt })
      return token
    })
    .catch((error: unknown) => {
      const authError = error instanceof BotAuthError
        ? error
        : new BotAuthError('[internal] Bot token request failed', 0, 'transient', 'unknown')
      failureCache.set(key, { error: authError, until: Date.now() + TOKEN_FAILURE_BACKOFF_MS })
      throw authError
    })
    .finally(() => {
      inFlight.delete(key)
    })
  inFlight.set(key, request)
  return request
}

/** Drop a cached token, e.g. after the Connector answered 401 with it. */
export function invalidateBotAccessToken(credentials: BotAuthCredentials, scope: BotAuthScope = {}): void {
  const key = cacheKey(credentials, scope)
  tokenCache.delete(key)
  failureCache.delete(key)
}

export function resetBotAuthCacheForTests(): void {
  tokenCache.clear()
  failureCache.clear()
  inFlight.clear()
}
