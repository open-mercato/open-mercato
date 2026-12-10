import { parseBooleanToken } from '../boolean'
import { getRequestScopeSlot } from '../di/request-scope'
import { createLogger } from '../logger'

const logger = createLogger('shared').child({ component: 'encryption-policy' })

type RequestEncryptionToggles = {
  enabled?: boolean
  debug?: boolean
}

const REQUEST_ENCRYPTION_TOGGLES_SLOT = Symbol.for('open-mercato.encryption.requestToggles')

function currentRequestEncryptionToggles(): RequestEncryptionToggles | null {
  return getRequestScopeSlot<RequestEncryptionToggles>(REQUEST_ENCRYPTION_TOGGLES_SLOT, () => ({}))
}

function readTenantDataEncryptionEnabled(): boolean {
  const rawEnv = process.env.TENANT_DATA_ENCRYPTION
  if (rawEnv === undefined) return true
  const trimmed = rawEnv.trim()
  if (!trimmed) return true
  const parsed = parseBooleanToken(trimmed)
  return parsed === null ? true : parsed
}

function readEncryptionDebugEnabled(): boolean {
  const parsed = parseBooleanToken(process.env.TENANT_DATA_ENCRYPTION_DEBUG ?? '')
  return parsed === true
}

export function isTenantDataEncryptionEnabled(): boolean {
  const slot = currentRequestEncryptionToggles()
  if (slot) {
    if (slot.enabled === undefined) slot.enabled = readTenantDataEncryptionEnabled()
    return slot.enabled
  }
  return readTenantDataEncryptionEnabled()
}

export function isEncryptionDebugEnabled(): boolean {
  const slot = currentRequestEncryptionToggles()
  if (slot) {
    if (slot.debug === undefined) slot.debug = readEncryptionDebugEnabled()
    return slot.debug
  }
  return readEncryptionDebugEnabled()
}

export type EncryptionUnavailablePolicy = 'reject' | 'plaintext'

let invalidPolicyWarned = false

export function resolveEncryptionUnavailablePolicy(): EncryptionUnavailablePolicy {
  const raw = process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  if (raw === undefined) return 'reject'
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return 'reject'
  if (normalized === 'reject') return 'reject'
  if (normalized === 'plaintext') {
    if (process.env.NODE_ENV !== 'production' || process.env.OM_ENCRYPTION_ALLOW_PRODUCTION_PLAINTEXT === 'true') {
      return 'plaintext'
    }
    if (!invalidPolicyWarned) {
      invalidPolicyWarned = true
      logger.warn('Ignoring plaintext encryption policy without an explicit production opt-in')
    }
    return 'reject'
  }
  if (!invalidPolicyWarned) {
    invalidPolicyWarned = true
    logger.warn('OM_ENCRYPTION_UNAVAILABLE_POLICY is not "reject" or "plaintext"; using "reject"', { value: raw })
  }
  return 'reject'
}

export function resetEncryptionUnavailablePolicyWarningForTests(): void {
  invalidPolicyWarned = false
}
