import type { FailedInboundMessage } from './adapter'
import type { ParsedAttachment, ParsedMail } from './email-mime'
import { truncateRawText } from './dead-letter'

/**
 * Default upper bound for parsing a single raw RFC 5322 email with `mailparser`.
 *
 * `mailparser` 3.9.x drops `mailsplit`'s `maxChildNodes` error once the input
 * buffer has been handed over, leaving `simpleParser` unsettled forever
 * (issue #14650). Using `MailParser` directly with a `splitter` error listener
 * rejects `maxChildNodes` immediately, while this wall-clock deadline and
 * `parser.destroy()` guard against any other parser stall.
 */
export const DEFAULT_MIME_PARSE_TIMEOUT_MS = 30_000
const MIN_MIME_PARSE_TIMEOUT_MS = 10
const MAX_MIME_PARSE_TIMEOUT_MS = 300_000

/**
 * Default per-page wall-clock budget for MIME parsing across an adapter page.
 * Strictly below `DEFAULT_POLL_LEASE_TTL_MS` (60s) so a batch of slow or
 * unparseable messages yields with `hasMore: true` before the poll lease
 * expires and never starves other tenants.
 */
export const DEFAULT_PAGE_PARSE_BUDGET_MS = 20_000
const MIN_PAGE_PARSE_BUDGET_MS = 10
const MAX_PAGE_PARSE_BUDGET_MS = 55_000

const MAX_FAILED_MESSAGE_ERROR_LENGTH = 2_000

export type RawMimeParser = (raw: Buffer | string) => Promise<ParsedMail>

export type MimeParseErrorCode = 'mime_parse_timeout' | 'mime_parse_failed'

export type SanitizedParseFailureReason = MimeParseErrorCode | 'normalize_failed'

interface MailParserStreamLike {
  hasFailed?: boolean
  chunkedPassthrough?: {
    destroy?: (error?: Error) => void
  }
  splitter?: {
    prependOnceListener?: (event: 'error', listener: (error: unknown) => void) => void
    once: (event: 'error', listener: (error: unknown) => void) => void
    destroy?: (error?: Error) => void
  }
  headers?: Map<string, unknown>
  headerLines?: unknown
  on: (event: string, listener: (...args: unknown[]) => void) => void
  read: () => unknown
  end: (chunk?: Buffer) => void
  destroy: (error?: Error) => void
  updateImageLinks?: (
    replaceCallback: (attachment: { contentType?: string; content: Buffer }, done: (err: unknown, url?: string) => void) => void,
    done: (err: unknown, html?: string | false) => void,
  ) => void
}

export type MailParserConstructor = new (options?: Record<string, unknown>) => MailParserStreamLike

/**
 * Permanent MIME parse error. Sets `transient = false` explicitly so
 * `classifyOutboundError` never misclassifies a parse time-limit failure as a
 * retryable network timeout.
 */
export class MimeParseError extends Error {
  readonly transient = false as const
  readonly code: MimeParseErrorCode
  readonly timeoutMs?: number

  constructor(
    message: string,
    options: { code: MimeParseErrorCode; timeoutMs?: number; cause?: unknown },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'MimeParseError'
    this.code = options.code
    this.timeoutMs = options.timeoutMs
  }
}

export function isMimeParseError(error: unknown): error is MimeParseError {
  if (error instanceof MimeParseError) return true
  if (!(error instanceof Error) || error.name !== 'MimeParseError') return false
  const candidate = error as Error & { transient?: unknown; code?: unknown }
  return (
    candidate.transient === false &&
    (candidate.code === 'mime_parse_timeout' || candidate.code === 'mime_parse_failed')
  )
}

export function resolveMimeParseTimeoutMs(explicitMs?: number): number {
  if (explicitMs !== undefined) {
    if (!Number.isFinite(explicitMs) || explicitMs <= 0) {
      return DEFAULT_MIME_PARSE_TIMEOUT_MS
    }
    return Math.min(MAX_MIME_PARSE_TIMEOUT_MS, Math.max(MIN_MIME_PARSE_TIMEOUT_MS, Math.trunc(explicitMs)))
  }
  const envRaw = Number.parseInt(process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS ?? '', 10)
  if (Number.isFinite(envRaw) && envRaw > 0) {
    return Math.min(MAX_MIME_PARSE_TIMEOUT_MS, Math.max(MIN_MIME_PARSE_TIMEOUT_MS, envRaw))
  }
  return DEFAULT_MIME_PARSE_TIMEOUT_MS
}

export function resolvePageParseBudgetMs(explicitMs?: number): number {
  if (explicitMs !== undefined) {
    if (!Number.isFinite(explicitMs) || explicitMs <= 0) {
      return DEFAULT_PAGE_PARSE_BUDGET_MS
    }
    return Math.min(MAX_PAGE_PARSE_BUDGET_MS, Math.max(MIN_PAGE_PARSE_BUDGET_MS, Math.trunc(explicitMs)))
  }
  const envRaw = Number.parseInt(process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS ?? '', 10)
  if (Number.isFinite(envRaw) && envRaw > 0) {
    return Math.min(MAX_PAGE_PARSE_BUDGET_MS, Math.max(MIN_PAGE_PARSE_BUDGET_MS, envRaw))
  }
  return DEFAULT_PAGE_PARSE_BUDGET_MS
}

export interface PageParseBudget {
  readonly budgetMs: number
  elapsedMs: () => number
  exceeded: () => boolean
}

export function createPageParseBudget(explicitMs?: number): PageParseBudget {
  const budgetMs = resolvePageParseBudgetMs(explicitMs)
  const startedAt = Date.now()
  return {
    budgetMs,
    elapsedMs: () => Date.now() - startedAt,
    exceeded: () => Date.now() - startedAt >= budgetMs,
  }
}

export interface ParseMimeWithTimeoutOptions {
  timeoutMs?: number
}

const SIMPLE_PARSER_PROMOTED_HEADERS = [
  'subject',
  'references',
  'date',
  'to',
  'from',
  'cc',
  'bcc',
  'message-id',
  'in-reply-to',
  'reply-to',
] as const

interface RawAttachmentNode {
  type?: string
  content?: {
    on: (event: string, listener: (...args: unknown[]) => void) => void
    read: () => Buffer | null
    destroy?: (error?: Error) => void
  }
  release?: () => void
  contentType?: string
  filename?: string
  size?: number
  contentDisposition?: string
  cid?: string
  [key: string]: unknown
}

/**
 * Parse a raw RFC 5322 email using `mailparser`'s `MailParser` stream directly,
 * replicating `simpleParser` output while:
 *   1. Subscribing to `parser.splitter` errors so `mailsplit`'s `maxChildNodes`
 *      rejection surfaces immediately instead of being dropped by `_flush`.
 *   2. Enforcing a hard wall-clock deadline and calling `parser.destroy()` on
 *      timeout or failure so abandoned streams stop consuming CPU/memory.
 */
export function parseMailStreamWithTimeout(
  rawMessage: Buffer | string,
  MailParserCtor: MailParserConstructor,
  options?: ParseMimeWithTimeoutOptions,
): Promise<ParsedMail> {
  const timeoutMs = resolveMimeParseTimeoutMs(options?.timeoutMs)
  const inputBuffer = Buffer.isBuffer(rawMessage) ? rawMessage : Buffer.from(rawMessage, 'utf-8')

  return new Promise<ParsedMail>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let parser: MailParserStreamLike
    let activeContentStream: RawAttachmentNode['content'] | undefined

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const destroyQuietly = () => {
      if (parser) {
        // Stop MailParser.readData()'s setImmediate loop (`if (this.hasFailed) return false`)
        // and tear down inner streams that MailParser.destroy() does not propagate to.
        try {
          parser.hasFailed = true
        } catch {
          // Best-effort teardown.
        }
      }
      try {
        activeContentStream?.destroy?.()
      } catch {
        // Best-effort teardown.
      }
      activeContentStream = undefined
      try {
        parser?.chunkedPassthrough?.destroy?.()
      } catch {
        // Best-effort teardown.
      }
      try {
        parser?.splitter?.destroy?.()
      } catch {
        // Best-effort teardown.
      }
      try {
        parser?.destroy()
      } catch {
        // Best-effort teardown of the abandoned stream.
      }
    }

    const fail = (error: unknown, code: MimeParseErrorCode = 'mime_parse_failed') => {
      if (settled) return
      settled = true
      cleanup()
      destroyQuietly()
      if (isMimeParseError(error)) {
        reject(error)
        return
      }
      const detail = error instanceof Error ? error.message : String(error)
      reject(
        new MimeParseError(`MIME parser failed: ${detail}`, {
          code,
          cause: error,
        }),
      )
    }

    const succeed = (mail: ParsedMail) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(mail)
    }

    try {
      parser = new MailParserCtor()
    } catch (error) {
      fail(error, 'mime_parse_failed')
      return
    }

    const mail: ParsedMail & Record<string, unknown> = {
      attachments: [] as ParsedAttachment[],
    }

    timer = setTimeout(() => {
      fail(
        new MimeParseError(`MIME parser exceeded the ${timeoutMs}ms limit`, {
          code: 'mime_parse_timeout',
          timeoutMs,
        }),
        'mime_parse_timeout',
      )
    }, timeoutMs)

    const onSplitterError = (err: unknown) => fail(err, 'mime_parse_failed')
    if (typeof parser.splitter?.prependOnceListener === 'function') {
      parser.splitter.prependOnceListener('error', onSplitterError)
    } else {
      parser.splitter?.once('error', onSplitterError)
    }
    parser.on('error', (err) => fail(err, 'mime_parse_failed'))
    parser.on('headers', (headers) => {
      mail.headers = headers as ParsedMail['headers']
      if (parser.headerLines !== undefined) {
        mail.headerLines = parser.headerLines
      }
    })

    let reading = false
    const reader = () => {
      if (settled) return
      reading = true
      try {
        const data = parser.read() as RawAttachmentNode | null
        if (data === null) {
          reading = false
          return
        }
        if (data.type === 'text') {
          const record = mail as Record<string, unknown>
          for (const key of ['text', 'html', 'textAsHtml'] as const) {
            if (key in data) record[key] = data[key]
          }
          reader()
          return
        }
        if (data.type === 'attachment' && data.content) {
          const attachment = data as unknown as ParsedAttachment & {
            content: RawAttachmentNode['content'] | Buffer
            release?: () => void
          }
          mail.attachments!.push(attachment as unknown as ParsedAttachment)
          const chunks: Buffer[] = []
          let chunkLen = 0
          const contentStream = data.content
          activeContentStream = contentStream
          contentStream.on('error', (err) => fail(err, 'mime_parse_failed'))
          contentStream.on('readable', () => {
            if (settled) return
            try {
              let chunk: Buffer | null
              while ((chunk = contentStream.read()) !== null) {
                chunks.push(chunk)
                chunkLen += chunk.length
              }
            } catch (err) {
              fail(err, 'mime_parse_failed')
            }
          })
          contentStream.on('end', () => {
            if (activeContentStream === contentStream) activeContentStream = undefined
            if (settled) return
            try {
              attachment.content = Buffer.concat(chunks, chunkLen)
              data.release?.()
            } catch (err) {
              fail(err, 'mime_parse_failed')
              return
            }
            reader()
          })
          return
        }
        reader()
      } catch (err) {
        fail(err, 'mime_parse_failed')
      }
    }

    parser.on('readable', () => {
      if (!reading && !settled) reader()
    })

    parser.on('end', () => {
      if (settled) return
      try {
        const headers = mail.headers
        if (headers instanceof Map) {
          for (const key of SIMPLE_PARSER_PROMOTED_HEADERS) {
            if (headers.has(key)) {
              const camelKey = key.replace(/-([a-z])/g, (_match, char: string) => char.toUpperCase())
              mail[camelKey] = headers.get(key)
            }
          }
        }
        if (typeof parser.updateImageLinks === 'function') {
          parser.updateImageLinks(
            (attachment, done) => {
              try {
                const content = Buffer.isBuffer(attachment.content)
                  ? attachment.content
                  : Buffer.from(attachment.content)
                done(false, `data:${attachment.contentType ?? 'application/octet-stream'};base64,${content.toString('base64')}`)
              } catch (err) {
                done(err)
              }
            },
            (err, html) => {
              if (err) {
                fail(err, 'mime_parse_failed')
                return
              }
              mail.html = html
              succeed(mail)
            },
          )
          return
        }
        succeed(mail)
      } catch (err) {
        fail(err, 'mime_parse_failed')
      }
    })

    try {
      parser.end(inputBuffer)
    } catch (error) {
      fail(error, 'mime_parse_failed')
    }
  })
}

/**
 * Run a callback-based MIME `simpleParser` implementation under a hard
 * wall-clock budget.
 *
 * - Resolves normally when `parser` settles before the limit.
 * - Rejects with `MimeParseError` (`transient: false`, `code: 'mime_parse_timeout'`)
 *   if `parser` hangs past the limit.
 * - Wraps any synchronous throw or rejection from `parser` in `MimeParseError`
 *   (`transient: false`, `code: 'mime_parse_failed'`) so in-memory parse errors
 *   are never treated as transient transport retries.
 */
export async function parseMimeWithTimeout(
  rawMessage: Buffer | string,
  parser: RawMimeParser,
  options?: ParseMimeWithTimeoutOptions,
): Promise<ParsedMail> {
  const timeoutMs = resolveMimeParseTimeoutMs(options?.timeoutMs)
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false

  let parsePromise: Promise<ParsedMail>
  try {
    parsePromise = Promise.resolve(parser(rawMessage))
  } catch (error) {
    if (isMimeParseError(error)) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new MimeParseError(`MIME parser failed: ${detail}`, {
      code: 'mime_parse_failed',
      cause: error,
    })
  }

  // Swallow late rejections if the deadline wins first so Node never sees an
  // UnhandledPromiseRejection from a dangling parser promise.
  parsePromise.catch(() => {})

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(
        new MimeParseError(`MIME parser exceeded the ${timeoutMs}ms limit`, {
          code: 'mime_parse_timeout',
          timeoutMs,
        }),
      )
    }, timeoutMs)
  })

  try {
    return await Promise.race([
      parsePromise.then(
        (result) => {
          settled = true
          return result
        },
        (error: unknown) => {
          settled = true
          if (isMimeParseError(error)) throw error
          const detail = error instanceof Error ? error.message : String(error)
          throw new MimeParseError(`MIME parser failed: ${detail}`, {
            code: 'mime_parse_failed',
            cause: error,
          })
        },
      ),
      timeoutPromise,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Produce a PII-free synthetic Error and enumerated failure reason for
 * telemetry (`reportError`), so untrusted MIME headers, email addresses, or
 * parser excerpts never leave the database dead-letter table.
 */
export function createSanitizedParseTelemetryError(error: unknown): {
  error: Error
  reason: SanitizedParseFailureReason
} {
  const reason: SanitizedParseFailureReason = isMimeParseError(error) ? error.code : 'normalize_failed'
  const sanitized = new Error(`[internal] inbound email parse failed (${reason})`)
  sanitized.name = error instanceof Error && error.name ? error.name : 'MimeParseError'
  return { error: sanitized, reason }
}

export interface BuildFailedInboundMessageInput {
  externalMessageId: string
  externalUid?: string
  error: unknown
  rawMessage?: Buffer | string | null
  channelMetadata?: Record<string, unknown>
}

/**
 * Build a bounded `FailedInboundMessage` payload from an adapter-level
 * permanent parse/normalization failure so the hub can dead-letter it without
 * holding unbounded raw buffers in memory.
 */
export function buildFailedInboundMessage(input: BuildFailedInboundMessageInput): FailedInboundMessage {
  const errorClass = input.error instanceof Error ? input.error.name : 'Error'
  const rawErrorMessage = input.error instanceof Error ? input.error.message : String(input.error)
  const errorMessage = rawErrorMessage.replace(/\u0000/g, '').slice(0, MAX_FAILED_MESSAGE_ERROR_LENGTH)
  const { reason } = createSanitizedParseTelemetryError(input.error)

  return {
    externalMessageId: input.externalMessageId,
    ...(input.externalUid !== undefined ? { externalUid: input.externalUid } : {}),
    errorClass,
    errorMessage,
    reason,
    rawBody: truncateRawText(input.rawMessage),
    ...(input.channelMetadata ? { channelMetadata: input.channelMetadata } : {}),
  }
}
