import { readFile } from 'node:fs/promises'
import { decodeProtectedHeader, errors as joseErrors, importJWK, jwtVerify, type JWK, type JWTPayload } from 'jose'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('channel_teams')

export const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com'
export const BOT_FRAMEWORK_OPENID_METADATA_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration'
const BOT_FRAMEWORK_JWKS_HOST = 'login.botframework.com'
export const TEAMS_CHANNEL_ID = 'msteams'
export const ALLOWED_ALGORITHMS = ['RS256'] as const
export const CLOCK_SKEW_SECONDS = 300
export const MAX_AUTHORIZATION_HEADER_LENGTH = 8192
export const JWKS_TTL_MS = 24 * 60 * 60 * 1000
export const JWKS_MIN_REFETCH_INTERVAL_MS = 5 * 60 * 1000
export const JWKS_FAILURE_COOLDOWN_MS = 10 * 1000
const JWKS_FETCH_TIMEOUT_MS = 5000

export const TEAMS_FAKE_CONNECTOR_ENV = 'OM_CHANNEL_TEAMS_FAKE_CONNECTOR'
export const TEAMS_TEST_JWKS_PATH_ENV = 'OM_CHANNEL_TEAMS_TEST_JWKS_PATH'

export type InboundAuthErrorCode =
  | 'not_configured'
  | 'missing_header'
  | 'invalid_scheme'
  | 'token_too_large'
  | 'malformed_token'
  | 'unsupported_alg'
  | 'channel_not_allowed'
  | 'unknown_kid'
  | 'key_not_endorsed'
  | 'invalid_key'
  | 'invalid_signature'
  | 'wrong_issuer'
  | 'wrong_audience'
  | 'expired'
  | 'not_yet_valid'
  | 'missing_claim'
  | 'service_url_mismatch'
  | 'tenant_mismatch'
  | 'jwks_unavailable'

export class InboundAuthError extends Error {
  readonly code: InboundAuthErrorCode
  readonly status = 401

  constructor(code: InboundAuthErrorCode, detail?: string) {
    super(`[internal] Teams inbound auth rejected: ${code}${detail ? ` (${detail})` : ''}`)
    this.name = 'InboundAuthError'
    this.code = code
  }
}

export type BotFrameworkJwk = JWK & { kid: string; endorsements?: string[] }

export type JwksFetcher = () => Promise<BotFrameworkJwk[]>

export type BotJwksCache = {
  getKey(kid: string): Promise<BotFrameworkJwk | null>
}

export type BotJwksCacheOptions = {
  fetchKeys: JwksFetcher
  now?: () => number
  ttlMs?: number
  minRefetchIntervalMs?: number
  failureCooldownMs?: number
}

export function createBotJwksCache(options: BotJwksCacheOptions): BotJwksCache {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? JWKS_TTL_MS
  const minRefetchIntervalMs = options.minRefetchIntervalMs ?? JWKS_MIN_REFETCH_INTERVAL_MS
  const failureCooldownMs = options.failureCooldownMs ?? JWKS_FAILURE_COOLDOWN_MS
  let keys: Map<string, BotFrameworkJwk> | null = null
  let fetchedAt = 0
  let failedAt: number | null = null
  let inflight: Promise<void> | null = null

  const refresh = (): Promise<void> => {
    if (!inflight) {
      inflight = options
        .fetchKeys()
        .then((list) => {
          keys = new Map(list.map((key) => [key.kid, key]))
          fetchedAt = now()
          failedAt = null
        })
        .catch((error: unknown) => {
          failedAt = now()
          throw new InboundAuthError('jwks_unavailable', error instanceof Error ? error.message : undefined)
        })
        .finally(() => {
          inflight = null
        })
    }
    return inflight
  }

  return {
    async getKey(kid) {
      const current = now()
      if (keys && current - fetchedAt < ttlMs) {
        const hit = keys.get(kid)
        if (hit) return hit
        // An unknown kid may signal key rotation, but refetch at most once per interval so forged kids cannot drive a refetch storm.
        if (current - fetchedAt < minRefetchIntervalMs) return null
      }
      if (failedAt !== null && current - failedAt < failureCooldownMs) {
        throw new InboundAuthError('jwks_unavailable', 'cooling down after failed fetch')
      }
      await refresh()
      return keys?.get(kid) ?? null
    },
  }
}

function toBotFrameworkKeys(raw: unknown): BotFrameworkJwk[] {
  const list = (raw as { keys?: unknown } | null)?.keys
  if (!Array.isArray(list)) throw new Error('[internal] JWKS document has no keys array')
  return list.filter(
    (key): key is BotFrameworkJwk =>
      !!key &&
      typeof key === 'object' &&
      (key as JWK).kty === 'RSA' &&
      typeof (key as JWK).kid === 'string' &&
      ((key as JWK).use === undefined || (key as JWK).use === 'sig'),
  )
}

export function createBotFrameworkJwksFetcher(fetchImpl: typeof fetch = fetch): JwksFetcher {
  const getJson = async (url: string): Promise<unknown> => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS), redirect: 'error' })
    if (!response.ok) throw new Error(`[internal] HTTP ${response.status} from ${url}`)
    return response.json()
  }
  return async () => {
    const metadata = (await getJson(BOT_FRAMEWORK_OPENID_METADATA_URL)) as { jwks_uri?: unknown } | null
    const jwksUri = typeof metadata?.jwks_uri === 'string' ? new URL(metadata.jwks_uri) : null
    if (!jwksUri || jwksUri.protocol !== 'https:' || jwksUri.hostname !== BOT_FRAMEWORK_JWKS_HOST) {
      throw new Error('[internal] OpenID metadata jwks_uri is missing or not on the Bot Framework host')
    }
    return toBotFrameworkKeys(await getJson(jwksUri.toString()))
  }
}

type Env = Record<string, string | undefined>

/**
 * Path of a PUBLIC JWKS file the test harness generates per environment. Honored only together with
 * the fake connector flag; the app never holds a private key and no signing key is committed.
 */
export function resolveTestJwksPath(env: Env = process.env): string | null {
  if (parseBooleanToken(env[TEAMS_FAKE_CONNECTOR_ENV]) !== true) return null
  return env[TEAMS_TEST_JWKS_PATH_ENV]?.trim() || null
}

export function createFileJwksFetcher(filePath: string): JwksFetcher {
  return async () => toBotFrameworkKeys(JSON.parse(await readFile(filePath, 'utf8')))
}

let warnedTestJwks = false

export function resolveBotJwksFetcher(env: Env = process.env, fetchImpl: typeof fetch = fetch): JwksFetcher {
  const testJwksPath = resolveTestJwksPath(env)
  if (!testJwksPath) return createBotFrameworkJwksFetcher(fetchImpl)
  if (!warnedTestJwks) {
    warnedTestJwks = true
    logger.warn(
      `Teams inbound auth trusts the TEST JWKS file instead of Bot Framework (${TEAMS_FAKE_CONNECTOR_ENV} and ${TEAMS_TEST_JWKS_PATH_ENV} are set). This must never be set in production.`,
      { env: TEAMS_TEST_JWKS_PATH_ENV },
    )
  }
  return createFileJwksFetcher(testJwksPath)
}

let defaultCache: BotJwksCache | null = null

export function getDefaultBotJwksCache(): BotJwksCache {
  if (!defaultCache) defaultCache = createBotJwksCache({ fetchKeys: resolveBotJwksFetcher() })
  return defaultCache
}

export type VerifyBotRequestInput = {
  authorization: string | null | undefined
  appId: string
  entraTenantId: string
  serviceUrl: string
  channelId: string
}

export type VerifyBotRequestDeps = {
  jwks?: BotJwksCache
  now?: () => number
}

export type VerifiedBotRequest = {
  appId: string
  serviceUrl: string
  channelId: typeof TEAMS_CHANNEL_ID
  keyId: string
  claims: JWTPayload
}

const BEARER_PATTERN = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i

function mapJoseError(error: unknown): InboundAuthError {
  if (error instanceof InboundAuthError) return error
  if (error instanceof joseErrors.JWTExpired) return new InboundAuthError('expired')
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    if (error.reason === 'missing') return new InboundAuthError('missing_claim', error.claim)
    if (error.claim === 'iss') return new InboundAuthError('wrong_issuer')
    if (error.claim === 'aud') return new InboundAuthError('wrong_audience')
    if (error.claim === 'nbf') return new InboundAuthError('not_yet_valid')
    return new InboundAuthError('missing_claim', error.claim)
  }
  if (error instanceof joseErrors.JWSSignatureVerificationFailed) return new InboundAuthError('invalid_signature')
  if (error instanceof joseErrors.JOSEAlgNotAllowed) return new InboundAuthError('unsupported_alg')
  return new InboundAuthError('malformed_token', error instanceof Error ? error.name : undefined)
}

/**
 * Verifies a Bot Connector -> bot request per Microsoft "Authenticate requests from the Bot Connector service".
 * Resolves only when every check passes; otherwise throws InboundAuthError. Messages never contain the token.
 */
export async function verifyBotFrameworkRequest(
  input: VerifyBotRequestInput,
  deps: VerifyBotRequestDeps = {},
): Promise<VerifiedBotRequest> {
  const now = deps.now ?? Date.now
  if (!input.appId || !input.entraTenantId) throw new InboundAuthError('not_configured')

  const header = input.authorization?.trim()
  if (!header) throw new InboundAuthError('missing_header')
  if (header.length > MAX_AUTHORIZATION_HEADER_LENGTH) throw new InboundAuthError('token_too_large')
  const match = BEARER_PATTERN.exec(header)
  if (!match) {
    throw new InboundAuthError(/^bearer\s/i.test(header) ? 'malformed_token' : 'invalid_scheme')
  }
  const token = match[1]

  if (input.channelId !== TEAMS_CHANNEL_ID) throw new InboundAuthError('channel_not_allowed')

  let alg: unknown
  let kid: unknown
  try {
    ;({ alg, kid } = decodeProtectedHeader(token))
  } catch {
    throw new InboundAuthError('malformed_token', 'header')
  }
  if (typeof alg !== 'string' || !(ALLOWED_ALGORITHMS as readonly string[]).includes(alg)) {
    throw new InboundAuthError('unsupported_alg')
  }
  if (typeof kid !== 'string' || kid.length === 0 || kid.length > 256) throw new InboundAuthError('unknown_kid')

  const jwk = await (deps.jwks ?? getDefaultBotJwksCache()).getKey(kid)
  if (!jwk) throw new InboundAuthError('unknown_kid')
  if (!Array.isArray(jwk.endorsements) || !jwk.endorsements.includes(input.channelId)) {
    throw new InboundAuthError('key_not_endorsed')
  }

  let key: Awaited<ReturnType<typeof importJWK>>
  try {
    const { endorsements: _endorsements, ...publicJwk } = jwk
    key = await importJWK({ ...publicJwk, alg: 'RS256' }, 'RS256')
  } catch {
    throw new InboundAuthError('invalid_key')
  }

  let payload: JWTPayload
  try {
    ;({ payload } = await jwtVerify(token, key, {
      algorithms: [...ALLOWED_ALGORITHMS],
      issuer: BOT_FRAMEWORK_ISSUER,
      audience: input.appId,
      clockTolerance: CLOCK_SKEW_SECONDS,
      currentDate: new Date(now()),
      requiredClaims: ['iss', 'aud', 'exp'],
    }))
  } catch (error) {
    throw mapJoseError(error)
  }

  const serviceUrlClaim = payload.serviceurl ?? payload.serviceUrl
  if (typeof serviceUrlClaim !== 'string' || !input.serviceUrl || serviceUrlClaim !== input.serviceUrl) {
    throw new InboundAuthError('service_url_mismatch')
  }

  // Bot Framework-issued tokens carry no tid; when one is present it must name the configured tenant.
  if (payload.tid !== undefined) {
    if (typeof payload.tid !== 'string' || payload.tid.toLowerCase() !== input.entraTenantId.toLowerCase()) {
      throw new InboundAuthError('tenant_mismatch')
    }
  }

  return { appId: input.appId, serviceUrl: input.serviceUrl, channelId: TEAMS_CHANNEL_ID, keyId: kid, claims: payload }
}
