/**
 * Thin Gmail REST API wrapper. Same trade-off as `oauth.ts`: we use `fetch`
 * directly so the adapter doesn't import the `googleapis` SDK at runtime in
 * environments that don't need it (tests, build-only checks). Production code
 * paths still allow swapping to the SDK via `setGmailApiClient(...)` if a
 * downstream package wants the SDK's extra ergonomics.
 *
 * Only the endpoints the adapter actually calls are exposed:
 *   - listHistory      → gmail.users.history.list
 *   - listMessages     → gmail.users.messages.list (fallback when historyId expired)
 *   - getMessageRaw    → gmail.users.messages.get?format=raw
 *   - getMessageHeaders → gmail.users.messages.get?format=metadata
 *   - sendRawMessage   → gmail.users.messages.send (media upload above the simple-send size)
 *   - getProfile       → gmail.users.getProfile (health + initial historyId)
 *   - deleteMessage    → gmail.users.messages.trash (move to trash; matches `deleteMessage: true` capability)
 */

import { randomUUID } from 'node:crypto'
import { isRateLimit403 } from '@open-mercato/google-auth'
import { fetchWithTimeout, FetchTimeoutError } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import {
  GMAIL_MAX_ERROR_RESPONSE_BYTES,
  GMAIL_MAX_LIST_RESPONSE_BYTES,
  GMAIL_MAX_RAW_CHARS,
  GMAIL_MAX_RAW_RESPONSE_BYTES,
} from './inbound-limits'

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1'
const GMAIL_UPLOAD_BASE = 'https://gmail.googleapis.com/upload/gmail/v1'

/**
 * Above this size of the base64url `raw` field a send goes through the media
 * upload endpoint (messages up to 35 MB); the simple JSON endpoint rejects
 * large request bodies.
 */
export const GMAIL_SIMPLE_SEND_MAX_RAW_CHARS = 4 * 1024 * 1024

/**
 * Slowest upload throughput a media-upload send is given time for, on top of
 * the per-request timeout, so a 35 MB message is not cut off after 30 s.
 */
const GMAIL_UPLOAD_MIN_BYTES_PER_SECOND = 512 * 1024

type GmailRequestInit = GmailRequestOptions & {
  rawBody?: { body: Uint8Array; contentType: string }
  maxResponseBytes?: number
}

function buildMultipartSendBody(input: GmailSendRawInput): { body: Uint8Array; contentType: string } {
  const boundary = `om_gmail_${randomUUID()}`
  const metadata = JSON.stringify(input.threadId ? { threadId: input.threadId } : {})
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`,
    'utf-8',
  )
  const tail = Buffer.from(`\r\n--${boundary}--`, 'utf-8')
  return {
    body: Buffer.concat([head, input.rawMessage ?? decodeBase64Url(input.rawBase64Url), tail]),
    contentType: `multipart/related; boundary=${boundary}`,
  }
}

function asMessageTooLarge(error: unknown): unknown {
  if (!(error instanceof GmailApiError)) return error
  const tooLarge = error.status === 413 || (error.status === 400 && /too large|size exceeds|payload size/i.test(error.message))
  if (!tooLarge) return error
  return new GmailApiError('[internal] Gmail rejected the message as too large (message_too_large)', error.status, 'message_too_large')
}

export interface GmailApiAuth {
  accessToken: string
}

export interface GmailHistoryListInput {
  startHistoryId: string
  /** Optional page token for paging through history results. */
  pageToken?: string
  /**
   * Optional label filter; defaults to INBOX-only changes. `null` omits the
   * parameter so the history covers every label (selected inbound labels are
   * filtered by the caller).
   */
  labelId?: string | null
  /** History record types; defaults to `['messageAdded']`. */
  historyTypes?: Array<'messageAdded' | 'labelAdded'>
}

export interface GmailLabel {
  id: string
  name: string
  type?: 'system' | 'user' | string
}

export interface GmailLabelsListResponse {
  labels?: GmailLabel[]
}

export interface GmailHistoryRecord {
  id: string
  messagesAdded?: Array<{ message: { id: string; threadId: string; labelIds?: string[] } }>
  messagesDeleted?: Array<{ message: { id: string; threadId: string } }>
  labelsAdded?: Array<{ message: { id: string; threadId: string }; labelIds: string[] }>
  labelsRemoved?: Array<{ message: { id: string; threadId: string }; labelIds: string[] }>
}

export interface GmailHistoryListResponse {
  history?: GmailHistoryRecord[]
  nextPageToken?: string
  historyId: string
}

export interface GmailMessagesListInput {
  query?: string
  labelIds?: string[]
  pageToken?: string
  maxResults?: number
}

export interface GmailMessagesListResponse {
  messages?: Array<{ id: string; threadId: string }>
  nextPageToken?: string
  resultSizeEstimate?: number
}

export interface GmailGetMessageRawResponse {
  id: string
  threadId: string
  labelIds?: string[]
  /** Base64URL-encoded RFC2822 message. */
  raw: string
  internalDate?: string
  sizeEstimate?: number
}

export interface GmailGetMessageHeadersResponse {
  id: string
  threadId: string
  labelIds?: string[]
  payload?: { headers?: Array<{ name: string; value: string }> }
}

/**
 * Per-call overrides for one Gmail request. `maxRetries: 0` makes a single
 * attempt; `timeoutMs` bounds that attempt instead of the env/default timeout.
 */
export interface GmailRequestOptions {
  timeoutMs?: number
  maxRetries?: number
  /**
   * Longest single wait between attempts, including a `Retry-After` the server
   * asks for. Defaults to 8 s, which keeps live sync responsive.
   */
  maxRetryWaitMs?: number
}

/**
 * Retry budget for history import calls. An import runs in a background job
 * that heartbeats while it waits, so it can honour a `Retry-After` of up to a
 * minute and try a few more times before the adapter stops the page.
 */
export const GMAIL_IMPORT_REQUEST_OPTIONS: GmailRequestOptions = { maxRetries: 5, maxRetryWaitMs: 60_000 }

export interface GmailSendRawInput {
  /** Base64URL-encoded RFC2822 message body. */
  rawBase64Url: string
  /**
   * The same message as bytes. A media upload sends them as is instead of
   * decoding `rawBase64Url` into another copy of a message up to 35 MB.
   */
  rawMessage?: Uint8Array
  /** Optional thread to attach to. */
  threadId?: string
}

export interface GmailSendResponse {
  id: string
  threadId: string
  labelIds?: string[]
}

export interface GmailProfileResponse {
  emailAddress: string
  messagesTotal?: number
  threadsTotal?: number
  historyId: string
}

export interface GmailWatchInput {
  /** Fully-qualified Pub/Sub topic, e.g. `projects/myproj/topics/gmail-inbound`. */
  topicName: string
  /** Defaults to `['INBOX']` so only inbox changes generate notifications. */
  labelIds?: string[]
  /**
   * `include` (default) or `exclude`. Deprecated by Google in favour of
   * `labelFilterBehavior`; still sent for channels without selected labels so
   * their request body is unchanged.
   */
  labelFilterAction?: 'include' | 'exclude'
  /** `include` or `exclude`; when set, sent instead of `labelFilterAction`. */
  labelFilterBehavior?: 'include' | 'exclude'
}

export interface GmailWatchResponse {
  historyId: string
  /** Watch expiration timestamp, ms since epoch. Gmail caps at ~7 days. */
  expiration: string
}

export interface GmailApiClient {
  listHistory(auth: GmailApiAuth, input: GmailHistoryListInput): Promise<GmailHistoryListResponse>
  listMessages(
    auth: GmailApiAuth,
    input: GmailMessagesListInput,
    options?: GmailRequestOptions,
  ): Promise<GmailMessagesListResponse>
  getMessageRaw(auth: GmailApiAuth, messageId: string, options?: GmailRequestOptions): Promise<GmailGetMessageRawResponse>
  sendRawMessage(auth: GmailApiAuth, input: GmailSendRawInput): Promise<GmailSendResponse>
  /**
   * Read only the named headers of a message (`format=metadata`). Optional so
   * existing `GmailApiClient` implementations (test fakes) keep compiling;
   * callers treat a missing method as "headers unavailable".
   */
  getMessageHeaders?(
    auth: GmailApiAuth,
    messageId: string,
    headerNames: string[],
    options?: GmailRequestOptions,
  ): Promise<GmailGetMessageHeadersResponse>
  getProfile(auth: GmailApiAuth, options?: GmailRequestOptions): Promise<GmailProfileResponse>
  trashMessage(auth: GmailApiAuth, messageId: string): Promise<void>
  /** Spec C — `gmail.users.watch` registers a Pub/Sub topic for push delivery. */
  watchInbox(auth: GmailApiAuth, input: GmailWatchInput): Promise<GmailWatchResponse>
  /** Spec C — `gmail.users.stop` tears down the Pub/Sub registration. */
  stopWatch(auth: GmailApiAuth): Promise<void>
  /** `users.labels.list`. Optional so existing test fakes keep compiling. */
  listLabels?(auth: GmailApiAuth): Promise<GmailLabelsListResponse>
}

const GMAIL_MAX_RETRIES = 3
const GMAIL_BACKOFF_BASE_MS = 500
const GMAIL_BACKOFF_CAP_MS = 8_000
const GMAIL_DEFAULT_REQUEST_TIMEOUT_MS = 30_000

function resolveGmailRequestTimeoutMs(): number {
  const fromEnv = Number.parseInt(process.env.OM_CHANNEL_GMAIL_REQUEST_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : GMAIL_DEFAULT_REQUEST_TIMEOUT_MS
}

class FetchGmailApiClient implements GmailApiClient {
  async listHistory(auth: GmailApiAuth, input: GmailHistoryListInput): Promise<GmailHistoryListResponse> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/history`)
    url.searchParams.set('startHistoryId', input.startHistoryId)
    if (input.pageToken) url.searchParams.set('pageToken', input.pageToken)
    if (input.labelId !== null) url.searchParams.set('labelId', input.labelId ?? 'INBOX')
    for (const historyType of input.historyTypes ?? ['messageAdded']) url.searchParams.append('historyTypes', historyType)
    return this.requestJson<GmailHistoryListResponse>(auth, url, 'GET', undefined, { maxResponseBytes: GMAIL_MAX_LIST_RESPONSE_BYTES })
  }

  async listLabels(auth: GmailApiAuth): Promise<GmailLabelsListResponse> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/labels`)
    return this.requestJson<GmailLabelsListResponse>(auth, url, 'GET', undefined, { maxResponseBytes: GMAIL_MAX_LIST_RESPONSE_BYTES })
  }

  async listMessages(
    auth: GmailApiAuth,
    input: GmailMessagesListInput,
    options?: GmailRequestOptions,
  ): Promise<GmailMessagesListResponse> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/messages`)
    if (input.query) url.searchParams.set('q', input.query)
    for (const label of input.labelIds ?? []) url.searchParams.append('labelIds', label)
    if (input.pageToken) url.searchParams.set('pageToken', input.pageToken)
    if (input.maxResults) url.searchParams.set('maxResults', String(input.maxResults))
    return this.requestJson<GmailMessagesListResponse>(auth, url, 'GET', undefined, {
      ...options,
      maxResponseBytes: GMAIL_MAX_LIST_RESPONSE_BYTES,
    })
  }

  async getMessageRaw(
    auth: GmailApiAuth,
    messageId: string,
    options?: GmailRequestOptions,
  ): Promise<GmailGetMessageRawResponse> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/messages/${encodeURIComponent(messageId)}`)
    url.searchParams.set('format', 'raw')
    return this.requestJson<GmailGetMessageRawResponse>(auth, url, 'GET', undefined, {
      ...options,
      maxResponseBytes: GMAIL_MAX_RAW_RESPONSE_BYTES,
    })
  }

  async getMessageHeaders(
    auth: GmailApiAuth,
    messageId: string,
    headerNames: string[],
    options?: GmailRequestOptions,
  ): Promise<GmailGetMessageHeadersResponse> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/messages/${encodeURIComponent(messageId)}`)
    url.searchParams.set('format', 'metadata')
    for (const name of headerNames) url.searchParams.append('metadataHeaders', name)
    return this.requestJson<GmailGetMessageHeadersResponse>(auth, url, 'GET', undefined, options)
  }

  async sendRawMessage(auth: GmailApiAuth, input: GmailSendRawInput): Promise<GmailSendResponse> {
    try {
      if (input.rawBase64Url.length <= GMAIL_SIMPLE_SEND_MAX_RAW_CHARS) {
        const url = new URL(`${GMAIL_API_BASE}/users/me/messages/send`)
        return await this.requestJson<GmailSendResponse>(auth, url, 'POST', {
          raw: input.rawBase64Url,
          threadId: input.threadId,
        })
      }
      const url = new URL(`${GMAIL_UPLOAD_BASE}/users/me/messages/send`)
      url.searchParams.set('uploadType', 'multipart')
      const rawBody = buildMultipartSendBody(input)
      return await this.requestJson<GmailSendResponse>(auth, url, 'POST', undefined, {
        rawBody,
        timeoutMs:
          resolveGmailRequestTimeoutMs() +
          Math.ceil(rawBody.body.byteLength / GMAIL_UPLOAD_MIN_BYTES_PER_SECOND) * 1000,
      })
    } catch (error) {
      throw asMessageTooLarge(error)
    }
  }

  async getProfile(auth: GmailApiAuth, options?: GmailRequestOptions): Promise<GmailProfileResponse> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/profile`)
    return this.requestJson<GmailProfileResponse>(auth, url, 'GET', undefined, options)
  }

  async trashMessage(auth: GmailApiAuth, messageId: string): Promise<void> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/messages/${encodeURIComponent(messageId)}/trash`)
    await this.requestJson(auth, url, 'POST')
  }

  async watchInbox(auth: GmailApiAuth, input: GmailWatchInput): Promise<GmailWatchResponse> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/watch`)
    if (input.labelFilterBehavior) {
      return this.requestJson<GmailWatchResponse>(auth, url, 'POST', {
        topicName: input.topicName,
        labelIds: input.labelIds ?? ['INBOX'],
        labelFilterBehavior: input.labelFilterBehavior,
      })
    }
    return this.requestJson<GmailWatchResponse>(auth, url, 'POST', {
      topicName: input.topicName,
      labelIds: input.labelIds ?? ['INBOX'],
      labelFilterAction: input.labelFilterAction ?? 'include',
    })
  }

  async stopWatch(auth: GmailApiAuth): Promise<void> {
    const url = new URL(`${GMAIL_API_BASE}/users/me/stop`)
    await this.requestJson(auth, url, 'POST')
  }

  private async requestJson<T>(
    auth: GmailApiAuth,
    url: URL,
    method: 'GET' | 'POST',
    body?: unknown,
    options?: GmailRequestInit,
  ): Promise<T> {
    const maxRetries = options?.maxRetries ?? GMAIL_MAX_RETRIES
    const maxWaitMs = options?.maxRetryWaitMs ?? GMAIL_BACKOFF_CAP_MS
    const timeoutMs = options?.timeoutMs ?? resolveGmailRequestTimeoutMs()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
    }
    let payload: BodyInit | undefined
    if (options?.rawBody) {
      headers['Content-Type'] = options.rawBody.contentType
      payload = options.rawBody.body as BodyInit
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    // Retry transient failures (429, 5xx) with exponential backoff + jitter,
    // honoring `Retry-After` when present. Per Gmail API docs at
    // https://developers.google.com/gmail/api/guides/handle-errors this is the
    // documented mitigation for rate-limit + server-side transient errors.
    let attempt = 0
    let lastError: GmailApiError | null = null
    while (attempt <= maxRetries) {
      let res: Response
      let text: string
      try {
        const request = { method, headers, body: payload }
        if (options?.maxResponseBytes !== undefined) {
          res = await fetch(url.toString(), { ...request, signal: AbortSignal.timeout(timeoutMs) })
          text = await readBoundedResponse(res, res.ok ? options.maxResponseBytes : GMAIL_MAX_ERROR_RESPONSE_BYTES)
        } else {
          res = await fetchWithTimeout(url.toString(), { ...request, timeoutMs })
          text = await res.text()
        }
      } catch (err) {
        // A timed-out/aborted connection is transient — let the bounded retry
        // loop retry it rather than propagating a raw error. `fetchWithTimeout`
        // surfaces an elapsed timeout as `FetchTimeoutError`; an externally-aborted
        // request still surfaces as an `AbortError` DOMException. Match the
        // `FetchTimeoutError` type and the abort `name` field (DOMException does
        // not subclass Error across realms) — treat both as transient.
        const errName = (err as { name?: unknown } | null)?.name
        const aborted = err instanceof FetchTimeoutError || errName === 'TimeoutError' || errName === 'AbortError'
        if (!aborted) throw err
        const timeoutError = new GmailApiError(
          `Gmail API ${method} ${url.pathname} timed out`,
          599,
          'request timed out',
          { transient: true },
        )
        if (attempt === maxRetries) throw timeoutError
        lastError = timeoutError
        await sleep(computeBackoff(attempt, maxWaitMs))
        attempt += 1
        continue
      }
      if (res.ok) {
        if (!text) return undefined as unknown as T
        return JSON.parse(text) as T
      }
      const detail = parseErrorMessage(text) ?? `${res.status} ${res.statusText}`
      const quota = classifyGmailQuota(res.status, text)
      // A daily quota does not reset within any retry budget, so it is not
      // transient; per-minute rate limits (429, or 403 with a rate/quota reason)
      // and 5xx are.
      const transient = quota === 'rate_limit' || (res.status >= 500 && res.status < 600)
      const retryAt = transient || quota ? resolveRetryAt(res.headers.get('retry-after'), text) : undefined
      const apiError = new GmailApiError(
        `Gmail API ${method} ${url.pathname} failed: ${detail}`,
        res.status,
        detail,
        { transient, retryAt, quota },
      )
      if (!transient || attempt === maxRetries) {
        throw apiError
      }
      lastError = apiError
      const retryDelta = retryAt ? retryAt.getTime() - Date.now() : 0
      const waitMs = retryDelta > 0 ? Math.min(retryDelta, maxWaitMs) : computeBackoff(attempt, maxWaitMs)
      await sleep(waitMs)
      attempt += 1
    }
    throw lastError ?? new GmailApiError(`Gmail API ${method} ${url.pathname} exhausted retries`, 599, 'retries exhausted')
  }
}

/**
 * Gmail signals quota exhaustion with HTTP 403 + an error reason of
 * `rateLimitExceeded` / `userRateLimitExceeded` (not only 429). Treat those as
 * transient so the backoff/retry path applies; a genuine permission 403 (no
 * rate-limit reason) stays non-retryable.
 */
export { isRateLimit403 }

/**
 * `rate_limit`: a per-minute or concurrency limit that clears within minutes.
 * `daily_limit`: a per-day quota; retrying before it resets only spends calls.
 */
export type GmailQuotaKind = 'rate_limit' | 'daily_limit'

/**
 * Classifies a 403/429 response by the reason Google puts in the body. A 403
 * without a quota or rate-limit reason (for example `insufficientPermissions`)
 * is a permission failure and returns `undefined`.
 */
export function classifyGmailQuota(status: number, body: string): GmailQuotaKind | undefined {
  if (status !== 403 && status !== 429) return undefined
  if (/dailyLimitExceeded|per day|PerDay/i.test(body)) return 'daily_limit'
  if (status === 429 || isRateLimit403(body) || /quota ?exceeded|RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED/i.test(body)) {
    return 'rate_limit'
  }
  return undefined
}

/**
 * Absolute retry time from `Retry-After` (seconds or HTTP date) or, when the
 * header is missing, from the Gmail error body ("Retry after 2026-11-20T10:00:00.000Z").
 */
export function resolveRetryAt(header: string | null, body: string): Date | undefined {
  if (header) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds >= 0) return new Date(Date.now() + seconds * 1000)
    const asDate = Date.parse(header)
    if (Number.isFinite(asDate)) return new Date(asDate)
  }
  const match = /retry after\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i.exec(body)
  if (!match) return undefined
  const parsed = Date.parse(match[1])
  return Number.isFinite(parsed) ? new Date(parsed) : undefined
}

function computeBackoff(attempt: number, capMs: number = GMAIL_BACKOFF_CAP_MS): number {
  const raw = GMAIL_BACKOFF_BASE_MS * Math.pow(2, attempt)
  const jitter = Math.floor(Math.random() * 100)
  return Math.min(raw + jitter, capMs)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class GmailApiError extends Error {
  readonly status: number
  readonly detail: string
  readonly transient?: boolean
  readonly retryAt?: Date
  /** Set when the response was a rate limit or quota refusal. */
  readonly quota?: GmailQuotaKind
  constructor(
    message: string,
    status: number,
    detail: string,
    hints: { transient?: boolean; retryAt?: Date; quota?: GmailQuotaKind } = {},
  ) {
    super(message)
    this.name = 'GmailApiError'
    this.status = status
    this.detail = detail
    this.transient = hints.transient
    this.retryAt = hints.retryAt
    if (hints.quota) this.quota = hints.quota
  }
}

export class GmailInboundSizeError extends Error {
  constructor() {
    super('[internal] Gmail inbound payload exceeds the size limit')
    this.name = 'GmailInboundSizeError'
  }
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  const blocks: string[] = []
  const chunks: string[] = []
  let bytes = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) {
        blocks.push(chunks.join(''), decoder.decode())
        return blocks.join('')
      }
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => undefined)
        if (!response.ok) return ''
        throw new GmailInboundSizeError()
      }
      const decoded = decoder.decode(chunk.value, { stream: true })
      if (decoded) chunks.push(decoded)
      if (chunks.length === 1024) {
        blocks.push(chunks.join(''))
        chunks.length = 0
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export function decodeInboundRaw(value: string): Buffer {
  if (value.length > GMAIL_MAX_RAW_CHARS) throw new GmailInboundSizeError()
  return Buffer.from(value, 'base64url')
}

function parseErrorMessage(text: string): string | null {
  if (!text) return null
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string }
    if (parsed && typeof parsed.error === 'object' && parsed.error && typeof parsed.error.message === 'string') {
      return parsed.error.message
    }
    if (typeof parsed?.error === 'string') return parsed.error
  } catch {
    /* fall through */
  }
  return text.length > 200 ? text.slice(0, 200) : text
}

let cachedClient: GmailApiClient | null = null

export function getGmailApiClient(): GmailApiClient {
  if (!cachedClient) cachedClient = new FetchGmailApiClient()
  return cachedClient
}

export function setGmailApiClient(client: GmailApiClient | null): void {
  cachedClient = client
}

/** Encode an RFC2822 message buffer to base64url as required by gmail.users.messages.send. */
export function encodeBase64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Decode a base64url payload (e.g. `gmail.users.messages.get?format=raw`) to a buffer. */
export function decodeBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
  return Buffer.from(normalized + padding, 'base64')
}
