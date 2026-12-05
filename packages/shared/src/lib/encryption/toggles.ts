import { parseBooleanToken } from '../boolean'
import { createLogger } from '../logger'

const logger = createLogger('shared').child({ component: 'encryption-policy' })

export function isTenantDataEncryptionEnabled(): boolean {
  const rawEnv = process.env.TENANT_DATA_ENCRYPTION
  if (rawEnv === undefined) return true
  const trimmed = rawEnv.trim()
  if (!trimmed) return true
  const parsed = parseBooleanToken(trimmed)
  return parsed === null ? true : parsed
}

export function isEncryptionDebugEnabled(): boolean {
  const parsed = parseBooleanToken(process.env.TENANT_DATA_ENCRYPTION_DEBUG ?? '')
  return parsed === true
}

export type EncryptionUnavailablePolicy = 'reject' | 'plaintext'

let invalidPolicyWarned = false

export function resolveEncryptionUnavailablePolicy(): EncryptionUnavailablePolicy {
  const raw = process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  if (raw === undefined) return 'reject'
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return 'reject'
  if (normalized === 'reject' || normalized === 'plaintext') return normalized
  if (!invalidPolicyWarned) {
    invalidPolicyWarned = true
    logger.warn('OM_ENCRYPTION_UNAVAILABLE_POLICY is not "reject" or "plaintext"; using "reject"', { value: raw })
  }
  return 'reject'
}

export function resetEncryptionUnavailablePolicyWarningForTests(): void {
  invalidPolicyWarned = false
}
