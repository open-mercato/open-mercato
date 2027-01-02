import { isEncryptedPayloadShape, looksLikeEncryptedPayload } from './aes'

export const ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE = 'ENCRYPTED_PAYLOAD_NOT_ALLOWED'
export const ENCRYPTED_PAYLOAD_INPUT_ERROR_KEY = 'api.errors.encryptedPayloadNotAllowed'
export const ENCRYPTED_PAYLOAD_INPUT_ERROR_FALLBACK = 'Encrypted payload values are not allowed in request input'

const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH'])
const MAX_BUFFER_BYTES = 2 * 1024 * 1024
const MAX_SCAN_BYTES = 16 * 1024 * 1024
const MAX_MULTIPART_STREAM_BYTES = 128 * 1024 * 1024
const DEFAULT_ATTACHMENT_MAX_UPLOAD_MB = 25
const MULTIPART_CONTENT_LENGTH_OVERHEAD_BYTES = 1024 * 1024
const ATTACHMENT_MAX_UPLOAD_MB_ENV_KEYS = [
  'OM_ATTACHMENT_MAX_UPLOAD_MB',
  'OPENMERCATO_ATTACHMENT_MAX_UPLOAD_MB',
] as const

function resolveMultipartStreamLimitBytes(): number {
  const raw = ATTACHMENT_MAX_UPLOAD_MB_ENV_KEYS
    .map((key) => process.env[key])
    .find((value) => typeof value === 'string')
  const parsedMb = raw ? Number(raw) : NaN
  const mb = Number.isFinite(parsedMb) && parsedMb > 0 ? parsedMb : DEFAULT_ATTACHMENT_MAX_UPLOAD_MB
  return Math.floor(mb * 1024 * 1024) + MULTIPART_CONTENT_LENGTH_OVERHEAD_BYTES
}
const MIN_STREAM_OVERLAP_CHARS = 512
const MAX_STREAM_OVERLAP_CHARS = 65_536
const MAX_CIPHERTEXT_B64_SCAN_CHARS = 256 * 1024
const DEFAULT_MAX_DEPTH = 32
const DEFAULT_MAX_NODES = 20_000
const MAX_NESTED_JSON_PARSE_DEPTH = 4

const ESCAPED_SEQUENCE_REGEX = /\\u[0-9a-f]{4}|\\\/|%[0-9a-f]{2}/i
const HTTP_TOKEN_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const HTTP_QUOTED_VALUE_REGEX = /^[\t\x20-\x7e\x80-\xff]*$/

function isBase64CharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || (code >= 48 && code <= 57) // 0-9
    || code === 43 // +
    || code === 47 // /
  )
}

function isKeyIdCharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 45 // -
    || code === 46 // .
    || code === 95 // _
  )
}

function isAlphaNumCharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
  )
}

function isEncryptedEnvelopeString(value: unknown): boolean {
  if (typeof value !== 'string') return false
  if (!value.includes(':')) return false
  const candidate: unknown = value
  if (isEncryptedPayloadShape(candidate) || looksLikeEncryptedPayload(candidate)) return true
  const trimmed = value.trim()
  if (trimmed !== value && trimmed.includes(':')) {
    const trimmedCandidate: unknown = trimmed
    return isEncryptedPayloadShape(trimmedCandidate) || looksLikeEncryptedPayload(trimmedCandidate)
  }
  return false
}

function mightContainEncryptedEnvelopeInRawText(raw: string, encoding: 'json' | 'form' | 'plain'): boolean {
  if (raw.includes('==:v1') || raw.includes('==:v2') || raw.includes(':v1') || raw.includes(':v2')) return true
  if (encoding === 'json' && (raw.includes('\\u') || raw.includes('\\U'))) return true
  if (encoding === 'form' && raw.includes('%')) return true
  return false
}

/**
 * Linear O(N) zero-backtracking scan for canonical `v1` (4-segment) and `v2` (5-segment)
 * AES-GCM envelopes embedded anywhere in `text`. Anchors on `==:v` and walks backwards so
 * adversarial 2–16 MB inputs cannot trigger regex backtracking.
 */
function containsRawEnvelopeSubstring(text: string): boolean {
  let searchFrom = 0
  while (searchFrom < text.length) {
    const markerIdx = text.indexOf('==:v', searchFrom)
    if (markerIdx === -1) return false
    searchFrom = markerIdx + 4

    const versionCode = text.charCodeAt(markerIdx + 4)
    if (versionCode !== 49 && versionCode !== 50) continue // '1' or '2'
    if (markerIdx + 5 < text.length && isAlphaNumCharCode(text.charCodeAt(markerIdx + 5))) continue

    // 22 base64 chars of the 16-byte GCM tag immediately preceding '==:v'
    const tagStart = markerIdx - 22
    if (tagStart < 1 || text.charCodeAt(tagStart - 1) !== 58) continue // ':'
    let validTag = true
    for (let i = tagStart; i < markerIdx; i += 1) {
      if (!isBase64CharCode(text.charCodeAt(i))) {
        validTag = false
        break
      }
    }
    if (!validTag) continue

    // Optional base64 ciphertext before ':' (may be empty for empty plaintext, or end with '=' / '==')
    let pos = tagStart - 2
    let padCount = 0
    while (pos >= 0 && text.charCodeAt(pos) === 61 && padCount < 2) {
      pos -= 1
      padCount += 1
    }
    let ctChars = 0
    while (pos >= 0 && ctChars < MAX_CIPHERTEXT_B64_SCAN_CHARS && isBase64CharCode(text.charCodeAt(pos))) {
      pos -= 1
      ctChars += 1
    }
    if (pos < 16 || text.charCodeAt(pos) !== 58) continue // ':'

    // 16 base64 chars of the 12-byte GCM IV immediately preceding ':'
    const ivStart = pos - 16
    let validIv = true
    for (let i = ivStart; i < pos; i += 1) {
      if (!isBase64CharCode(text.charCodeAt(i))) {
        validIv = false
        break
      }
    }
    if (!validIv) continue

    if (versionCode === 49) {
      return true
    }

    // v2 requires '<keyId>:' immediately before the 16-char IV (1..32 keyId chars)
    if (ivStart < 2 || text.charCodeAt(ivStart - 1) !== 58) continue
    let keyLen = 0
    let k = ivStart - 2
    while (k >= 0 && keyLen <= 32 && isKeyIdCharCode(text.charCodeAt(k))) {
      k -= 1
      keyLen += 1
    }
    if (keyLen >= 1 && keyLen <= 32) {
      return true
    }
  }
  return false
}

function decodeCommonEscapesForScan(windowText: string): string {
  let decoded = windowText
  if (decoded.includes('\\/')) {
    decoded = decoded.replace(/\\\//g, '/')
  }
  if (decoded.includes('\\u') || decoded.includes('\\U')) {
    decoded = decoded.replace(/\\u([0-9a-fA-F]{4})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
  }
  if (decoded.includes('%')) {
    decoded = decoded.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
  }
  return decoded
}

function containsRawOrEscapedEnvelope(text: string): boolean {
  if (containsRawEnvelopeSubstring(text)) return true
  if (ESCAPED_SEQUENCE_REGEX.test(text)) {
    return containsRawEnvelopeSubstring(decodeCommonEscapesForScan(text))
  }
  return false
}

function computeNextOverlapTail(windowText: string): string {
  if (windowText.length <= MIN_STREAM_OVERLAP_CHARS) return windowText
  // Keep up to MAX_STREAM_OVERLAP_CHARS if we are currently inside an unbroken envelope-like token
  // (e.g. a multi-KB ciphertext spanning chunk boundaries); otherwise keep MIN_STREAM_OVERLAP_CHARS.
  const scanStart = Math.max(0, windowText.length - MAX_STREAM_OVERLAP_CHARS)
  let delimiterIdx = -1
  for (let i = windowText.length - 1; i >= scanStart; i -= 1) {
    const c = windowText.charCodeAt(i)
    if (c === 34 || c === 39 || c === 10 || c === 13 || c === 32 || c === 9 || c === 44 || c === 123 || c === 125 || c === 91 || c === 93 || c === 38) {
      delimiterIdx = i
      break
    }
  }
  const tokenTailStart = delimiterIdx === -1 ? scanStart : delimiterIdx
  const desiredStart = Math.min(tokenTailStart, windowText.length - MIN_STREAM_OVERLAP_CHARS)
  return windowText.slice(Math.max(scanStart, desiredStart))
}

/**
 * Recursively checks whether a parsed request payload contains any string matching
 * an Open Mercato encrypted envelope (`v1` or `v2`), including trimmed and nested
 * JSON-stringified variants.
 *
 * Used at HTTP write boundaries to stop ciphertext replay (e.g. copying a legacy
 * `v1` ciphertext from a DB backup into an attacker-controlled record to read it
 * back in cleartext; issue #14953).
 */
export function containsEncryptedPayloadShape(
  value: unknown,
  options?: { maxDepth?: number; maxNodes?: number },
): boolean {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxNodes = options?.maxNodes ?? DEFAULT_MAX_NODES
  const seen = new WeakSet<object>()
  let visited = 0
  let budgetExceeded = false

  const visit = (node: unknown, depth: number, jsonParseDepth: number): boolean => {
    if (node === null || node === undefined) return false
    if (typeof node === 'string') {
      if (isEncryptedEnvelopeString(node) || containsRawEnvelopeSubstring(node)) return true
      if (jsonParseDepth < MAX_NESTED_JSON_PARSE_DEPTH && mightContainEncryptedEnvelopeInRawText(node, 'json')) {
        const trimmed = node.trim()
        if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
          try {
            return visit(JSON.parse(trimmed), depth + 1, jsonParseDepth + 1)
          } catch {
            // Fall through when string is not valid JSON.
          }
        }
      }
      return false
    }
    if (typeof node !== 'object') return false
    if (depth > maxDepth || visited >= maxNodes) {
      budgetExceeded = true
      return false
    }
    if (seen.has(node)) return false
    seen.add(node)
    visited += 1

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (visit(node[i], depth + 1, jsonParseDepth)) return true
      }
      return false
    }

    if (node instanceof Map) {
      for (const entry of node.values()) {
        if (visit(entry, depth + 1, jsonParseDepth)) return true
      }
      return false
    }

    if (node instanceof Set) {
      for (const entry of node.values()) {
        if (visit(entry, depth + 1, jsonParseDepth)) return true
      }
      return false
    }

    const record = node as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (visit(record[key], depth + 1, jsonParseDepth)) return true
    }
    return false
  }

  if (visit(value, 0, 0)) return true
  if (budgetExceeded) {
    try {
      const serialized = JSON.stringify(value)
      if (typeof serialized === 'string' && containsRawEnvelopeSubstring(serialized)) return true
    } catch {
      // Fail closed if the object exceeded traversal budget and could not be serialized for raw scanning.
      return true
    }
  }
  return false
}

function normalizeContentType(request: Request): string {
  const raw = request.headers.get('content-type')
  if (!raw) return ''
  return raw.split(';')[0]?.trim().toLowerCase() ?? ''
}

function looksLikeBinaryPrefix(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false
  // PNG, JPEG, GIF, PDF, ZIP/DOCX/XLSX, GZIP, WASM, WebP/RIFF, MP4/ftyp, MP3/ID3, OGG, FLAC, BMP, TIFF
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return true
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return true
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) return true
    if (bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) return true
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return true // RIFF/WEBP/WAV
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return true // OggS
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return true // fLaC
    if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
      || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)) return true // TIFF
  }
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return true // MP4/MOV ftyp
  }
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true // ID3 MP3
  if (bytes.length >= 14
    && bytes[0] === 0x42 && bytes[1] === 0x4d
    && bytes[6] === 0x00 && bytes[7] === 0x00 && bytes[8] === 0x00 && bytes[9] === 0x00) {
    return true // BMP (magic + 4 reserved zero bytes)
  }
  if (bytes.length >= 2) {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) return true // GZIP
    if (bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2)) return true // MP3 frame sync
  }
  const checkLen = Math.min(bytes.length, 64)
  let nonTextControls = 0
  for (let i = 0; i < checkLen; i += 1) {
    const b = bytes[i]!
    if (b === 0x00) return true
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      nonTextControls += 1
    }
  }
  return checkLen >= 16 && nonTextControls / checkLen > 0.15
}

type BoundedReadResult = {
  matchedStreamingEnvelope: boolean
  bufferedText: string | null
  truncated: boolean
  skippedBinary: boolean
}

async function readBoundedBodyAndScan(
  request: Request,
  options: { allowBinarySniffSkip: boolean },
): Promise<BoundedReadResult> {
  const clone = request.clone()
  const stream = clone.body
  if (!stream) {
    return { matchedStreamingEnvelope: false, bufferedText: '', truncated: false, skippedBinary: false }
  }
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  const bufferedChunks: string[] = []
  let bufferedBytes = 0
  let scannedBytes = 0
  let truncated = false
  let overlapTail = ''
  let firstChunk = true

  try {
    while (scannedBytes < MAX_SCAN_BYTES) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      if (firstChunk) {
        firstChunk = false
        if (options.allowBinarySniffSkip && looksLikeBinaryPrefix(value)) {
          void reader.cancel().catch(() => {})
          return { matchedStreamingEnvelope: false, bufferedText: null, truncated: false, skippedBinary: true }
        }
      }

      const remainingScan = MAX_SCAN_BYTES - scannedBytes
      const slice = value.byteLength > remainingScan ? value.subarray(0, remainingScan) : value
      scannedBytes += slice.byteLength

      const chunkText = decoder.decode(slice, { stream: true })
      const windowText = overlapTail + chunkText
      if (containsRawOrEscapedEnvelope(windowText)) {
        void reader.cancel().catch(() => {})
        return { matchedStreamingEnvelope: true, bufferedText: null, truncated: false, skippedBinary: false }
      }
      overlapTail = computeNextOverlapTail(windowText)

      if (!truncated) {
        if (bufferedBytes + slice.byteLength <= MAX_BUFFER_BYTES) {
          bufferedChunks.push(chunkText)
          bufferedBytes += slice.byteLength
        } else {
          truncated = true
          bufferedChunks.length = 0
        }
      }
    }

    const tail = decoder.decode()
    if (tail) {
      if (containsRawOrEscapedEnvelope(overlapTail + tail)) {
        return { matchedStreamingEnvelope: true, bufferedText: null, truncated: false, skippedBinary: false }
      }
      if (!truncated) bufferedChunks.push(tail)
    }

    if (scannedBytes >= MAX_SCAN_BYTES) {
      void reader.cancel().catch(() => {})
      truncated = true
    }

    return {
      matchedStreamingEnvelope: false,
      bufferedText: truncated ? null : bufferedChunks.join(''),
      truncated,
      skippedBinary: false,
    }
  } finally {
    reader.releaseLock()
  }
}

function inspectTextAsJsonOrEnvelope(text: string): boolean {
  if (containsRawEnvelopeSubstring(text)) return true
  if (!mightContainEncryptedEnvelopeInRawText(text, 'json')) return false
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      return containsEncryptedPayloadShape(JSON.parse(trimmed))
    } catch {
      return isEncryptedEnvelopeString(text)
    }
  }
  return isEncryptedEnvelopeString(text)
}

function inspectStringField(value: string): boolean {
  if (isEncryptedEnvelopeString(value) || containsRawOrEscapedEnvelope(value)) return true
  const trimmed = value.trim()
  if ((trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) && inspectTextAsJsonOrEnvelope(trimmed)) {
    return true
  }
  return false
}

/**
 * Parses `multipart/form-data` `boundary` parameter following WHATWG MIME Sniffing §4.4
 * (matching Node/Undici's Fetch `Request.prototype.formData()` parser):
 * - Enters HTTP quoted-string mode only when `"` immediately follows `=`.
 * - Preserves interior whitespace inside quotes, handles `\` escapes, terminates on unescaped
 *   `"` or EOF, and ignores trailing junk up to the next `;`.
 * - Ignores empty unquoted values (`boundary=`) so a later `boundary=real` still applies;
 *   preserves first recorded value otherwise.
 */
function extractMultipartBoundary(contentTypeHeader: string | null): string | null {
  if (!contentTypeHeader) return null
  const firstSemi = contentTypeHeader.indexOf(';')
  if (firstSemi === -1) return null

  let pos = firstSemi + 1
  const len = contentTypeHeader.length
  let recordedBoundary: string | undefined

  while (pos < len) {
    while (pos < len && (contentTypeHeader[pos] === ' ' || contentTypeHeader[pos] === '\t' || contentTypeHeader[pos] === ';')) {
      pos += 1
    }
    if (pos >= len) break

    const nameStart = pos
    while (pos < len && contentTypeHeader[pos] !== '=' && contentTypeHeader[pos] !== ';') {
      pos += 1
    }
    const name = contentTypeHeader.slice(nameStart, pos).toLowerCase()

    if (pos >= len || contentTypeHeader[pos] === ';') {
      pos += 1
      continue
    }
    // Skip '='
    pos += 1

    let value: string
    let wasQuoted = false
    if (pos < len && contentTypeHeader[pos] === '"') {
      wasQuoted = true
      pos += 1
      let collected = ''
      while (pos < len) {
        const ch = contentTypeHeader[pos]!
        if (ch === '\\') {
          pos += 1
          if (pos < len) {
            collected += contentTypeHeader[pos]!
            pos += 1
          } else {
            collected += '\\'
          }
          continue
        }
        if (ch === '"') {
          pos += 1
          break
        }
        collected += ch
        pos += 1
      }
      value = collected
      // Discard any trailing characters until the next ';'
      while (pos < len && contentTypeHeader[pos] !== ';') {
        pos += 1
      }
    } else {
      const valueStart = pos
      while (pos < len && contentTypeHeader[pos] !== ';') {
        pos += 1
      }
      // Trim trailing HTTP whitespace (SP / HTAB)
      value = contentTypeHeader.slice(valueStart, pos).replace(/[ \t]+$/, '')
    }
    if (pos < len && contentTypeHeader[pos] === ';') pos += 1

    if (!wasQuoted && value.length === 0) continue
    if (!HTTP_TOKEN_NAME_REGEX.test(name) || !HTTP_QUOTED_VALUE_REGEX.test(value)) continue
    if (name === 'boundary' && recordedBoundary === undefined) {
      recordedBoundary = value
    }
  }

  return recordedBoundary !== undefined && recordedBoundary.length > 0 ? recordedBoundary : null
}

/**
 * Checks whether a multipart part header block declares a file upload according to
 * Node/Undici HTML FormData parsing:
 * - Fails closed (`false`, scan as text) if there is not exactly one `Content-Disposition` header.
 * - Only enters quoted-string mode immediately after `=` and does NOT treat `\` as escaping `"`
 *   (matching Undici's FormData parser).
 */
function isMultipartFilePart(headerBlock: string): boolean {
  const lines = headerBlock.split(/\r?\n/)

  let dispositionValue: string | null = null
  let dispositionCount = 0
  for (const line of lines) {
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    if (line.slice(0, colonIdx).trim().toLowerCase() !== 'content-disposition') continue
    dispositionCount += 1
    dispositionValue = line.slice(colonIdx + 1)
  }
  // Fail closed when Content-Disposition is missing or duplicated
  if (dispositionCount !== 1 || dispositionValue === null) return false

  const firstSemi = dispositionValue.indexOf(';')
  if (firstSemi === -1) return false

  let pos = firstSemi + 1
  const len = dispositionValue.length
  while (pos < len) {
    while (pos < len && (dispositionValue[pos] === ' ' || dispositionValue[pos] === '\t' || dispositionValue[pos] === ';')) {
      pos += 1
    }
    if (pos >= len) break

    const nameStart = pos
    while (pos < len && dispositionValue[pos] !== '=' && dispositionValue[pos] !== ';') {
      pos += 1
    }
    const paramName = dispositionValue.slice(nameStart, pos).trim().toLowerCase()
    if (pos >= len || dispositionValue[pos] === ';') {
      pos += 1
      continue
    }
    // Skip '=' and any following SP/HTAB before checking for quoted-string (matches Undici FormData)
    pos += 1
    while (pos < len && (dispositionValue[pos] === ' ' || dispositionValue[pos] === '\t')) {
      pos += 1
    }

    if (pos < len && dispositionValue[pos] === '"') {
      pos += 1
      // HTML FormData / Undici does NOT treat backslash as escaping quotes
      while (pos < len && dispositionValue[pos] !== '"') {
        pos += 1
      }
      if (pos < len && dispositionValue[pos] === '"') pos += 1
      while (pos < len && dispositionValue[pos] !== ';') {
        pos += 1
      }
    } else {
      while (pos < len && dispositionValue[pos] !== ';') {
        pos += 1
      }
    }
    if (pos < len && dispositionValue[pos] === ';') pos += 1

    if (paramName === 'filename' || paramName === 'filename*') {
      return true
    }
  }
  return false
}

/**
 * Finds the next RFC 2046 multipart boundary delimiter in `buf` at a valid line-start position:
 * byte 0 of the stream (when `allowAtZero` is true) or immediately after `\n` (covering both
 * `\r\n` and `\n`), followed by `\r\n`, `\n`, `--`, or (at EOF) end-of-buffer.
 *
 * Returns `{ index, endIndex, isClosing }` when a complete delimiter is found, `'need-more'`
 * when a candidate prefix at the tail of `buf` could complete on the next chunk, or `null`.
 */
function findMultipartBoundary(
  buf: string,
  delimiter: string,
  allowAtZero: boolean,
  finalChunk: boolean,
): { index: number; endIndex: number; isClosing: boolean } | 'need-more' | null {
  let searchFrom = 0
  while (searchFrom <= buf.length) {
    const idx = buf.indexOf(delimiter, searchFrom)
    if (idx === -1) return null
    const validStart = (idx === 0 && allowAtZero) || (idx > 0 && buf[idx - 1] === '\n')
    if (!validStart) {
      searchFrom = idx + 1
      continue
    }
    const afterIdx = idx + delimiter.length
    const remaining = buf.length - afterIdx
    if (remaining === 0) {
      return finalChunk ? { index: idx, endIndex: afterIdx, isClosing: false } : 'need-more'
    }
    const ch0 = buf[afterIdx]
    if (ch0 === '\n') {
      return { index: idx, endIndex: afterIdx + 1, isClosing: false }
    }
    if (ch0 === '\r') {
      if (remaining === 1) return finalChunk ? { index: idx, endIndex: afterIdx + 1, isClosing: false } : 'need-more'
      if (buf[afterIdx + 1] === '\n') {
        return { index: idx, endIndex: afterIdx + 2, isClosing: false }
      }
      searchFrom = idx + 1
      continue
    }
    if (ch0 === '-') {
      if (remaining === 1) return finalChunk ? null : 'need-more'
      if (buf[afterIdx + 1] === '-') {
        let endIdx = afterIdx + 2
        if (endIdx < buf.length && buf[endIdx] === '\r') {
          if (endIdx + 1 < buf.length && buf[endIdx + 1] === '\n') endIdx += 2
          else if (!finalChunk && endIdx + 1 === buf.length) return 'need-more'
        } else if (endIdx < buf.length && buf[endIdx] === '\n') {
          endIdx += 1
        }
        return { index: idx, endIndex: endIdx, isClosing: true }
      }
      searchFrom = idx + 1
      continue
    }
    searchFrom = idx + 1
  }
  return null
}

/**
 * Streaming multipart/form-data scanner: parses MIME part boundaries incrementally across
 * chunks, skips file upload bodies (`filename=...`) in O(1) memory, and inspects preamble,
 * epilogue, and all non-file text form fields (preventing boundary-spoofed JSON smuggling and
 * keeping large multipart streams cleanly drained to EOF so keep-alive sockets never stall on 413).
 */
async function scanMultipartStream(request: Request, boundary: string): Promise<boolean> {
  const clone = request.clone()
  const stream = clone.body
  if (!stream) return false

  const delimiter = `--${boundary}`
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let scannedBytes = 0
  let scannedNonFileBytes = 0
  let atStreamStart = true
  let buffer = ''
  let state: 'preamble' | 'headers' | 'text-body' | 'file-body' | 'epilogue' = 'preamble'
  const isInFileBody = (): boolean => state === 'file-body'
  let textOverlap = ''

  const scanNonFileSegment = (segment: string, finalPartChunk: boolean): boolean => {
    if (!segment && (!finalPartChunk || !textOverlap)) return false
    const combined = textOverlap + segment
    if (finalPartChunk) {
      textOverlap = ''
      return inspectStringField(combined)
    }
    if (containsRawOrEscapedEnvelope(combined)) return true
    textOverlap = computeNextOverlapTail(combined)
    return false
  }

  const processBuffer = (finalChunk: boolean): boolean => {
    while (buffer.length > 0 || finalChunk) {
      if (state === 'epilogue') {
        if (buffer.length > 0) {
          scannedNonFileBytes += buffer.length
          const chunk = buffer
          buffer = ''
          if (scanNonFileSegment(chunk, finalChunk)) return true
        } else if (finalChunk) {
          if (scanNonFileSegment('', true)) return true
        }
        return false
      }

      if (state === 'preamble') {
        const match = findMultipartBoundary(buffer, delimiter, atStreamStart, finalChunk)
        if (match === 'need-more') return false
        if (match === null) {
          const keepLen = finalChunk ? 0 : delimiter.length + 6
          if (buffer.length <= keepLen) {
            if (finalChunk) {
              const tail = buffer
              buffer = ''
              atStreamStart = false
              scannedNonFileBytes += tail.length
              if (scanNonFileSegment(tail, true)) return true
            }
            return false
          }
          const safeSegment = keepLen > 0 ? buffer.slice(0, buffer.length - keepLen) : buffer
          buffer = keepLen > 0 ? buffer.slice(buffer.length - keepLen) : ''
          atStreamStart = false
          scannedNonFileBytes += safeSegment.length
          if (scanNonFileSegment(safeSegment, finalChunk)) return true
          return false
        }
        const preambleChunk = buffer.slice(0, match.index)
        scannedNonFileBytes += preambleChunk.length
        if (scanNonFileSegment(preambleChunk, true)) return true
        buffer = buffer.slice(match.endIndex)
        atStreamStart = false
        textOverlap = ''
        state = match.isClosing ? 'epilogue' : 'headers'
        if (buffer.length === 0 && !finalChunk) return false
        continue
      }

      if (state === 'headers') {
        const crlfIdx = buffer.indexOf('\r\n\r\n')
        const lfIdx = buffer.indexOf('\n\n')
        const sepIdx = crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx) ? crlfIdx : lfIdx
        if (sepIdx === -1) {
          if (buffer.length > 64 * 1024) {
            // Fail closed on oversized part header: scan remaining bytes as text rather than skipping
            state = 'text-body'
            continue
          }
          if (finalChunk) {
            const tail = buffer
            buffer = ''
            scannedNonFileBytes += tail.length
            if (scanNonFileSegment(tail, true)) return true
          }
          return false
        }
        const sepLen = sepIdx === crlfIdx ? 4 : 2
        const headerBlock = buffer.slice(0, sepIdx)
        buffer = buffer.slice(sepIdx + sepLen)
        textOverlap = ''
        state = isMultipartFilePart(headerBlock) ? 'file-body' : 'text-body'
        if (buffer.length === 0 && !finalChunk) return false
        continue
      }

      // In 'text-body' or 'file-body': locate next line-anchored boundary delimiter
      const match = findMultipartBoundary(buffer, delimiter, false, finalChunk)
      if (match === 'need-more') return false
      if (match !== null) {
        if (state === 'text-body') {
          let partChunk = buffer.slice(0, match.index)
          if (partChunk.endsWith('\r\n')) partChunk = partChunk.slice(0, -2)
          else if (partChunk.endsWith('\n')) partChunk = partChunk.slice(0, -1)
          scannedNonFileBytes += partChunk.length
          if (scanNonFileSegment(partChunk, true)) return true
        }
        buffer = buffer.slice(match.endIndex)
        textOverlap = ''
        state = match.isClosing ? 'epilogue' : 'headers'
        if (buffer.length === 0 && !finalChunk) return false
        continue
      }

      // No boundary yet in current buffer
      const keepLen = finalChunk ? 0 : delimiter.length + 6
      if (buffer.length <= keepLen) {
        if (finalChunk) {
          const tail = buffer
          buffer = ''
          if (state === 'text-body') {
            scannedNonFileBytes += tail.length
            if (scanNonFileSegment(tail, true)) return true
          }
        }
        return false
      }
      const safeSegment = keepLen > 0 ? buffer.slice(0, buffer.length - keepLen) : buffer
      buffer = keepLen > 0 ? buffer.slice(buffer.length - keepLen) : ''
      if (state === 'text-body') {
        scannedNonFileBytes += safeSegment.length
        if (scanNonFileSegment(safeSegment, finalChunk)) return true
      }
      return false
    }
    return false
  }

  const hasContentLength = request.headers.get('content-length') !== null
  const chunkedFileCeiling = resolveMultipartStreamLimitBytes()
  const maxTotalStreamBytes = Math.max(MAX_MULTIPART_STREAM_BYTES, chunkedFileCeiling + MAX_SCAN_BYTES)
  let stoppedEarly = false

  try {
    while (scannedBytes < maxTotalStreamBytes) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      const remaining = maxTotalStreamBytes - scannedBytes
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
      scannedBytes += slice.byteLength
      buffer += decoder.decode(slice, { stream: true })
      if (processBuffer(false)) {
        void reader.cancel().catch(() => {})
        return true
      }
      // For chunked uploads without Content-Length (which may hold the stream open past the
      // upload limit waiting for a streaming 413 response), yield control to the route handler
      // as soon as a file part passes the configured multipart upload ceiling.
      if (!hasContentLength && isInFileBody() && scannedBytes > chunkedFileCeiling) {
        stoppedEarly = true
        break
      }
      // If a huge non-file stream (e.g. spoofed JSON padded past 16 MiB) exceeds MAX_SCAN_BYTES
      // without encountering a valid multipart file part, fail-safe cap protects CPU.
      if (!isInFileBody() && scannedNonFileBytes >= MAX_SCAN_BYTES) {
        stoppedEarly = true
        break
      }
    }
    const tail = decoder.decode()
    if (tail) buffer += tail
    if (processBuffer(true)) {
      void reader.cancel().catch(() => {})
      return true
    }
    if (stoppedEarly || scannedBytes >= maxTotalStreamBytes) {
      void reader.cancel().catch(() => {})
    }
    return false
  } finally {
    reader.releaseLock()
  }
}

/**
 * Inspects a mutating HTTP request (`POST`, `PUT`, `PATCH`) via a bounded clone stream to
 * reject attacker-supplied encrypted envelopes (`v1` or `v2`) before they reach route
 * handlers, commands, or ORM persistence (issue #14953).
 *
 * Non-mutating methods, empty bodies, and verified binary uploads are skipped without unbounded buffering.
 */
export async function inspectRequestForEncryptedPayload(
  request: Request,
  method: string | undefined,
): Promise<boolean> {
  if (!method || !MUTATING_HTTP_METHODS.has(method.toUpperCase())) return false
  if (request.body === null) return false

  const contentType = normalizeContentType(request)

  if (contentType === 'multipart/form-data') {
    const boundary = extractMultipartBoundary(request.headers.get('content-type'))
    try {
      if (boundary) {
        return await scanMultipartStream(request, boundary)
      }
      const result = await readBoundedBodyAndScan(request, { allowBinarySniffSkip: false })
      if (result.matchedStreamingEnvelope) return true
      if (result.skippedBinary || !result.bufferedText) return false
      return inspectStringField(result.bufferedText)
    } catch {
      return false
    }
  }

  if (contentType === 'application/x-www-form-urlencoded') {
    try {
      const result = await readBoundedBodyAndScan(request, { allowBinarySniffSkip: false })
      if (result.matchedStreamingEnvelope) return true
      const text = result.bufferedText
      if (!text || !mightContainEncryptedEnvelopeInRawText(text, 'form')) return false
      const params = new URLSearchParams(text)
      for (const value of params.values()) {
        if (inspectStringField(value)) return true
      }
      return false
    } catch {
      return false
    }
  }

  const knownTextOrJson =
    contentType === ''
    || contentType === 'application/json'
    || contentType.startsWith('text/')
    || contentType.endsWith('+json')

  try {
    const result = await readBoundedBodyAndScan(request, {
      allowBinarySniffSkip: !knownTextOrJson,
    })
    if (result.matchedStreamingEnvelope) return true
    if (result.skippedBinary || !result.bufferedText) return false
    return inspectTextAsJsonOrEnvelope(result.bufferedText)
  } catch {
    return false
  }
}
