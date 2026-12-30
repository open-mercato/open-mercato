import { isEncryptedPayloadShape, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'

export function isPotentialEncryptedPayload(value: unknown): boolean {
  return isEncryptedPayloadShape(value) || looksLikeEncryptedPayload(value)
}

export function readSafeDecryptedString(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim().length || isPotentialEncryptedPayload(value)) return null
  return value.trim()
}
