/**
 * Shared Microsoft Graph transport for the mail and contacts clients: raw
 * `fetch` with a timeout, the always-on `Prefer: IdType="ImmutableId"` header,
 * error classification (`GraphApiError`), the same-origin link guard and a
 * per-call retry profile.
 *
 * Retry profiles:
 *   - `GRAPH_MAIL_RETRY_PROFILE` / `GRAPH_WORKER_RETRY_PROFILE`: idempotent
 *     verbs retry 429/5xx/timeouts with exponential backoff, honouring
 *     `Retry-After` up to `GRAPH_RETRY_AFTER_CAP_MS`
 *     (https://learn.microsoft.com/graph/throttling).
 *   - `GRAPH_REQUEST_RETRY_PROFILE`: the HTTP request path. Short timeout, no
 *     retry, never sleeps; the caller surfaces `retryAfterMs` instead.
 */

import { fetchWithTimeout, FetchTimeoutError } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { resolveGraphBaseUrl } from './credentials'

export interface GraphAuth {
  accessToken: string
}

export type GraphRetryProfile = {
  /** Retries after the first attempt, for idempotent verbs only. */
  maxRetries: number
  /** Fixed per-request timeout; `undefined` reads `OM_CHANNEL_MS365_REQUEST_TIMEOUT_MS`. */
  timeoutMs?: number
}

export const GRAPH_MAX_RETRIES = 3
const GRAPH_BACKOFF_BASE_MS = 500
const GRAPH_BACKOFF_CAP_MS = 8_000
/**
 * An honoured `Retry-After` may legitimately exceed the computed-backoff cap
 * (Graph throttling windows run to minutes); it gets its own, wider ceiling so
 * a long window is waited out rather than hit early with more 429s.
 */
export const GRAPH_RETRY_AFTER_CAP_MS = 120_000
export const GRAPH_REQUEST_PATH_TIMEOUT_MS = 10_000

export const GRAPH_MAIL_RETRY_PROFILE: GraphRetryProfile = Object.freeze({ maxRetries: GRAPH_MAX_RETRIES })
export const GRAPH_WORKER_RETRY_PROFILE: GraphRetryProfile = Object.freeze({ maxRetries: GRAPH_MAX_RETRIES })
export const GRAPH_REQUEST_RETRY_PROFILE: GraphRetryProfile = Object.freeze({
  maxRetries: 0,
  timeoutMs: GRAPH_REQUEST_PATH_TIMEOUT_MS,
})

/** Default ceiling for one `$value` download; Exchange allows messages up to 150 MB. */
const GRAPH_DEFAULT_MAX_MIME_BYTES = 50 * 1024 * 1024
/** Error code the adapter keys on to skip (not retry, not fail the poll) an oversized message. */
export const GRAPH_MESSAGE_TOO_LARGE_CODE = 'om.messageTooLarge'

/** `OM_CHANNEL_MS365_MAX_MIME_BYTES` — cap for one raw message download. */
export function resolveGraphMaxMimeBytes(): number {
  const raw = Number(process.env.OM_CHANNEL_MS365_MAX_MIME_BYTES)
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  return GRAPH_DEFAULT_MAX_MIME_BYTES
}
const GRAPH_DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const IMMUTABLE_ID_PREFER = 'IdType="ImmutableId"'

/** Error code carried by a transport-level failure (no HTTP response at all). */
export const GRAPH_NETWORK_ERROR_CODE = 'om.networkError'

/** Socket / DNS error codes Node and undici report for a request that never got a response. */
const TRANSPORT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
])

function readErrorCode(value: unknown): string | undefined {
  const code = (value as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * The socket/DNS code of a request whose connection failed. Undici rejects with
 * `TypeError('fetch failed')` before any HTTP response and with
 * `TypeError('terminated')` when the socket is lost while the body is read; the
 * real cause (e.g. `ECONNRESET`) sits on `.cause`. Any other `TypeError` (bad
 * header, bad URL) is a programming error and stays unclassified.
 */
function transportFailureCode(err: unknown): string | undefined {
  const code = readErrorCode(err) ?? readErrorCode((err as { cause?: unknown } | null)?.cause)
  if (code && TRANSPORT_ERROR_CODES.has(code)) return code
  if (err instanceof TypeError && (err.message === 'fetch failed' || err.message === 'terminated')) {
    return code ?? err.message
  }
  return undefined
}

/**
 * Map a timeout or a dropped connection / DNS failure to a transient
 * `GraphApiError` (status 599), so the hub retries instead of failing the
 * delivery permanently. Returns `null` for anything else.
 */
function toTransportError(err: unknown, method: string, pathname: string): GraphApiError | null {
  const errName = (err as { name?: unknown } | null)?.name
  if (err instanceof FetchTimeoutError || errName === 'TimeoutError' || errName === 'AbortError') {
    return new GraphApiError(`Microsoft Graph ${method} ${redactGraphPath(pathname)} timed out`, 599, 'request timed out')
  }
  const transportCode = transportFailureCode(err)
  if (!transportCode) return null
  return new GraphApiError(`Microsoft Graph ${method} ${redactGraphPath(pathname)} network error`, 599, transportCode, {
    code: GRAPH_NETWORK_ERROR_CODE,
  })
}

function resolveGraphRequestTimeoutMs(): number {
  const fromEnv = Number.parseInt(process.env.OM_CHANNEL_MS365_REQUEST_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : GRAPH_DEFAULT_REQUEST_TIMEOUT_MS
}

/** Escape a string literal for an OData `$filter` (single quotes are doubled). */
export function escapeODataString(value: string): string {
  return value.replace(/'/g, "''")
}

export class GraphApiError extends Error {
  readonly status: number
  /** Graph `error.code` (e.g. `ErrorAccessDenied`, `syncStateNotFound`), when present. */
  readonly code: string | undefined
  readonly detail: string
  /** Parsed `Retry-After` in ms, when the server sent one. */
  readonly retryAfterMs: number | undefined
  /**
   * Read by the hub's `classifyOutboundError` (explicit hint wins over
   * heuristics): 429/5xx/timeouts retry with backoff, everything else is
   * permanent.
   */
  readonly transient: boolean

  constructor(message: string, status: number, detail: string, options: { code?: string; retryAfterMs?: number } = {}) {
    super(message)
    this.name = 'GraphApiError'
    this.status = status
    this.code = options.code
    this.detail = detail
    this.retryAfterMs = options.retryAfterMs
    this.transient = status === 429 || status === 599 || (status >= 500 && status < 600)
  }
}

export type GraphRequestOptions = {
  method: 'GET' | 'POST' | 'DELETE'
  body?: string
  contentType?: string
  /** Extra `Prefer` directives merged with the always-on immutable-id one. */
  prefer?: string[]
  /** Additional plain request headers (e.g. `ConsistencyLevel`). */
  extraHeaders?: Record<string, string>
  /** `'json'` (default) parses the body; `'buffer'` returns raw bytes. */
  responseType?: 'json' | 'buffer' | 'none'
  /** Defaults to `GRAPH_MAIL_RETRY_PROFILE`. */
  retry?: GraphRetryProfile
}

/**
 * Only idempotent verbs are retried. A `POST` (create draft, send, move) whose
 * response was lost may already have taken effect; re-issuing it would create
 * an orphan draft, hit a consumed draft (404 → misreported as a permanent
 * failure), or move twice. Callers verify state instead.
 */
function isRetryable(method: GraphRequestOptions['method']): boolean {
  return method === 'GET' || method === 'DELETE'
}

/**
 * Graph hands back absolute `@odata.nextLink` / `@odata.deltaLink` URLs. Only
 * follow them when they stay on the configured Graph origin — a persisted
 * cursor is operator-visible JSONB and must never turn the worker into an
 * open proxy.
 */
export function assertGraphLink(link: string, graphBaseUrl: string = resolveGraphBaseUrl()): URL {
  let parsed: URL
  try {
    parsed = new URL(link)
  } catch {
    throw new GraphApiError('Graph link is not a valid URL', 400, 'invalid link')
  }
  const expectedOrigin = new URL(graphBaseUrl).origin
  if (parsed.origin !== expectedOrigin) {
    throw new GraphApiError(`Graph link points outside ${expectedOrigin}`, 400, 'unexpected link origin')
  }
  return parsed
}

/**
 * Issue one Graph call, retrying transient failures (429, 5xx, timeouts) as the
 * retry profile allows.
 */
export async function graphRequest(auth: GraphAuth, url: URL, options: GraphRequestOptions): Promise<unknown> {
  const profile = options.retry ?? GRAPH_MAIL_RETRY_PROFILE
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.accessToken}`,
    Prefer: [IMMUTABLE_ID_PREFER, ...(options.prefer ?? [])].join(', '),
    ...(options.extraHeaders ?? {}),
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = options.contentType ?? 'application/json'
  }
  const maxRetries = isRetryable(options.method) ? Math.max(0, profile.maxRetries) : 0
  const timeoutMs = profile.timeoutMs ?? resolveGraphRequestTimeoutMs()
  let attempt = 0
  let lastError: GraphApiError | null = null
  while (attempt <= maxRetries) {
    let res: Response
    let errorBody: string
    try {
      res = await fetchWithTimeout(url.toString(), {
        method: options.method,
        headers,
        body: options.body,
        timeoutMs,
      })
      if (res.ok) return await readSuccessBody(res, options, url)
      errorBody = await readErrorBody(res, options, url)
    } catch (err) {
      const transient = err instanceof GraphApiError
        ? (err.transient ? err : null)
        : toTransportError(err, options.method, url.pathname)
      if (!transient) throw err
      if (attempt === maxRetries) throw transient
      lastError = transient
      await sleep(computeBackoff(attempt))
      attempt += 1
      continue
    }

    const parsed = parseGraphError(errorBody)
    const detail = parsed.message ?? `${res.status} ${res.statusText}`
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'))
    const apiError = new GraphApiError(
      `Microsoft Graph ${options.method} ${redactGraphPath(url.pathname)} failed: ${detail}`,
      res.status,
      detail,
      { code: parsed.code, retryAfterMs },
    )
    if (!apiError.transient || attempt === maxRetries) {
      throw apiError
    }
    lastError = apiError
    await sleep(retryAfterMs ?? computeBackoff(attempt))
    attempt += 1
  }
  throw lastError ?? new GraphApiError(`Microsoft Graph ${options.method} ${redactGraphPath(url.pathname)} exhausted retries`, 599, 'retries exhausted')
}

export async function graphRequestJson<T>(auth: GraphAuth, url: URL, options: GraphRequestOptions): Promise<T> {
  const result = await graphRequest(auth, url, { ...options, responseType: options.responseType ?? 'json' })
  return result as T
}

async function readSuccessBody(res: Response, options: GraphRequestOptions, url: URL): Promise<unknown> {
  if (options.responseType === 'buffer') {
    const cap = resolveGraphMaxMimeBytes()
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > cap) {
      throw new GraphApiError(
        `Microsoft Graph ${options.method} ${redactGraphPath(url.pathname)} response too large`,
        413,
        `declared ${declared} bytes, cap ${cap}`,
        { code: GRAPH_MESSAGE_TOO_LARGE_CODE },
      )
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.byteLength > cap) {
      throw new GraphApiError(
        `Microsoft Graph ${options.method} ${redactGraphPath(url.pathname)} response too large`,
        413,
        `received ${bytes.byteLength} bytes, cap ${cap}`,
        { code: GRAPH_MESSAGE_TOO_LARGE_CODE },
      )
    }
    return bytes
  }
  if (options.responseType === 'none') {
    await res.body?.cancel().catch(() => undefined)
    return undefined
  }
  const text = await res.text()
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new GraphApiError(
      `Microsoft Graph ${options.method} ${redactGraphPath(url.pathname)} returned malformed JSON`,
      502,
      'malformed JSON response',
    )
  }
}

/**
 * The status line already decides how a failed request is classified, so losing
 * the connection while reading its error body must not replace a 401 or 403
 * with a transient network error.
 */
async function readErrorBody(res: Response, options: GraphRequestOptions, url: URL): Promise<string> {
  try {
    return await res.text()
  } catch (err) {
    if (toTransportError(err, options.method, url.pathname)) return ''
    throw err
  }
}

function parseGraphError(text: string): { code?: string; message?: string } {
  if (!text) return {}
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } | string }
    if (parsed && typeof parsed.error === 'object' && parsed.error) {
      return {
        code: typeof parsed.error.code === 'string' ? parsed.error.code : undefined,
        message: typeof parsed.error.message === 'string' ? parsed.error.message : undefined,
      }
    }
    if (typeof parsed?.error === 'string') return { message: parsed.error }
  } catch {
    return { message: text.length > 200 ? text.slice(0, 200) : text }
  }
  return { message: text.length > 200 ? text.slice(0, 200) : text }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const asNumber = Number(value)
  if (Number.isFinite(asNumber) && asNumber >= 0) {
    return Math.min(asNumber * 1000, GRAPH_RETRY_AFTER_CAP_MS)
  }
  const asDate = Date.parse(value)
  if (Number.isFinite(asDate)) {
    const delta = asDate - Date.now()
    if (delta > 0) return Math.min(delta, GRAPH_RETRY_AFTER_CAP_MS)
  }
  return undefined
}

function computeBackoff(attempt: number): number {
  const raw = GRAPH_BACKOFF_BASE_MS * Math.pow(2, attempt)
  const jitter = Math.floor(Math.random() * 100)
  return Math.min(raw + jitter, GRAPH_BACKOFF_CAP_MS)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function redactGraphPath(pathname: string): string {
  return pathname.replace(/\/(contacts|messages|attachments)\/[^/]+/g, '/$1/{id}')
}
