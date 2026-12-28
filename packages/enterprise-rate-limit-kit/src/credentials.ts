import { z } from 'zod'
import { RateLimitProviderError } from '@open-mercato/shared/lib/ratelimit/provider'

export type ManagedAccessToken = {
  username?: string
  password: string
  /** Epoch milliseconds after which the token must not be presented; `null` when unknown. */
  expiresAt: number | null
}

export type ManagedAccessTokenSource = () => Promise<ManagedAccessToken>

export type ManagedRespCredentials = {
  username?: string
  password: string
}

export type CachedCredentialsOptions = {
  providerId: string
  /** Operator-safe label of the identity source, used in diagnostics. */
  sourceLabel: string
  /** Fetch a new token once the cached one is this close to expiry (default: 300_000 ms). */
  refreshSkewMs: number
  now?: () => number
}

export type CachedCredentialsProvider = (() => Promise<ManagedRespCredentials>) & {
  invalidate(): void
  /**
   * Delay until the next live re-`AUTH`: the configured interval, shortened so
   * it lands no later than `expiresAt - refreshSkewMs`, clamped to
   * `MANAGED_REAUTH_FLOOR_MS` (5 s) so a near-expiry token cannot spin.
   */
  nextRefreshDelayMs(maxIntervalMs: number): number
}

/** Shortest token-driven re-`AUTH` delay (5 s scheduling floor). */
export const MANAGED_REAUTH_FLOOR_MS = 5_000
/** Default proactive refresh skew before token expiry (5 minutes). */
export const DEFAULT_TOKEN_REFRESH_SKEW_MS = 5 * 60_000
/** Valid operator re-auth interval range (1–30 minutes). */
export const MANAGED_REAUTH_LIMITS = { minMs: 60_000, maxMs: 30 * 60_000 } as const

const credentialErrors = new WeakSet<object>()

export function isManagedCredentialUnavailableError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && credentialErrors.has(error)
}

function markCredentialError(error: RateLimitProviderError): RateLimitProviderError {
  if (error.code === 'unavailable') credentialErrors.add(error)
  return error
}

export function createCachedCredentialsProvider(
  source: ManagedAccessTokenSource,
  options: CachedCredentialsOptions,
): CachedCredentialsProvider {
  const now = options.now ?? Date.now
  let cached: ManagedAccessToken | null = null
  let inflight: Promise<ManagedAccessToken> | null = null

  const isFresh = (token: ManagedAccessToken | null): token is ManagedAccessToken =>
    token !== null
    && token.expiresAt !== null
    && now() < token.expiresAt - options.refreshSkewMs

  const fetchToken = (): Promise<ManagedAccessToken> => {
    if (!inflight) {
      inflight = source().then(
        (token) => {
          inflight = null
          if (!token || typeof token.password !== 'string' || token.password.length === 0) {
            throw markCredentialError(
              new RateLimitProviderError(
                'unavailable',
                `Rate-limit provider "${options.providerId}" received an empty credential from ${options.sourceLabel}`,
                { providerId: options.providerId },
              ),
            )
          }
          cached = token
          return token
        },
        (error: unknown) => {
          inflight = null
          if (error instanceof RateLimitProviderError) {
            throw markCredentialError(error)
          }
          throw markCredentialError(
            new RateLimitProviderError(
              'unavailable',
              `Rate-limit provider "${options.providerId}" could not obtain a credential from ${options.sourceLabel}; check workload identity and data-access permissions`,
              { providerId: options.providerId, cause: error },
            ),
          )
        },
      )
    }
    return inflight
  }

  const provider = async (): Promise<ManagedRespCredentials> => {
    const token = isFresh(cached) ? cached : await fetchToken()
    return token.username !== undefined
      ? { username: token.username, password: token.password }
      : { password: token.password }
  }

  return Object.assign(provider, {
    invalidate() {
      cached = null
    },
    nextRefreshDelayMs(maxIntervalMs: number): number {
      if (cached === null || cached.expiresAt === null) return maxIntervalMs
      const untilStale = cached.expiresAt - options.refreshSkewMs - now()
      return Math.min(maxIntervalMs, Math.max(MANAGED_REAUTH_FLOOR_MS, untilStale))
    },
  })
}

const pemSchema = z.string().min(1).max(64 * 1024)

export const managedHostSchema = z.string().trim().min(1).max(255)
export const managedPortSchema = z.number().int().min(1).max(65535)
export const managedNamespaceSchema = z.string().trim().regex(/^[a-zA-Z0-9._-]{1,64}$/, 'Expected a valid namespace (1–64 chars: a-zA-Z0-9._-)')

/** Strict TLS schema with certificate + hostname verification always on (no `rejectUnauthorized` bypass). */
export const managedTlsSchema = z.object({
  ca: pemSchema.optional(),
  servername: z.string().trim().min(1).max(255).optional(),
}).strict()

/** Strict TLS schema requiring an instance CA certificate (e.g. GCP Memorystore private CA). */
export const managedTlsWithCaSchema = z.object({
  ca: pemSchema,
  servername: z.string().trim().min(1).max(255).optional(),
}).strict()

export type ManagedTlsSettings = z.infer<typeof managedTlsSchema>

export const managedRateLimitTuningShape = {
  connectTimeoutMs: z.number().int().min(100).max(30_000).default(3_000),
  commandTimeoutMs: z.number().int().min(50).max(10_000).default(1_000),
}

export type ManagedRateLimitTuning = {
  connectTimeoutMs: number
  commandTimeoutMs: number
}

const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/

export function toStrictTlsOptions(
  host: string,
  tls: ManagedTlsSettings | undefined,
): { ca?: string; servername?: string; rejectUnauthorized: true } {
  const servername = tls?.servername !== undefined
    ? tls.servername
    : (IPV4_PATTERN.test(host) || host.includes(':') ? undefined : host)
  return {
    ...(tls?.ca !== undefined ? { ca: tls.ca } : {}),
    ...(servername !== undefined ? { servername } : {}),
    rejectUnauthorized: true,
  }
}

export function redactManagedTls(tls: ManagedTlsSettings | undefined): Record<string, unknown> {
  return {
    enabled: true,
    ca: tls?.ca !== undefined ? 'configured' : 'system',
    servername: tls?.servername === undefined ? 'default' : 'configured',
    hostnameVerification: true,
  }
}

export function redactManagedRateLimitTuning(config: ManagedRateLimitTuning): Record<string, unknown> {
  return {
    connectTimeoutMs: config.connectTimeoutMs,
    commandTimeoutMs: config.commandTimeoutMs,
  }
}
