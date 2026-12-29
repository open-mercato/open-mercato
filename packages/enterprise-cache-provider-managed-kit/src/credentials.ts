import { CacheProviderError } from '@open-mercato/cache/provider'
import type { RespCredentials, RespCredentialsProvider } from '@open-mercato/cache-redis-protocol'

export type ManagedAccessToken = {
  username?: string
  password: string
  /** Epoch milliseconds after which the token must not be presented; `null` when unknown. */
  expiresAt: number | null
}

export type ManagedAccessTokenSource = () => Promise<ManagedAccessToken>

export type CachedCredentialsOptions = {
  providerId: string
  /** Operator-safe label of the identity source, used in diagnostics. */
  sourceLabel: string
  /** Fetch a new token once the cached one is this close to expiry. */
  refreshSkewMs: number
  now?: () => number
}

export type CachedCredentialsProvider = RespCredentialsProvider & {
  /** Drop the cached token so the next call fetches a fresh one. */
  invalidate(): void
  /**
   * Delay until the next live re-`AUTH`: the configured interval, shortened so
   * it lands no later than the moment the cached token stops being fresh
   * (`expiresAt - refreshSkewMs`), where the cache fetches a new token. Never
   * below `MANAGED_REAUTH_FLOOR_MS` unless the interval itself is shorter.
   */
  nextRefreshDelayMs(maxIntervalMs: number): number
}

/** Shortest token-driven re-`AUTH` delay, so a token close to expiry cannot cause a tight loop. */
export const MANAGED_REAUTH_FLOOR_MS = 5_000

const credentialErrors = new WeakSet<object>()

const MODULE_LOADER_ERROR_CODES = new Set([
  'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG',
  'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING',
  'ERR_REQUIRE_ESM',
  'ERR_REQUIRE_ASYNC_MODULE',
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_UNSUPPORTED_ESM_URL_SCHEME',
])

const DYNAMIC_IMPORT_CALLBACK_PATTERN = /dynamic import callback/i

export function isModuleLoaderErrorCode(code: string): boolean {
  return MODULE_LOADER_ERROR_CODES.has(code)
}

/**
 * Inspect an error chain for Node.js / Jest VM module-loader failures (for
 * example `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG` when a dependency uses
 * `import()` without `--experimental-vm-modules`). Returns a stable loader
 * error code when present, or `null` for ordinary runtime/identity errors.
 */
export function findModuleLoaderErrorCode(error: unknown): string | null {
  const seen: unknown[] = []
  const queue: unknown[] = [error]
  while (queue.length > 0 && seen.length < 32) {
    const current = queue.shift()
    if (current === null || current === undefined || seen.includes(current)) continue
    seen.push(current)
    if (typeof current !== 'object') continue
    const record = current as {
      code?: unknown
      message?: unknown
      name?: unknown
      originalError?: unknown
      cause?: unknown
      lastNodeError?: unknown
      previousErrors?: unknown
      errors?: unknown
    }
    if (typeof record.code === 'string' && MODULE_LOADER_ERROR_CODES.has(record.code)) {
      return record.code
    }
    if (
      (current instanceof TypeError || record.name === 'TypeError')
      && typeof record.message === 'string'
      && DYNAMIC_IMPORT_CALLBACK_PATTERN.test(record.message)
    ) {
      return record.message.includes('--experimental-vm-modules')
        ? 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG'
        : 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING'
    }
    queue.push(record.originalError, record.cause, record.lastNodeError)
    if (Array.isArray(record.previousErrors)) queue.push(...record.previousErrors)
    if (Array.isArray(record.errors)) queue.push(...record.errors)
  }
  return null
}

/**
 * True for the sanitized error raised when the identity source could not
 * supply a credential (missing workload identity, unreachable token endpoint):
 * an environment problem, not a provider or server failure.
 */
export function isManagedCredentialUnavailableError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && credentialErrors.has(error)
}

function markCredentialError(error: CacheProviderError): CacheProviderError {
  if (error.code === 'unavailable' && findModuleLoaderErrorCode(error) === null) credentialErrors.add(error)
  return error
}

/**
 * Wrap a short-lived token source as a RESP credentials provider: tokens are
 * reused until `expiresAt - refreshSkewMs` (a token without a known expiry is
 * never reused), concurrent callers share one fetch,
 * and failures surface as a sanitized `unavailable` error (the original error
 * is kept only as the non-enumerable cause).
 */
export function createCachedCredentialsProvider(
  source: ManagedAccessTokenSource,
  options: CachedCredentialsOptions,
): CachedCredentialsProvider {
  const now = options.now ?? Date.now
  let cached: ManagedAccessToken | null = null
  let inflight: Promise<ManagedAccessToken> | null = null

  const isFresh = (token: ManagedAccessToken | null): token is ManagedAccessToken => token !== null
    && token.expiresAt !== null
    && now() < token.expiresAt - options.refreshSkewMs

  const fetchToken = (): Promise<ManagedAccessToken> => {
    if (!inflight) {
      inflight = source().then(
        (token) => {
          inflight = null
          if (!token || typeof token.password !== 'string' || token.password.length === 0) {
            throw markCredentialError(new CacheProviderError('unavailable', `Cache provider "${options.providerId}" received an empty credential from ${options.sourceLabel}`, { providerId: options.providerId }))
          }
          cached = token
          return token
        },
        (error: unknown) => {
          inflight = null
          if (error instanceof CacheProviderError) {
            throw markCredentialError(error)
          }
          const loaderCode = findModuleLoaderErrorCode(error)
          if (loaderCode) {
            throw new CacheProviderError(
              'load_failed',
              `Cache provider "${options.providerId}" failed to load the credential runtime module for ${options.sourceLabel} (${loaderCode})`,
              { providerId: options.providerId, cause: error },
            )
          }
          throw markCredentialError(new CacheProviderError(
            'unavailable',
            `Cache provider "${options.providerId}" could not obtain a credential from ${options.sourceLabel}; check the workload identity and its data-access assignment`,
            { providerId: options.providerId, cause: error },
          ))
        },
      )
    }
    return inflight
  }

  const provider = async (): Promise<RespCredentials> => {
    const token = isFresh(cached) ? cached : await fetchToken()
    return token.username !== undefined ? { username: token.username, password: token.password } : { password: token.password }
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
