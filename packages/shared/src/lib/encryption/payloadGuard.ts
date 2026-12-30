import { isEncryptedPayloadShape, looksLikeEncryptedPayload } from './aes'

export const ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE = 'ENCRYPTED_PAYLOAD_NOT_ALLOWED'
export const ENCRYPTED_PAYLOAD_INPUT_ERROR_KEY = 'api.errors.encryptedPayloadNotAllowed'
export const ENCRYPTED_PAYLOAD_INPUT_ERROR_FALLBACK = 'Encrypted payload values are not allowed in request input'

const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH'])
const MAX_BUFFER_BYTES = 2 * 1024 * 1024
const MAX_SCAN_BYTES = 16 * 1024 * 1024
const STREAM_OVERLAP_CHARS = 512
const DEFAULT_MAX_DEPTH = 32
const DEFAULT_MAX_NODES = 20_000
const MAX_NESTED_JSON_PARSE_DEPTH = 4

// Canonical AES-GCM v1 (4-segment) and v2 (5-segment) envelope pattern used for linear
// raw-text and streaming chunk scanning so padding/node-budget exhaustion or >2MB payloads
// cannot smuggle a copied ciphertext past HTTP write boundaries (#14953).
const ENVELOPE_SUBSTRING_REGEX =
  /(?:[A-Za-z0-9._-]{1,32}:)?[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]*={0,2}:[A-Za-z0-9+/]{22}==:v[12](?![A-Za-z0-9])/

const BINARY_CONTENT_TYPE_PREFIXES = ['image/', 'video/', 'audio/']
const BINARY_CONTENT_TYPES = new Set([
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/wasm',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
])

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

function containsRawEnvelopeSubstring(text: string): boolean {
  if (!text.includes('==:v')) return false
  return ENVELOPE_SUBSTRING_REGEX.test(text)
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
      // Unserializable object; fail closed only if raw-envelope scan above couldn't run.
    }
  }
  return false
}

function normalizeContentType(request: Request): string {
  const raw = request.headers.get('content-type')
  if (!raw) return ''
  return raw.split(';')[0]?.trim().toLowerCase() ?? ''
}

function isDefinitelyBinaryContentType(contentType: string): boolean {
  if (!contentType) return false
  if (BINARY_CONTENT_TYPES.has(contentType)) return true
  return BINARY_CONTENT_TYPE_PREFIXES.some((prefix) => contentType.startsWith(prefix))
}

function looksLikeBinaryPrefix(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false
  // PNG, JPEG, GIF, PDF, ZIP/DOCX/XLSX, GZIP, WASM
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return true
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return true
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) return true
    if (bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) return true
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return true
  const checkLen = Math.min(bytes.length, 64)
  for (let i = 0; i < checkLen; i += 1) {
    if (bytes[i] === 0x00) return true
  }
  return false
}

type BoundedReadResult = {
  matchedStreamingEnvelope: boolean
  bufferedText: string | null
  truncated: boolean
  skippedBinary: boolean
}

async function readBoundedBodyAndScan(
  request: Request,
  options: { allowBinarySniffSkip: boolean; scanMultipartSkippingFiles?: boolean },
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
      if (!options.scanMultipartSkippingFiles && containsRawEnvelopeSubstring(windowText)) {
        void reader.cancel().catch(() => {})
        return { matchedStreamingEnvelope: true, bufferedText: null, truncated: false, skippedBinary: false }
      }
      overlapTail = windowText.length > STREAM_OVERLAP_CHARS
        ? windowText.slice(windowText.length - STREAM_OVERLAP_CHARS)
        : windowText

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
      if (!options.scanMultipartSkippingFiles && containsRawEnvelopeSubstring(overlapTail + tail)) {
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
  if (isEncryptedEnvelopeString(value) || containsRawEnvelopeSubstring(value)) return true
  const trimmed = value.trim()
  if ((trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) && inspectTextAsJsonOrEnvelope(trimmed)) {
    return true
  }
  return false
}

function extractMultipartBoundary(contentTypeHeader: string | null): string | null {
  if (!contentTypeHeader) return null
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader)
  return (match?.[1] ?? match?.[2] ?? '').trim() || null
}

function inspectMultipartRawText(raw: string, boundary: string): boolean {
  const delimiter = `--${boundary}`
  const parts = raw.split(delimiter)
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]
    if (!part || part.startsWith('--')) continue
    const sepIndex = part.indexOf('\r\n\r\n')
    const altSepIndex = sepIndex === -1 ? part.indexOf('\n\n') : -1
    const headerEnd = sepIndex !== -1 ? sepIndex : altSepIndex
    if (headerEnd === -1) continue
    const sepLen = sepIndex !== -1 ? 4 : 2
    const headerBlock = part.slice(0, headerEnd)
    // Skip file uploads (parts declaring filename=); inspect only text form fields.
    if (/;\s*filename\s*=/i.test(headerBlock)) continue
    let body = part.slice(headerEnd + sepLen)
    if (body.endsWith('\r\n')) body = body.slice(0, -2)
    else if (body.endsWith('\n')) body = body.slice(0, -1)
    if (inspectStringField(body)) return true
  }
  return false
}

/**
 * Inspects a mutating HTTP request (`POST`, `PUT`, `PATCH`) via a bounded clone stream to
 * reject attacker-supplied encrypted envelopes (`v1` or `v2`) before they reach route
 * handlers, commands, or ORM persistence (issue #14953).
 *
 * Non-mutating methods, empty bodies, and binary uploads are skipped without unbounded buffering.
 */
export async function inspectRequestForEncryptedPayload(
  request: Request,
  method: string | undefined,
): Promise<boolean> {
  if (!method || !MUTATING_HTTP_METHODS.has(method.toUpperCase())) return false
  if (request.body === null) return false

  const contentType = normalizeContentType(request)
  if (isDefinitelyBinaryContentType(contentType)) return false

  if (contentType === 'multipart/form-data') {
    const boundary = extractMultipartBoundary(request.headers.get('content-type'))
    try {
      const result = await readBoundedBodyAndScan(request, {
        allowBinarySniffSkip: false,
        scanMultipartSkippingFiles: true,
      })
      if (!result.bufferedText) return false
      if (boundary) {
        return inspectMultipartRawText(result.bufferedText, boundary)
      }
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
    || contentType === 'text/json'
    || contentType === 'text/plain'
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
