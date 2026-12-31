import { isEncryptedPayloadShape, isRotationCiphertextShape } from './aes'

export const ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE = 'encrypted_payload_input_rejected'

const MAX_SCAN_DEPTH = 32

/**
 * Recursively scans arbitrary user-supplied input (parsed JSON payloads, form fields,
 * strings, arrays, nested objects) for strings matching the internal AES-GCM ciphertext
 * envelope shape (`iv:ciphertext:tag:v1` or `:v2`).
 *
 * Rejecting ciphertext-shaped values at HTTP and input validation boundaries prevents
 * untrusted callers from submitting database ciphertext into ordinary fields.
 */
export function containsEncryptedPayloadShape(value: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 && (isEncryptedPayloadShape(trimmed) || isRotationCiphertextShape(trimmed))
  }
  if (typeof value !== 'object' || depth >= MAX_SCAN_DEPTH) return false
  if (seen.has(value)) return false
  seen.add(value)

  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsEncryptedPayloadShape(item, depth + 1, seen)) return true
    }
    return false
  }

  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (containsEncryptedPayloadShape(entry, depth + 1, seen)) return true
  }
  return false
}
