const MAX_CONVERSATION_ID_LENGTH = 128
const MAX_DECODE_PASSES = 3
const ENCODED_DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i
const ENCODED_SLASH_RE = /%2f|%5c/i
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function hasDisallowedConversationIdSyntax(value: string): boolean {
  if (value.length === 0 || value.length > MAX_CONVERSATION_ID_LENGTH) return true
  if (value === '.' || value === '..') return true
  if (ENCODED_DOT_SEGMENT_RE.test(value)) return true
  if (value.includes('/') || value.includes('\\')) return true
  if (ENCODED_SLASH_RE.test(value)) return true
  if (CONTROL_CHAR_RE.test(value)) return true
  return false
}

/**
 * Validates a conversation identifier before interpolating it into an API path.
 *
 * Rejects empty/whitespace values, overlong values (> 128 chars), raw or
 * percent-encoded dot-segments (`.`, `..`, `%2e`, `%2E`, double-encoded
 * variants), forward/back slashes (raw or percent-encoded), and control
 * characters. Returns the trimmed identifier when safe, or `null` otherwise.
 */
export function parseSafeConversationId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (hasDisallowedConversationIdSyntax(trimmed)) return null

  let current = trimmed
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      // Malformed percent-encoding: the raw/previously decoded form already
      // passed the dot-segment, slash, and control-character checks above.
      break
    }
    if (decoded === current) break
    const decodedTrimmed = decoded.trim()
    if (hasDisallowedConversationIdSyntax(decodedTrimmed)) return null
    current = decodedTrimmed
  }

  return trimmed
}

export function isSafeConversationId(value: string | null | undefined): value is string {
  return parseSafeConversationId(value) !== null
}
