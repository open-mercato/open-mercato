import { isEncryptedPayloadShape, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'

export const PROTECTED_ACTION_LOG_COMMAND_PREFIXES = [
  'privacy.',
  'data_exit.subject.',
  'data_exit.subject_erasure.',
] as const

export const PROTECTED_ACTION_LOG_RESOURCE_KINDS = [
  'data_exit.subject_export',
  'data_exit.subject_erasure',
] as const

export const PROTECTED_ACTION_LOG_RESOURCE_KIND_PREFIXES = [
  'privacy.',
  'data_exit.subject.',
  'data_exit.subject_export.',
  'data_exit.subject_erasure.',
] as const

const PROTECTED_RESOURCE_KIND_SET = new Set<string>(PROTECTED_ACTION_LOG_RESOURCE_KINDS)
const ENCRYPTED_ENVELOPE_REGEX = /^(?:[^:]+:)?[^:]+:[^:]*:[^:]+:v\d+$/

export type ActionLogPruneClassification = 'prunable' | 'protected' | 'unreadable'

/**
 * Returns true when `value` matches either the real AES-GCM v1 envelope or a
 * four-segment `:v<N>` encrypted envelope shape (including malformed/rotated
 * ciphertext or synthetic test envelopes).
 */
export function isEncryptedActionLogEnvelope(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  return isEncryptedPayloadShape(trimmed)
    || looksLikeEncryptedPayload(trimmed)
    || ENCRYPTED_ENVELOPE_REGEX.test(trimmed)
}

export function isProtectedActionLogCommandId(commandId: string | null | undefined): boolean {
  if (typeof commandId !== 'string') return false
  const trimmed = commandId.trim()
  if (trimmed.length === 0) return false
  return PROTECTED_ACTION_LOG_COMMAND_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

export function isProtectedActionLogResourceKind(resourceKind: string | null | undefined): boolean {
  if (typeof resourceKind !== 'string') return false
  const trimmed = resourceKind.trim()
  if (trimmed.length === 0) return false
  return PROTECTED_RESOURCE_KIND_SET.has(trimmed)
    || PROTECTED_ACTION_LOG_RESOURCE_KIND_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}
