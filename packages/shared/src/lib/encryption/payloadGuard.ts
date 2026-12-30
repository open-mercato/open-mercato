import { isEncryptedPayloadShape, looksLikeEncryptedPayload } from './aes'

export const ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE = 'ENCRYPTED_PAYLOAD_NOT_ALLOWED'
export const ENCRYPTED_PAYLOAD_INPUT_ERROR_KEY = 'api.errors.encryptedPayloadNotAllowed'
export const ENCRYPTED_PAYLOAD_INPUT_ERROR_FALLBACK = 'Encrypted payload values are not allowed in request input'

const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH'])
const MAX_JSON_INSPECT_BYTES = 4 * 1024 * 1024
const MAX_MULTIPART_INSPECT_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_DEPTH = 32
const DEFAULT_MAX_NODES = 20_000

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

/**
 * Recursively checks whether a parsed request payload contains any string matching
 * an Open Mercato encrypted envelope (`v1` or `v2`), including trimmed variants.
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

  const visit = (node: unknown, depth: number): boolean => {
    if (node === null || node === undefined) return false
    if (typeof node === 'string') return isEncryptedEnvelopeString(node)
    if (typeof node !== 'object') return false
    if (depth > maxDepth || visited >= maxNodes) return false
    if (seen.has(node)) return false
    seen.add(node)
    visited += 1

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (visit(node[i], depth + 1)) return true
      }
      return false
    }

    if (node instanceof Map) {
      for (const entry of node.values()) {
        if (visit(entry, depth + 1)) return true
      }
      return false
    }

    if (node instanceof Set) {
      for (const entry of node.values()) {
        if (visit(entry, depth + 1)) return true
      }
      return false
    }

    const record = node as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (visit(record[key], depth + 1)) return true
    }
    return false
  }

  return visit(value, 0)
}

function mightContainEncryptedEnvelopeInRawText(raw: string, encoding: 'json' | 'form' | 'plain'): boolean {
  if (raw.includes(':v1') || raw.includes(':v2')) return true
  if (encoding === 'json' && (raw.includes('\\u') || raw.includes('\\U'))) return true
  if (encoding === 'form' && raw.includes('%')) return true
  return false
}

function parseContentLength(request: Request): number | null {
  const raw = request.headers.get('content-length')
  if (!raw) return null
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function normalizeContentType(request: Request): string {
  const raw = request.headers.get('content-type')
  if (!raw) return ''
  return raw.split(';')[0]?.trim().toLowerCase() ?? ''
}

function inspectTextAsJsonOrEnvelope(text: string): boolean {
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

/**
 * Inspects a mutating HTTP request (`POST`, `PUT`, `PATCH`) via `request.clone()` to
 * reject attacker-supplied encrypted envelopes (`v1` or `v2`) before they reach route
 * handlers, commands, or ORM persistence (issue #14953).
 *
 * Non-mutating methods, empty bodies, and binary uploads are skipped without cloning.
 */
export async function inspectRequestForEncryptedPayload(
  request: Request,
  method: string | undefined,
): Promise<boolean> {
  if (!method || !MUTATING_HTTP_METHODS.has(method.toUpperCase())) return false
  if (request.body === null) return false

  const contentType = normalizeContentType(request)
  const contentLength = parseContentLength(request)

  if (contentType === '' || contentType === 'application/json' || contentType.endsWith('+json')) {
    if (contentLength !== null && contentLength > MAX_JSON_INSPECT_BYTES) return false
    try {
      const text = await request.clone().text()
      if (!text) return false
      return inspectTextAsJsonOrEnvelope(text)
    } catch {
      return false
    }
  }

  if (contentType === 'application/x-www-form-urlencoded') {
    if (contentLength !== null && contentLength > MAX_JSON_INSPECT_BYTES) return false
    try {
      const text = await request.clone().text()
      if (!text || !mightContainEncryptedEnvelopeInRawText(text, 'form')) return false
      const params = new URLSearchParams(text)
      for (const value of params.values()) {
        if (isEncryptedEnvelopeString(value)) return true
        const trimmed = value.trim()
        if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && inspectTextAsJsonOrEnvelope(trimmed)) {
          return true
        }
      }
      return false
    } catch {
      return false
    }
  }

  if (contentType === 'multipart/form-data') {
    if (contentLength !== null && contentLength > MAX_MULTIPART_INSPECT_BYTES) return false
    try {
      const formData = await request.clone().formData()
      for (const entry of formData.values()) {
        if (typeof entry !== 'string') continue
        if (isEncryptedEnvelopeString(entry)) return true
        const trimmed = entry.trim()
        if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && inspectTextAsJsonOrEnvelope(trimmed)) {
          return true
        }
      }
      return false
    } catch {
      return false
    }
  }

  if (contentType === 'text/plain') {
    if (contentLength !== null && contentLength > MAX_JSON_INSPECT_BYTES) return false
    try {
      const text = await request.clone().text()
      if (!text) return false
      return inspectTextAsJsonOrEnvelope(text)
    } catch {
      return false
    }
  }

  return false
}
