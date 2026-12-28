import type { FailedInboundMessage } from './adapter'
import type { ParsedMail } from './email-mime'
import { truncateRawText } from './dead-letter'

/**
 * Default upper bound for parsing a single raw RFC 5322 email with `mailparser`.
 *
 * `mailparser` 3.9.x drops `mailsplit`'s `maxChildNodes` error once the input
 * buffer has been handed over, leaving its returned Promise unsettled forever
 * (issue #14650). Bounding every parse with a timer turns a permanent stall
 * into a deterministic non-transient error so the adapter can skip and
 * dead-letter the poison email without blocking mailbox polling.
 */
export const DEFAULT_MIME_PARSE_TIMEOUT_MS = 30_000
const MIN_MIME_PARSE_TIMEOUT_MS = 10
const MAX_MIME_PARSE_TIMEOUT_MS = 300_000
const MAX_FAILED_MESSAGE_ERROR_LENGTH = 2_000

export type RawMimeParser = (raw: Buffer | string) => Promise<ParsedMail>

export type MimeParseErrorCode = 'mime_parse_timeout' | 'mime_parse_failed'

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
  return error instanceof MimeParseError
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

export interface ParseMimeWithTimeoutOptions {
  timeoutMs?: number
}

/**
 * Run a MIME `simpleParser` implementation under a hard wall-clock budget.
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
  const errorMessage = rawErrorMessage.slice(0, MAX_FAILED_MESSAGE_ERROR_LENGTH)

  return {
    externalMessageId: input.externalMessageId,
    ...(input.externalUid !== undefined ? { externalUid: input.externalUid } : {}),
    errorClass,
    errorMessage,
    rawBody: truncateRawText(input.rawMessage),
    ...(input.channelMetadata ? { channelMetadata: input.channelMetadata } : {}),
  }
}
