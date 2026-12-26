/**
 * Thin Microsoft Graph mail wrapper. Same trade-off as `oauth.ts`: raw `fetch`
 * so the adapter carries no Graph SDK, and a `setGraphMailClient(...)` hook so
 * tests never touch the network.
 *
 * Only the endpoints the adapter calls are exposed:
 *   - startInboxDelta / continueDelta   → /me/mailFolders/inbox/messages/delta
 *   - listInboxMessages / continueList  → /me/mailFolders/inbox/messages (historical import)
 *   - getMessageMime                    → /me/messages/{id}/$value (raw RFC2822)
 *   - findMessageIdByInternetMessageId  → /me/messages?$filter=internetMessageId eq …
 *   - createDraftFromMime               → POST /me/messages (text/plain, base64 MIME)
 *   - sendDraft                         → POST /me/messages/{id}/send
 *   - deleteMessage                     → DELETE /me/messages/{id} (orphan draft cleanup)
 *   - moveMessage                       → POST /me/messages/{id}/move (soft delete)
 *
 * Every call sends `Prefer: IdType="ImmutableId"` so message ids survive folder
 * moves (spec D5). Delta/list calls add `odata.maxpagesize` for the page size.
 */

import { fetchWithTimeout, FetchTimeoutError } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { resolveGraphBaseUrl } from './oauth'

export interface GraphAuth {
  accessToken: string
}

/** Projection we ask for on delta + list responses (`$select`). */
export const GRAPH_MESSAGE_SELECT = 'id,internetMessageId,receivedDateTime,isDraft,conversationId'

export interface GraphMessageStub {
  id: string
  internetMessageId?: string
  /** ISO 8601 — server clock, used for the ingest watermark. */
  receivedDateTime?: string
  isDraft?: boolean
  conversationId?: string
  /** Present on delta tombstones (`{"reason":"deleted"}`). */
  '@removed'?: { reason?: string }
}

export interface GraphDeltaPage {
  value: GraphMessageStub[]
  nextLink?: string
  deltaLink?: string
}

export interface GraphListPage {
  value: GraphMessageStub[]
  nextLink?: string
  /** `@odata.count` when `includeCount` was requested and Graph honoured it. */
  count?: number
}

export interface GraphStartDeltaInput {
  /** Initial-request `$filter=receivedDateTime ge {value}`; omit for the full folder. */
  receivedSince?: Date
  pageSize?: number
}

export interface GraphListInboxInput {
  /** Raw OData `$filter` expression (built by the adapter). */
  filter: string
  top: number
  orderBy?: string
  includeCount?: boolean
}

export interface GraphDraftResult {
  id: string
  internetMessageId?: string
  conversationId?: string
}

/** Minimal message state used to verify whether a draft was actually sent. */
export interface GraphMessageState {
  id: string
  isDraft?: boolean
  sentDateTime?: string
}

export interface GraphMailClient {
  startInboxDelta(auth: GraphAuth, input: GraphStartDeltaInput): Promise<GraphDeltaPage>
  continueDelta(auth: GraphAuth, link: string, pageSize?: number): Promise<GraphDeltaPage>
  listInboxMessages(auth: GraphAuth, input: GraphListInboxInput): Promise<GraphListPage>
  continueList(auth: GraphAuth, nextLink: string): Promise<GraphListPage>
  getMessageMime(auth: GraphAuth, messageId: string): Promise<Buffer>
  findMessageIdByInternetMessageId(auth: GraphAuth, internetMessageId: string): Promise<string | null>
  createDraftFromMime(auth: GraphAuth, mime: Buffer): Promise<GraphDraftResult>
  sendDraft(auth: GraphAuth, messageId: string): Promise<void>
  /**
   * Read a message's draft/sent state; `null` when it no longer exists. With
   * immutable ids the draft keeps its id after `/send`, so this tells whether
   * a send whose response was lost actually went out.
   */
  getMessageState(auth: GraphAuth, messageId: string): Promise<GraphMessageState | null>
  deleteMessage(auth: GraphAuth, messageId: string): Promise<void>
  moveMessage(auth: GraphAuth, messageId: string, destinationId: string): Promise<void>
}

const GRAPH_MAX_RETRIES = 3
const GRAPH_BACKOFF_BASE_MS = 500
const GRAPH_BACKOFF_CAP_MS = 8_000
/**
 * An honoured `Retry-After` may legitimately exceed the computed-backoff cap
 * (Graph throttling windows run to minutes); it gets its own, wider ceiling so
 * a long window is waited out rather than hit early with more 429s.
 */
const GRAPH_RETRY_AFTER_CAP_MS = 120_000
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
/** Default ceiling for the raw bytes one sync call holds before it returns early. */
const GRAPH_DEFAULT_MAX_PAGE_BYTES = 100 * 1024 * 1024

/** `OM_CHANNEL_MS365_MAX_PAGE_BYTES` — raw MIME bytes one delta/list page may hold in memory. */
export function resolveGraphMaxPageBytes(): number {
  const raw = Number(process.env.OM_CHANNEL_MS365_MAX_PAGE_BYTES)
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  return GRAPH_DEFAULT_MAX_PAGE_BYTES
}
const GRAPH_DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const GRAPH_DEFAULT_PAGE_SIZE = 50
const GRAPH_MAX_PAGE_SIZE = 200
const IMMUTABLE_ID_PREFER = 'IdType="ImmutableId"'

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

/** Graph error codes that mean the delta token is dead and the folder must be re-synced. */
const RESYNC_ERROR_CODES = new Set(['syncstatenotfound', 'resyncrequired', 'syncstateinvalid'])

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
    return new GraphApiError(`Microsoft Graph ${method} ${pathname} timed out`, 599, 'request timed out')
  }
  const transportCode = transportFailureCode(err)
  if (!transportCode) return null
  return new GraphApiError(`Microsoft Graph ${method} ${pathname} network error`, 599, transportCode, {
    code: GRAPH_NETWORK_ERROR_CODE,
  })
}

function resolveGraphRequestTimeoutMs(): number {
  const fromEnv = Number.parseInt(process.env.OM_CHANNEL_MS365_REQUEST_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : GRAPH_DEFAULT_REQUEST_TIMEOUT_MS
}

/** Operator override for the delta/list page size, clamped to Graph's 1..200. */
export function resolveGraphPageSize(preferred?: number): number {
  const fromEnv = Number.parseInt(process.env.OM_CHANNEL_MS365_DELTA_PAGE_SIZE ?? '', 10)
  const candidate = preferred ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : GRAPH_DEFAULT_PAGE_SIZE)
  return Math.min(Math.max(1, Math.floor(candidate)), GRAPH_MAX_PAGE_SIZE)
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
  readonly retryAt?: Date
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
    if (options.retryAfterMs != null && options.retryAfterMs >= 0) {
      const retryAt = new Date(Date.now() + options.retryAfterMs)
      if (Number.isFinite(retryAt.getTime())) this.retryAt = retryAt
    }
    this.transient = status === 429 || status === 599 || (status >= 500 && status < 600)
  }
}

/** True when Graph says the delta token expired / became invalid (re-bootstrap needed). */
export function isResyncRequiredError(error: unknown): boolean {
  if (!(error instanceof GraphApiError)) return false
  if (error.status === 410) return true
  return typeof error.code === 'string' && RESYNC_ERROR_CODES.has(error.code.toLowerCase())
}

type RequestOptions = {
  method: 'GET' | 'POST' | 'DELETE'
  body?: string
  contentType?: string
  /** Extra `Prefer` directives merged with the always-on immutable-id one. */
  prefer?: string[]
  /** Additional plain request headers (e.g. `ConsistencyLevel`). */
  extraHeaders?: Record<string, string>
  /** `'json'` (default) parses the body; `'buffer'` returns raw bytes. */
  responseType?: 'json' | 'buffer' | 'none'
}

/**
 * Only idempotent verbs are retried. A `POST` (create draft, send, move) whose
 * response was lost may already have taken effect; re-issuing it would create
 * an orphan draft, hit a consumed draft (404 → misreported as a permanent
 * failure), or move twice. Callers verify state instead (see
 * `getMessageState`).
 */
function isRetryable(method: RequestOptions['method']): boolean {
  return method === 'GET' || method === 'DELETE'
}

class FetchGraphMailClient implements GraphMailClient {
  private baseUrl(): string {
    return resolveGraphBaseUrl()
  }

  /**
   * Graph hands back absolute `@odata.nextLink` / `@odata.deltaLink` URLs. Only
   * follow them when they stay on the configured Graph origin — a persisted
   * cursor is operator-visible JSONB and must never turn the worker into an
   * open proxy.
   */
  private assertGraphLink(link: string): URL {
    let parsed: URL
    try {
      parsed = new URL(link)
    } catch {
      throw new GraphApiError('Graph link is not a valid URL', 400, 'invalid link')
    }
    const expectedOrigin = new URL(this.baseUrl()).origin
    if (parsed.origin !== expectedOrigin) {
      throw new GraphApiError(`Graph link points outside ${expectedOrigin}`, 400, 'unexpected link origin')
    }
    return parsed
  }

  async startInboxDelta(auth: GraphAuth, input: GraphStartDeltaInput): Promise<GraphDeltaPage> {
    const url = new URL(`${this.baseUrl()}/me/mailFolders/inbox/messages/delta`)
    url.searchParams.set('$select', GRAPH_MESSAGE_SELECT)
    if (input.receivedSince) {
      url.searchParams.set('$filter', `receivedDateTime ge ${input.receivedSince.toISOString()}`)
    }
    const page = await this.requestJson<GraphRawDeltaPage>(auth, url, {
      method: 'GET',
      prefer: [`odata.maxpagesize=${resolveGraphPageSize(input.pageSize)}`],
    })
    return toDeltaPage(page)
  }

  async continueDelta(auth: GraphAuth, link: string, pageSize?: number): Promise<GraphDeltaPage> {
    const url = this.assertGraphLink(link)
    const page = await this.requestJson<GraphRawDeltaPage>(auth, url, {
      method: 'GET',
      prefer: [`odata.maxpagesize=${resolveGraphPageSize(pageSize)}`],
    })
    return toDeltaPage(page)
  }

  async listInboxMessages(auth: GraphAuth, input: GraphListInboxInput): Promise<GraphListPage> {
    const url = new URL(`${this.baseUrl()}/me/mailFolders/inbox/messages`)
    url.searchParams.set('$select', GRAPH_MESSAGE_SELECT)
    url.searchParams.set('$filter', input.filter)
    url.searchParams.set('$top', String(resolveGraphPageSize(input.top)))
    if (input.orderBy) url.searchParams.set('$orderby', input.orderBy)
    if (input.includeCount) url.searchParams.set('$count', 'true')
    const page = await this.requestJson<GraphRawListPage>(auth, url, {
      method: 'GET',
      // `$count=true` on a filtered/ordered mail query is an advanced query and
      // requires the standalone `ConsistencyLevel: eventual` header.
      extraHeaders: input.includeCount ? { ConsistencyLevel: 'eventual' } : undefined,
    })
    return toListPage(page)
  }

  async continueList(auth: GraphAuth, nextLink: string): Promise<GraphListPage> {
    const url = this.assertGraphLink(nextLink)
    const page = await this.requestJson<GraphRawListPage>(auth, url, { method: 'GET' })
    return toListPage(page)
  }

  async getMessageMime(auth: GraphAuth, messageId: string): Promise<Buffer> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}/$value`)
    return this.requestBuffer(auth, url)
  }

  async findMessageIdByInternetMessageId(auth: GraphAuth, internetMessageId: string): Promise<string | null> {
    const url = new URL(`${this.baseUrl()}/me/messages`)
    url.searchParams.set('$filter', `internetMessageId eq '${escapeODataString(internetMessageId)}'`)
    url.searchParams.set('$select', 'id')
    url.searchParams.set('$top', '1')
    const page = await this.requestJson<GraphRawListPage>(auth, url, { method: 'GET' })
    const first = page.value?.[0]
    return typeof first?.id === 'string' && first.id.length > 0 ? first.id : null
  }

  async createDraftFromMime(auth: GraphAuth, mime: Buffer): Promise<GraphDraftResult> {
    const url = new URL(`${this.baseUrl()}/me/messages`)
    const draft = await this.requestJson<GraphDraftResult>(auth, url, {
      method: 'POST',
      contentType: 'text/plain',
      body: mime.toString('base64'),
    })
    if (!draft || typeof draft.id !== 'string' || draft.id.length === 0) {
      throw new GraphApiError('Graph did not return a draft id', 502, 'missing draft id')
    }
    return draft
  }

  async sendDraft(auth: GraphAuth, messageId: string): Promise<void> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}/send`)
    await this.requestJson<undefined>(auth, url, { method: 'POST', responseType: 'none' })
  }

  async getMessageState(auth: GraphAuth, messageId: string): Promise<GraphMessageState | null> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}`)
    url.searchParams.set('$select', 'id,isDraft,sentDateTime')
    try {
      const state = await this.requestJson<GraphMessageState>(auth, url, { method: 'GET' })
      return state && typeof state.id === 'string' ? state : null
    } catch (error) {
      if (error instanceof GraphApiError && error.status === 404) return null
      throw error
    }
  }

  async deleteMessage(auth: GraphAuth, messageId: string): Promise<void> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}`)
    await this.requestJson<undefined>(auth, url, { method: 'DELETE', responseType: 'none' })
  }

  async moveMessage(auth: GraphAuth, messageId: string, destinationId: string): Promise<void> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}/move`)
    await this.requestJson<undefined>(auth, url, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ destinationId }),
      responseType: 'none',
    })
  }

  private async requestJson<T>(auth: GraphAuth, url: URL, options: RequestOptions): Promise<T> {
    const result = await this.request(auth, url, { ...options, responseType: options.responseType ?? 'json' })
    return result as T
  }

  private async requestBuffer(auth: GraphAuth, url: URL): Promise<Buffer> {
    const result = await this.request(auth, url, { method: 'GET', responseType: 'buffer' })
    return result as Buffer
  }

  /**
   * Retry transient failures (429, 5xx, timeouts) with exponential backoff +
   * jitter, honouring `Retry-After` — the mitigation Graph documents for
   * throttling (https://learn.microsoft.com/graph/throttling).
   */
  private async request(auth: GraphAuth, url: URL, options: RequestOptions): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      Prefer: [IMMUTABLE_ID_PREFER, ...(options.prefer ?? [])].join(', '),
      ...(options.extraHeaders ?? {}),
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = options.contentType ?? 'application/json'
    }
    const maxRetries = isRetryable(options.method) ? GRAPH_MAX_RETRIES : 0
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
          timeoutMs: resolveGraphRequestTimeoutMs(),
        })
        if (res.ok) return await readSuccessBody(res, options, url)
        errorBody = await readErrorBody(res, options, url)
      } catch (err) {
        // The connection failed before the response or while reading its body,
        // or a 2xx body was unusable. Non-idempotent POSTs are still not retried
        // here (`maxRetries` is 0 for them).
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
        `Microsoft Graph ${options.method} ${url.pathname} failed: ${detail}`,
        res.status,
        detail,
        { code: parsed.code, retryAfterMs },
      )
      if (!apiError.transient || attempt === maxRetries) {
        throw apiError
      }
      lastError = apiError
      await sleep(Math.min(retryAfterMs ?? computeBackoff(attempt), GRAPH_RETRY_AFTER_CAP_MS))
      attempt += 1
    }
    throw lastError ?? new GraphApiError(`Microsoft Graph ${options.method} ${url.pathname} exhausted retries`, 599, 'retries exhausted')
  }
}

async function readSuccessBody(res: Response, options: RequestOptions, url: URL): Promise<unknown> {
  if (options.responseType === 'buffer') {
    const cap = resolveGraphMaxMimeBytes()
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > cap) {
      throw new GraphApiError(
        `Microsoft Graph ${options.method} ${url.pathname} response too large`,
        413,
        `declared ${declared} bytes, cap ${cap}`,
        { code: GRAPH_MESSAGE_TOO_LARGE_CODE },
      )
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.byteLength > cap) {
      throw new GraphApiError(
        `Microsoft Graph ${options.method} ${url.pathname} response too large`,
        413,
        `received ${bytes.byteLength} bytes, cap ${cap}`,
        { code: GRAPH_MESSAGE_TOO_LARGE_CODE },
      )
    }
    return bytes
  }
  if (options.responseType === 'none') {
    // The 2xx is the outcome (for `/send`: the mail went out), so the unused
    // body is dropped unread: losing or stalling on it must not change that.
    await res.body?.cancel().catch(() => undefined)
    return undefined
  }
  const text = await res.text()
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new GraphApiError(
      `Microsoft Graph ${options.method} ${url.pathname} returned malformed JSON`,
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
async function readErrorBody(res: Response, options: RequestOptions, url: URL): Promise<string> {
  try {
    return await res.text()
  } catch (err) {
    if (toTransportError(err, options.method, url.pathname)) return ''
    throw err
  }
}

type GraphRawDeltaPage = {
  value?: GraphMessageStub[]
  '@odata.nextLink'?: string
  '@odata.deltaLink'?: string
}

type GraphRawListPage = {
  value?: GraphMessageStub[]
  '@odata.nextLink'?: string
  '@odata.count'?: number
}

function toDeltaPage(raw: GraphRawDeltaPage | undefined): GraphDeltaPage {
  return {
    value: Array.isArray(raw?.value) ? raw.value : [],
    nextLink: typeof raw?.['@odata.nextLink'] === 'string' ? raw['@odata.nextLink'] : undefined,
    deltaLink: typeof raw?.['@odata.deltaLink'] === 'string' ? raw['@odata.deltaLink'] : undefined,
  }
}

function toListPage(raw: GraphRawListPage | undefined): GraphListPage {
  return {
    value: Array.isArray(raw?.value) ? raw.value : [],
    nextLink: typeof raw?.['@odata.nextLink'] === 'string' ? raw['@odata.nextLink'] : undefined,
    count: typeof raw?.['@odata.count'] === 'number' ? raw['@odata.count'] : undefined,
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
    /* fall through */
  }
  return { message: text.length > 200 ? text.slice(0, 200) : text }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const asNumber = Number(value)
  if (Number.isFinite(asNumber) && asNumber >= 0) {
    return asNumber * 1000
  }
  const asDate = Date.parse(value)
  if (Number.isFinite(asDate)) {
    const delta = asDate - Date.now()
    if (delta > 0) return delta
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

let cachedClient: GraphMailClient | null = null

export function getGraphMailClient(): GraphMailClient {
  if (!cachedClient) cachedClient = new FetchGraphMailClient()
  return cachedClient
}

/** Test-only hook to swap the default Graph client with a stub. */
export function setGraphMailClient(client: GraphMailClient | null): void {
  cachedClient = client
}
