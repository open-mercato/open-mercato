import {
  CalendarAuthError,
  CalendarNotFoundError,
  CalendarProviderUnavailableError,
  CalendarRateLimitError,
  CalendarVersionConflictError,
  type CalendarProviderTransport,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider'
import {
  isInsufficientScope403,
  isRateLimit403,
  parseRetryAfterSeconds,
} from '@open-mercato/google-auth'
import { readGoogleCalendarConfig } from './config'

export class GoogleCalendarGoneError extends CalendarNotFoundError {}

export class GoogleCalendarApiError extends Error {
  readonly status: number
  readonly body: string
  readonly code: string

  constructor(message: string, status: number, body: string, code = 'google_calendar_api_error') {
    super(message)
    this.name = 'GoogleCalendarApiError'
    this.status = status
    this.body = body
    this.code = code
  }
}

export type GoogleCalendarRequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  path: string
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  headers?: Record<string, string>
  accessToken: string | null
  signal: AbortSignal
  deadline: number
  allowNotFound?: boolean
}

const MAX_ATTEMPTS = 3
const BACKOFF_MS = [1000, 2000]
const MAX_INLINE_RETRY_AFTER_MS = 5000

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  if (signal?.aborted) {
    throw new CalendarProviderUnavailableError('Request aborted during retry backoff')
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new CalendarProviderUnavailableError('Request aborted during retry backoff'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const clamped = Math.max(1, Math.floor(timeoutMs))
  const timeoutSignal = AbortSignal.timeout(clamped)
  if (!externalSignal) return timeoutSignal
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timeoutSignal])
  }
  return externalSignal
}

async function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    response.text().then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function mapGoogleHttpError(
  status: number,
  body: string,
  headers: Headers,
  path: string,
): Error {
  if (status === 401) {
    return new CalendarAuthError(`Google Calendar unauthorized (401) on ${path}`)
  }
  const retryAfter = parseRetryAfterSeconds(headers.get('retry-after'))
  if (status === 429 || (status === 403 && isRateLimit403(body))) {
    return new CalendarRateLimitError(`Google Calendar rate limit (${status}) on ${path}`, {
      retryAfter,
    })
  }
  if (status === 403 && isInsufficientScope403(body)) {
    return new CalendarAuthError(`Google Calendar insufficient permissions (403) on ${path}`)
  }
  if (status === 403) {
    const apiDisabled = /"reason"\s*:\s*"(?:accessNotConfigured|SERVICE_DISABLED)"/.test(body)
    return new GoogleCalendarApiError(
      `Google Calendar forbidden (403) on ${path}`,
      status,
      body,
      apiDisabled ? 'google_calendar_api_disabled' : 'google_calendar_forbidden',
    )
  }
  if (status === 412) {
    return new CalendarVersionConflictError(`Google Calendar ETag mismatch (412) on ${path}`)
  }
  if (status === 410) {
    return new GoogleCalendarGoneError(`Google Calendar resource gone (410) on ${path}`)
  }
  if (status === 404) {
    return new CalendarNotFoundError(`Google Calendar resource not found (${status}) on ${path}`)
  }
  if (status >= 500) {
    return new CalendarProviderUnavailableError(`Google Calendar server error (${status}) on ${path}`)
  }
  return new GoogleCalendarApiError(
    `Google Calendar HTTP ${status} on ${path}`,
    status,
    body,
    `google_calendar_http_${status}`,
  )
}

export class GoogleCalendarClient {
  private readonly transport: CalendarProviderTransport
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly apiBaseUrlOverride?: string
  private readonly requestTimeoutMsOverride?: number

  constructor(options?: {
    transport?: CalendarProviderTransport
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
    apiBaseUrl?: string
    requestTimeoutMs?: number
  }) {
    this.transport = options?.transport ?? fetch
    this.sleepFn = options?.sleep ?? defaultSleep
    this.apiBaseUrlOverride = options?.apiBaseUrl
    this.requestTimeoutMsOverride = options?.requestTimeoutMs
  }

  async request<T>(opts: GoogleCalendarRequestOptions): Promise<T> {
    const cfg = readGoogleCalendarConfig()
    const baseUrl = (this.apiBaseUrlOverride ?? cfg.apiBaseUrl).replace(/\/+$/, '')
    const configuredTimeout = this.requestTimeoutMsOverride ?? cfg.requestTimeoutMs
    const callStart = Date.now()
    const totalBudget = Math.max(1, opts.deadline - callStart)
    const effT = Math.min(configuredTimeout, Math.max(1, Math.floor(totalBudget / MAX_ATTEMPTS)))

    const url = new URL(`${baseUrl}${opts.path.startsWith('/') ? opts.path : `/${opts.path}`}`)
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v))
      }
    }

    const method = opts.method ?? 'GET'
    const retryOnInterruption = method === 'GET' || method === 'DELETE'
    let lastError: Error | null = null

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (opts.signal.aborted) {
        throw new CalendarProviderUnavailableError('Google Calendar request aborted')
      }
      const timeLeft = opts.deadline - Date.now()
      if (timeLeft <= 0) {
        throw lastError ?? new CalendarProviderUnavailableError('Google Calendar call deadline exceeded')
      }

      const attemptTimeout = Math.min(effT, timeLeft)
      const signal = combineSignals(attemptTimeout, opts.signal)
      const headers: Record<string, string> = {
        ...(opts.accessToken ? { Authorization: `Bearer ${opts.accessToken}` } : {}),
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers ?? {}),
      }

      let res: Response
      let text: string
      try {
        res = await this.transport(url.toString(), {
          method,
          headers,
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal,
        })
        text = res.status === 204 ? '' : await readResponseText(res, signal).catch((error: unknown) => {
          if (res.ok || opts.signal.aborted) throw error
          return ''
        })
      } catch (err) {
        const mapped = new CalendarProviderUnavailableError(
          err instanceof Error ? err.message : 'Google Calendar transport error',
        )
        lastError = mapped
        if (opts.signal.aborted || !retryOnInterruption) throw mapped
        const sleepMs = BACKOFF_MS[attempt - 1] ?? 2000
        if (attempt < MAX_ATTEMPTS && opts.deadline - Date.now() >= effT + sleepMs) {
          await this.sleepFn(sleepMs, opts.signal)
          continue
        }
        throw mapped
      }

      if (res.ok) {
        if (!text) return undefined as T
        return JSON.parse(text) as T
      }

      const mapped = mapGoogleHttpError(res.status, text, res.headers, opts.path)
      lastError = mapped

      // Rate limit: retry inline ONLY if Retry-After <= 5s and budget covers effT + sleep
      if (mapped instanceof CalendarRateLimitError) {
        const retryAfterMs =
          mapped.retryAfter !== undefined ? mapped.retryAfter * 1000 : BACKOFF_MS[attempt - 1] ?? 1000
        if (
          retryAfterMs <= MAX_INLINE_RETRY_AFTER_MS &&
          attempt < MAX_ATTEMPTS &&
          opts.deadline - Date.now() >= effT + retryAfterMs
        ) {
          await this.sleepFn(retryAfterMs, opts.signal)
          continue
        }
        throw mapped
      }

      // 5xx: retry within budget
      if (mapped instanceof CalendarProviderUnavailableError && retryOnInterruption) {
        const sleepMs = BACKOFF_MS[attempt - 1] ?? 2000
        if (attempt < MAX_ATTEMPTS && opts.deadline - Date.now() >= effT + sleepMs) {
          await this.sleepFn(sleepMs, opts.signal)
          continue
        }
        throw mapped
      }

      // 401, 403, 404, 410, 412, 400 -> throw immediately
      throw mapped
    }

    throw lastError ?? new CalendarProviderUnavailableError('Google Calendar request failed')
  }
}
