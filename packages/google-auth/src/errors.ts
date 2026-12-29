export class GoogleHttpError extends Error {
  readonly status: number
  readonly headers: Headers
  readonly body: string
  readonly code: string

  constructor(
    message: string,
    options: {
      status: number
      headers: Headers
      body: string
      code?: string
    },
  ) {
    super(message)
    this.name = 'GoogleHttpError'
    this.status = options.status
    this.headers = options.headers
    this.body = options.body
    this.code = options.code ?? 'google_http_error'
  }
}

/**
 * Google signals per-user/project quota exhaustion with HTTP 403 + an error
 * reason of `rateLimitExceeded` or `userRateLimitExceeded` (not only 429).
 */
export function isRateLimit403(body: string): boolean {
  return /rateLimitExceeded|userRateLimitExceeded/i.test(body)
}

/**
 * Google signals missing OAuth scope (e.g. user unticked Calendar permission in
 * granular consent screen) with HTTP 403 + `insufficientPermissions` in
 * `error.errors[].reason` or `ACCESS_TOKEN_SCOPE_INSUFFICIENT` in `error.details[]`.
 */
export function isInsufficientScope403(body: string): boolean {
  if (!body) return false
  try {
    const parsed = JSON.parse(body) as {
      error?: {
        errors?: Array<{ reason?: string }>
        details?: Array<{ reason?: string }>
      }
    }
    const errors = parsed?.error?.errors
    if (Array.isArray(errors) && errors.some((e) => e?.reason === 'insufficientPermissions')) {
      return true
    }
    const details = parsed?.error?.details
    if (
      Array.isArray(details) &&
      details.some((d) => d?.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')
    ) {
      return true
    }
  } catch {
    // Fall through to regex fallback on raw text
  }
  return /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(body)
}

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into seconds.
 */
export function parseRetryAfterSeconds(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const asNum = Number(trimmed)
  if (Number.isFinite(asNum) && asNum >= 0) {
    return asNum
  }
  const parsedDate = Date.parse(trimmed)
  if (Number.isFinite(parsedDate)) {
    const deltaSeconds = Math.ceil((parsedDate - Date.now()) / 1000)
    return deltaSeconds > 0 ? deltaSeconds : 0
  }
  return undefined
}
