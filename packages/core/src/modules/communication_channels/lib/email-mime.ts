import crypto from 'node:crypto'
import type { NormalizedInboundMessage, NormalizedAttachment } from './adapter'
import { EMAIL_MAX_ATTACHMENT_BYTES } from './email-capabilities'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('communication_channels').child({ component: 'email-mime' })

/**
 * Aggregate ceiling for all attachments on a single inbound message. Inbound
 * mail is untrusted, so without a cap a malicious/large message would be fully
 * base64-buffered in memory (~1.33x raw bytes) and persisted. Allow a small
 * multiple of the per-attachment limit for legitimate multi-file emails.
 */
const TOTAL_INBOUND_ATTACHMENTS_MAX_BYTES = EMAIL_MAX_ATTACHMENT_BYTES * 2

export const MAX_OUTBOUND_EMAIL_PLAIN_BODY_CHARS = 50_000
export const MAX_OUTBOUND_EMAIL_HTML_BODY_CHARS = 100_000

/**
 * Shared email MIME helpers for the email channel providers (Gmail, IMAP).
 * Outbound assembly, inbound parsing, header/address normalization,
 * and threading-id extraction all live here so every provider shares one
 * correct implementation instead of copy-pasting (which previously let Gmail's
 * `extractHeaders` drift into a Map-handling bug that IMAP had already fixed).
 *
 * Provider-specific transport (Gmail History API, IMAP UID sync)
 * stays in each package — this module only owns the format-level plumbing.
 */

// ── Outbound MIME helpers ─────────────────────────────────────

export function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function toAddressList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter((v) => v.length > 0)
  if (typeof value === 'string') {
    return value
      .split(/[,;]\s*/)
      .map((v) => v.trim())
      .filter((v) => v.length > 0)
  }
  return []
}

export function referencesFromMeta(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  )
}

function matchesAsciiIgnoreCase(source: string, index: number, lowerNeedle: string): boolean {
  if (index + lowerNeedle.length > source.length) return false
  for (let offset = 0; offset < lowerNeedle.length; offset++) {
    let code = source.charCodeAt(index + offset)
    if (code >= 65 && code <= 90) code += 32
    if (code !== lowerNeedle.charCodeAt(offset)) return false
  }
  return true
}

/**
 * Strip every `<tag>…</tag>` block (and its contents) for a single ASCII tag
 * name in one linear left-to-right scan (O(n) time, no regex backtracking).
 *
 * Inbound and outbound HTML is untrusted, so matching is ASCII case-insensitive,
 * requires a word boundary after the opening/closing tag name, allows trailing
 * attributes/whitespace before `>` (`</script >`, `</style foo>`), and removes
 * truncated or unterminated blocks running to end-of-input (`<script`,
 * `<script>…`). Because each removed block is replaced by a single space `' '`
 * and neither `<tag` nor `</tag` contains a space, a single pass cannot
 * reconstruct a split tag (`<scr<script>ipt>` becomes `<scr ipt>`, stripped
 * afterwards by `stripRemainingTags`).
 */
function stripTagBlocks(html: string, tag: string): string {
  const firstLt = html.indexOf('<')
  if (firstLt === -1) return html

  const tagLower = tag.toLowerCase()
  const openNeedle = `<${tagLower}`
  const closeNeedle = `</${tagLower}`
  const chunks: string[] = []
  let emitFrom = 0
  let scan = firstLt

  while (scan < html.length) {
    const openIdx = html.indexOf('<', scan)
    if (openIdx === -1) break

    const afterOpen = openIdx + openNeedle.length
    if (
      !matchesAsciiIgnoreCase(html, openIdx, openNeedle) ||
      (afterOpen < html.length && isAsciiWordChar(html.charCodeAt(afterOpen)))
    ) {
      scan = openIdx + 1
      continue
    }

    if (openIdx > emitFrom) {
      chunks.push(html.slice(emitFrom, openIdx))
    }
    chunks.push(' ')

    const openEnd = html.indexOf('>', afterOpen)
    if (openEnd === -1) {
      emitFrom = html.length
      break
    }

    let closeSearch = openEnd + 1
    let closedAt = -1
    while (closeSearch < html.length) {
      const candidate = html.indexOf('<', closeSearch)
      if (candidate === -1) break
      const afterClose = candidate + closeNeedle.length
      if (
        matchesAsciiIgnoreCase(html, candidate, closeNeedle) &&
        (afterClose >= html.length || !isAsciiWordChar(html.charCodeAt(afterClose)))
      ) {
        const closeEnd = html.indexOf('>', afterClose)
        if (closeEnd !== -1) {
          closedAt = closeEnd + 1
        }
        // If `closeEnd === -1`, no `>` remains anywhere in `html`, so no later
        // closing tag can terminate either.
        break
      }
      closeSearch = candidate + 1
    }

    if (closedAt === -1) {
      emitFrom = html.length
      break
    }
    emitFrom = closedAt
    scan = closedAt
  }

  if (chunks.length === 0) return html
  if (emitFrom < html.length) {
    chunks.push(html.slice(emitFrom))
  }
  return chunks.join('')
}

/**
 * Drop HTML comments (`<!-- … -->`), including an unterminated comment running
 * to end-of-input, in a single linear left-to-right scan. Comments are stripped
 * first because they can wrap content that would otherwise survive tag removal
 * (`<!--<script-->`), and a naive filter that ignores them leaves a tag
 * fragment behind.
 */
function stripHtmlComments(html: string): string {
  const firstOpen = html.indexOf('<!--')
  if (firstOpen === -1) return html

  const chunks: string[] = []
  let cursor = 0
  let openIdx = firstOpen

  while (openIdx !== -1) {
    if (openIdx > cursor) {
      chunks.push(html.slice(cursor, openIdx))
    }
    chunks.push(' ')
    const closeIdx = html.indexOf('-->', openIdx + 4)
    if (closeIdx === -1) {
      cursor = html.length
      break
    }
    cursor = closeIdx + 3
    openIdx = html.indexOf('<!--', cursor)
  }

  if (cursor < html.length) {
    chunks.push(html.slice(cursor))
  }
  return chunks.join('')
}

const BASIC_HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&amp;': '&',
}

/**
 * Decode the handful of HTML entities we surface in plaintext in ONE
 * left-to-right pass. A single pass cannot double-unescape: characters produced
 * by a replacement (e.g. the `&` from `&amp;`) are never re-scanned, so
 * `&amp;lt;` decodes to the literal `&lt;` rather than collapsing into `<`.
 */
function decodeBasicEntities(input: string): string {
  return input.replace(
    /&(?:nbsp|lt|gt|quot|amp);/gi,
    (match) => BASIC_HTML_ENTITIES[match.toLowerCase()] ?? match,
  )
}

/**
 * Remove every remaining `<…>` tag in a single left-to-right scan (O(n) time).
 * Stops immediately once no `>` remains, so a long run of unmatched `<`
 * characters or nested `<<<…>>>` cannot cause quadratic backtracking or
 * repeated loop passes. Because every `<` with a following `>` is skipped
 * through that `>`, no `<` in the output precedes a `>`, while a raw `<` that
 * is not part of a tag (`a < b`) is intentionally kept.
 */
function stripRemainingTags(html: string): string {
  const firstOpen = html.indexOf('<')
  if (firstOpen === -1) return html
  let closeIdx = html.indexOf('>', firstOpen + 1)
  if (closeIdx === -1) return html

  const chunks: string[] = []
  let cursor = 0
  let openIdx = firstOpen

  while (openIdx !== -1) {
    if (openIdx > cursor) {
      chunks.push(html.slice(cursor, openIdx))
    }
    cursor = closeIdx + 1
    openIdx = html.indexOf('<', cursor)
    if (openIdx === -1) break
    closeIdx = html.indexOf('>', openIdx + 1)
    if (closeIdx === -1) break
  }

  if (cursor < html.length) {
    chunks.push(html.slice(cursor))
  }
  return chunks.join('')
}

/**
 * Convert untrusted HTML to plaintext in linear time. Entities are decoded
 * FIRST so any entity-encoded markup (e.g. `&lt;script&gt;`) is normalized into
 * real tag syntax before the strippers run — otherwise decoding last would
 * reintroduce a `<script` fragment into the final output after sanitization had
 * finished (CodeQL `js/incomplete-multi-character-sanitization`). After
 * decoding, comment, script/style block, and remaining-tag removal each run in
 * a single O(n) pass so no `<tag` prefix can leak into the plaintext and
 * adversarial inputs (such as hundreds of thousands of `<` characters) cannot
 * stall the event loop.
 */
export function htmlToText(html: string): string {
  const decoded = decodeBasicEntities(html)
  const stripped = stripTagBlocks(stripTagBlocks(stripHtmlComments(decoded), 'style'), 'script')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n\n')
  return stripRemainingTags(stripped)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function escapeQuotes(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Collapse CR/LF/TAB in an email header value to a single space to prevent
 * RFC 5322 header injection — e.g. a Subject smuggling an extra
 * `Bcc:`/`Content-Type:` header or splitting the message into a body.
 * Collapsing (rather than folding) is safe for the short structured headers
 * we emit (Subject, addresses, Message-ID, References).
 */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim()
}

export function ensureBrackets(value: string): string {
  const trimmed = sanitizeHeaderValue(value)
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return trimmed
  return `<${trimmed}>`
}

function isPureAscii(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7F]*$/.test(value)
}

/**
 * Encode a single header value as an RFC 2047 "B" (base64) encoded-word when it
 * contains non-ASCII characters, so 8-bit text like "Café" survives strict MTAs
 * that treat header bytes as 7-bit ASCII. Pure-ASCII values are returned
 * unchanged. Apply only AFTER `sanitizeHeaderValue` so the CR/LF injection guard
 * still runs against the raw value.
 */
export function encodeHeaderWord(value: string): string {
  if (isPureAscii(value)) return value
  return `=?utf-8?B?${Buffer.from(value, 'utf-8').toString('base64')}?=`
}

/**
 * Encode the display-name part of a single address header value, leaving the
 * `<addr@domain>` untouched (per RFC 2047, encoded-words are not permitted
 * inside the addr-spec). Inputs without a bracketed address are treated as a
 * bare display name / address and encoded only when non-ASCII.
 */
export function encodeAddressHeaderWord(value: string): string {
  if (isPureAscii(value)) return value
  const match = value.match(/^(.*?)(\s*<[^>]*>)\s*$/)
  if (match) {
    const [, displayPart, addrPart] = match
    const displayName = displayPart.replace(/^"|"$/g, '').trim()
    if (!displayName) return value
    return `${encodeHeaderWord(displayName)}${addrPart}`
  }
  return encodeHeaderWord(value)
}

/**
 * Generate an RFC 5322 Message-ID rooted in the sender's domain. Used as a
 * downstream idempotency key, so entropy comes from `crypto.randomUUID()`
 * rather than `Math.random()`.
 */
export function generateMessageId(fromAddress: string, fallbackDomain = 'localhost'): string {
  const domain = fromAddress.split('@')[1] ?? fallbackDomain
  return `<${crypto.randomUUID()}@${domain}>`
}

export interface AssembleRfc2822Input {
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string | undefined
  text: string | undefined
  html: string | undefined
  inReplyTo: string | undefined
  references: string[] | undefined
  messageId: string
}

/**
 * Render one MIME body part's CTE header + body content. Non-ASCII bodies are
 * base64-encoded (CRLF-wrapped at 76 cols) and labelled
 * `Content-Transfer-Encoding: base64` so 8-bit text survives strict MTAs;
 * pure-ASCII bodies stay `7bit` and verbatim.
 */
function encodeBodyPart(content: string): { cte: string; body: string } {
  if (isPureAscii(content)) return { cte: '7bit', body: content }
  const base64 = Buffer.from(content, 'utf-8').toString('base64')
  const wrapped = base64.match(/.{1,76}/g)?.join('\r\n') ?? base64
  return { cte: 'base64', body: wrapped }
}

/**
 * Assemble a raw RFC2822 message (used by transports that send the encoded
 * message directly, e.g. Gmail `users.messages.send`). Emits a
 * `multipart/alternative` body when both html and text are present, otherwise a
 * single-part text or html body.
 *
 * @deprecated Since 0.10.0. Use the async `composeEmailMessage`, which carries
 * attachments and folds long encoded headers. Kept unchanged through the next
 * minor release; removal no earlier than 0.11.0 (`AssembleRfc2822Input` stays,
 * because `ComposeEmailMessageInput` extends it).
 * earliest-removal=0.11.0
 */
export function assembleRfc2822(input: AssembleRfc2822Input): Buffer {
  const boundary = `omc_${crypto.randomUUID()}`
  const headers: string[] = []
  headers.push(`From: ${encodeAddressHeaderWord(sanitizeHeaderValue(input.from))}`)
  if (input.to.length) headers.push(`To: ${input.to.map((value) => encodeAddressHeaderWord(sanitizeHeaderValue(value))).join(', ')}`)
  if (input.cc.length) headers.push(`Cc: ${input.cc.map((value) => encodeAddressHeaderWord(sanitizeHeaderValue(value))).join(', ')}`)
  if (input.bcc.length) headers.push(`Bcc: ${input.bcc.map((value) => encodeAddressHeaderWord(sanitizeHeaderValue(value))).join(', ')}`)
  if (input.subject) headers.push(`Subject: ${encodeHeaderWord(sanitizeHeaderValue(input.subject))}`)
  headers.push(`Message-ID: ${ensureBrackets(input.messageId)}`)
  if (input.inReplyTo) headers.push(`In-Reply-To: ${ensureBrackets(input.inReplyTo)}`)
  if (input.references && input.references.length) {
    headers.push(`References: ${input.references.map(ensureBrackets).join(' ')}`)
  }
  headers.push('MIME-Version: 1.0')
  headers.push(`Date: ${new Date().toUTCString()}`)

  if (input.html && input.text) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    const textPart = encodeBodyPart(input.text)
    const htmlPart = encodeBodyPart(input.html)
    const body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      `Content-Transfer-Encoding: ${textPart.cte}`,
      '',
      textPart.body,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      `Content-Transfer-Encoding: ${htmlPart.cte}`,
      '',
      htmlPart.body,
      `--${boundary}--`,
      '',
    ].join('\r\n')
    return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + body, 'utf-8')
  }

  if (input.html) {
    const htmlPart = encodeBodyPart(input.html)
    headers.push('Content-Type: text/html; charset=utf-8')
    headers.push(`Content-Transfer-Encoding: ${htmlPart.cte}`)
    return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + htmlPart.body, 'utf-8')
  }

  const textPart = encodeBodyPart(input.text ?? '')
  headers.push('Content-Type: text/plain; charset=utf-8')
  headers.push(`Content-Transfer-Encoding: ${textPart.cte}`)
  return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + textPart.body, 'utf-8')
}

export interface ComposeEmailAttachment {
  fileName: string
  mimeType: string
  content: Uint8Array
  inline?: boolean
  contentId?: string
}

export interface ComposeEmailMessageInput extends AssembleRfc2822Input {
  attachments?: ComposeEmailAttachment[]
}

type MailComposerBuild = {
  keepBcc?: boolean
  build: (callback: (err: Error | null, output: Buffer) => void) => void
}

type MailComposerCtor = new (mail: Record<string, unknown>) => { compile: () => MailComposerBuild }

let mailComposerPromise: Promise<MailComposerCtor> | null = null

function loadMailComposer(): Promise<MailComposerCtor> {
  if (!mailComposerPromise) {
    mailComposerPromise = import('nodemailer/lib/mail-composer').then((mod) => {
      const loaded = mod as unknown as { default?: MailComposerCtor } & MailComposerCtor
      const ctor = loaded.default ?? loaded
      if (typeof ctor !== 'function') throw new Error('[internal] nodemailer MailComposer is unavailable')
      return ctor
    })
    mailComposerPromise.catch(() => {
      mailComposerPromise = null
    })
  }
  return mailComposerPromise
}

/**
 * Build a raw RFC 5322 message with nodemailer's `MailComposer`: folded RFC 2047
 * headers, RFC 2231 attachment filenames, `multipart/mixed` around the
 * text/html alternative when attachments are present, and the caller's
 * Message-ID kept as is so threading can rely on it.
 *
 * Bcc stays in the headers because transports that take the encoded message
 * (Gmail `users.messages.send`) read the recipients from them. Attachments are
 * passed as bytes only; file and URL access are disabled so a crafted value can
 * never make the composer read the local disk or fetch a URL.
 */
export async function composeEmailMessage(input: ComposeEmailMessageInput): Promise<Buffer> {
  const MailComposer = await loadMailComposer()
  const hasBody = Boolean(input.text) || Boolean(input.html)
  const composer = new MailComposer({
    from: sanitizeHeaderValue(input.from),
    to: input.to.map(sanitizeHeaderValue),
    cc: input.cc.length ? input.cc.map(sanitizeHeaderValue) : undefined,
    bcc: input.bcc.length ? input.bcc.map(sanitizeHeaderValue) : undefined,
    subject: input.subject ? sanitizeHeaderValue(input.subject) : undefined,
    messageId: ensureBrackets(input.messageId),
    inReplyTo: input.inReplyTo ? ensureBrackets(input.inReplyTo) : undefined,
    references: input.references?.length ? input.references.map(ensureBrackets) : undefined,
    text: hasBody ? input.text : '',
    html: input.html,
    attachments: (input.attachments ?? []).map((attachment) => ({
      filename: sanitizeHeaderValue(attachment.fileName) || 'attachment',
      content: Buffer.from(attachment.content.buffer, attachment.content.byteOffset, attachment.content.byteLength),
      contentType: attachment.mimeType,
      contentDisposition: attachment.inline ? 'inline' : 'attachment',
      ...(attachment.contentId ? { cid: sanitizeHeaderValue(attachment.contentId) } : {}),
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
  })
  const compiled = composer.compile()
  compiled.keepBcc = true
  return new Promise<Buffer>((resolve, reject) => {
    compiled.build((err, output) => {
      if (err) reject(err)
      else resolve(output)
    })
  })
}

// ── Inbound MIME parsing ──────────────────────────────────────

export interface ParsedMail {
  messageId?: string | null
  inReplyTo?: string | null
  references?: string | string[] | null
  from?: { value?: Array<{ address?: string; name?: string }> }
  to?: { value?: Array<{ address?: string; name?: string }> }
  cc?: { value?: Array<{ address?: string; name?: string }> }
  bcc?: { value?: Array<{ address?: string; name?: string }> }
  subject?: string | null
  html?: string | false
  text?: string
  date?: string | Date | null
  attachments?: ParsedAttachment[]
  headers?: Map<string, unknown> | Record<string, unknown>
}

export interface ParsedAttachment {
  content?: Buffer | Uint8Array
  contentType?: string
  filename?: string
  size?: number
  contentDisposition?: string
  cid?: string
}

export function stripBrackets(value: string | undefined | null): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return trimmed.slice(1, -1)
  return trimmed
}

export function parseReferences(value: string | string[] | undefined | null): string[] {
  if (!value) return []
  if (Array.isArray(value)) return value.map((v) => stripBrackets(v)).filter((v): v is string => Boolean(v))
  return value
    .split(/\s+/)
    .map((segment) => stripBrackets(segment))
    .filter((segment): segment is string => Boolean(segment))
}

export function normalizeAttachments(attachments: ParsedAttachment[]): NormalizedAttachment[] {
  const out: NormalizedAttachment[] = []
  let totalBytes = 0
  for (const att of attachments) {
    if (!att.content) continue
    const byteLength = att.content.byteLength
    if (byteLength > EMAIL_MAX_ATTACHMENT_BYTES) {
      logger.warn('dropping oversized inbound attachment', { fileName: att.filename ?? 'attachment', bytes: byteLength, maxBytes: EMAIL_MAX_ATTACHMENT_BYTES })
      continue
    }
    if (totalBytes + byteLength > TOTAL_INBOUND_ATTACHMENTS_MAX_BYTES) {
      logger.warn('aggregate inbound attachment size exceeded; dropping remaining attachments', { maxBytes: TOTAL_INBOUND_ATTACHMENTS_MAX_BYTES })
      break
    }
    totalBytes += byteLength
    const base64 = Buffer.isBuffer(att.content)
      ? att.content.toString('base64')
      : Buffer.from(att.content).toString('base64')
    out.push({
      url: `data:${att.contentType ?? 'application/octet-stream'};base64,${base64}`,
      mimeType: att.contentType ?? 'application/octet-stream',
      fileName: att.filename ?? 'attachment',
      fileSize: att.size,
      inline: Boolean(att.contentDisposition && /inline/i.test(att.contentDisposition)) || Boolean(att.cid),
    })
  }
  return out
}

function stringifyHeaderValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ')
  if (value instanceof Date) return value.toISOString()
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return undefined
    }
  }
  if (value === undefined || value === null) return undefined
  return String(value)
}

/**
 * Flatten parsed MIME headers to a `Record<string, string>`.
 *
 * mailparser returns `headers` as a `Map<string, unknown>`. `Object.entries` on
 * a Map yields an empty array (Maps have no enumerable own properties), so we
 * iterate Map entries directly, with a Record fallback for test fakes.
 */
export function extractHeaders(headers: ParsedMail['headers']): Record<string, string> {
  if (!headers) return {}
  const out: Record<string, string> = {}
  if (headers instanceof Map) {
    for (const [key, value] of headers.entries()) {
      const stringified = stringifyHeaderValue(value)
      if (stringified !== undefined) out[String(key)] = stringified
    }
    return out
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    const stringified = stringifyHeaderValue(value)
    if (stringified !== undefined) out[key] = stringified
  }
  return out
}

export interface NormalizeMimeInboundOptions {
  /**
   * The parsed MIME message. Providers parse with their own `mailparser`
   * dependency (Gmail/IMAP) and pass the result here, so the hub stays free of a
   * MIME-parser dependency while still owning the normalization logic.
   */
  parsed: ParsedMail
  /** External identifier of the receiving channel (typically the account's email). */
  accountIdentifier: string
  /** Deterministic id used when the MIME message carries no `Message-ID` header. */
  fallbackMessageId: string
  /** Compute the conversation grouping id from the resolved message id + references. */
  resolveConversationId: (context: { messageId: string; references: string[] }) => string
  /**
   * When the provider received the message (Gmail `internalDate`, IMAP
   * `INTERNALDATE`). Preferred over the MIME `Date` header for the message
   * timestamp: the header is written by the sender's client and can be forged
   * or skewed, and since #6095 the timestamp also dates the platform message
   * and the CRM interaction, so a bad header would pin a message in the future
   * or hide it in the past.
   */
  receivedAt?: Date
  /**
   * Fallback timestamp when neither `receivedAt` nor a usable Date header is
   * available.
   */
  fallbackDate?: Date | null
  /** Provider-specific fields merged into `channelMetadata`. */
  channelMetadata?: (parsed: ParsedMail) => Record<string, unknown>
  /** Provider-specific fields merged into `channelPayload`. */
  channelPayload?: (parsed: ParsedMail) => Record<string, unknown>
}

function validDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * A MIME `Date` header this far ahead of the clock is treated as bogus. Clock
 * skew between real mail servers is seconds to minutes; a day of tolerance
 * keeps legitimate mail while stopping a forged header from pinning a message
 * to the top of a `sent_at`-sorted inbox for weeks.
 */
const MAX_MIME_DATE_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime())
}

/**
 * Pick the timestamp for an inbound message.
 *
 * Order: the provider's receipt time; then the sender's MIME `Date` header,
 * unless it is unparsable or more than a day in the future; then the caller's
 * fallback; unknown remains null.
 */
function resolveKnownInboundTimestamp(input: {
  receivedAt?: Date
  mimeDate?: Date
  fallbackDate?: Date | null
  now?: Date
}): Date | null {
  if (isValidDate(input.receivedAt)) return input.receivedAt
  const now = input.now ?? new Date()
  if (isValidDate(input.mimeDate) && input.mimeDate.getTime() <= now.getTime() + MAX_MIME_DATE_FUTURE_SKEW_MS) {
    return input.mimeDate
  }
  if (isValidDate(input.fallbackDate)) return input.fallbackDate
  return null
}

export function resolveInboundTimestamp(input: {
  receivedAt?: Date
  mimeDate?: Date
  fallbackDate?: Date | null
  now?: Date
}): Date {
  return resolveKnownInboundTimestamp(input) ?? input.now ?? new Date()
}

/**
 * Build the hub's canonical `NormalizedInboundMessage` from a parsed MIME
 * message. Providers supply the bits that genuinely differ (message-id
 * fallback, conversation grouping, extra metadata) and inherit the shared
 * threading / attachment / header logic.
 */
export function normalizeMimeInbound(options: NormalizeMimeInboundOptions): NormalizedInboundMessage {
  const { parsed } = options
  const providerTimestamp = validDate(options.receivedAt) ?? validDate(options.fallbackDate)

  const messageId = stripBrackets(parsed.messageId) ?? options.fallbackMessageId
  const inReplyTo = stripBrackets(parsed.inReplyTo)
  const references = parseReferences(parsed.references)
  const conversationId = options.resolveConversationId({ messageId, references })

  const from = parsed.from?.value?.[0]
  const subject = parsed.subject?.trim() || undefined
  const bodyHtml = parsed.html && typeof parsed.html === 'string' ? parsed.html : undefined
  const bodyText = typeof parsed.text === 'string' ? parsed.text : undefined
  const body = bodyHtml ?? bodyText ?? ''
  const bodyFormat: 'text' | 'html' = bodyHtml ? 'html' : 'text'

  const attachments = normalizeAttachments(parsed.attachments ?? [])

  const channelMetadata: Record<string, unknown> = {
    ...(options.channelMetadata?.(parsed) ?? {}),
    messageId,
    inReplyTo: inReplyTo ?? null,
    references,
    headers: extractHeaders(parsed.headers),
  }

  const channelPayload: Record<string, unknown> = {
    subject,
    from: from ? { address: from.address, name: from.name } : null,
    to: parsed.to?.value ?? [],
    cc: parsed.cc?.value ?? [],
    bcc: parsed.bcc?.value ?? [],
    html: bodyHtml ?? null,
    text: bodyText ?? null,
    messageId,
    ...(options.channelPayload?.(parsed) ?? {}),
  }

  return {
    externalMessageId: messageId,
    externalConversationId: conversationId,
    senderIdentifier: from?.address?.trim() || options.accountIdentifier,
    senderDisplayName: from?.name?.trim() || undefined,
    subject,
    body,
    bodyFormat,
    attachments,
    timestamp: resolveKnownInboundTimestamp({
      receivedAt: options.receivedAt,
      mimeDate: parsed.date ? new Date(parsed.date) : undefined,
      fallbackDate: options.fallbackDate,
    }),
    providerTimestamp,
    replyToExternalId: inReplyTo ?? undefined,
    channelPayload,
    channelContentType: 'email/mime',
    channelMetadata,
  }
}

// ── Provider sync cursor helpers ──────────────────────────────

/** Encode a provider channel-state object into an opaque base64 sync cursor. */
export function encodeCursor(state: unknown): string {
  return Buffer.from(JSON.stringify(state)).toString('base64')
}

/** Decode a base64 sync cursor back into its object form, or `null` if malformed. */
export function decodeCursor(value: string | null | undefined): unknown {
  if (!value) return null
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf-8'))
  } catch {
    return null
  }
}
