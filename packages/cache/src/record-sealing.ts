import type { CacheRecordSealer, CacheSealingIssue, CacheValue } from './types'

const MAX_RECORD_BYTES = 64 * 1024 * 1024
const MAX_ENVELOPE_LENGTH = Math.ceil(MAX_RECORD_BYTES / 3) * 4 + 128
const TENANT_KEY = /^tenant:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):key:sealed:v1:/

export type CacheSealingReporter = (issue: Omit<CacheSealingIssue, 'strategy'>) => void

export function readCacheSealingMode(): 'off' | 'read-only' | 'write' {
  const value = process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE?.trim().toLowerCase()
  if (!value || value === 'off') return 'off'
  if (value === 'read-only' || value === 'write') return value
  throw new Error('[internal] Invalid CACHE_PERSISTENCE_ENCRYPTION_MODE')
}

export async function sealCacheRecord(
  sealer: CacheRecordSealer | undefined,
  physicalKey: string,
  value: CacheValue,
  report?: CacheSealingReporter,
): Promise<{ ciphertext: string } | null> {
  const tenantId = TENANT_KEY.exec(physicalKey)?.[1]
  if (!tenantId) {
    report?.({ operation: 'seal', reason: 'unscoped' })
    return null
  }
  if (!sealer) {
    report?.({ operation: 'seal', reason: 'key_unavailable' })
    return null
  }
  try {
    const plaintext = JSON.stringify({ physicalKey, value })
    if (Buffer.byteLength(plaintext) > MAX_RECORD_BYTES) {
      report?.({ operation: 'seal', reason: 'too_large' })
      return null
    }
    const ciphertext = await sealer.seal(tenantId, plaintext)
    if (!ciphertext) {
      report?.({ operation: 'seal', reason: 'key_unavailable' })
      return null
    }
    if (ciphertext.length > MAX_ENVELOPE_LENGTH) {
      report?.({ operation: 'seal', reason: 'too_large' })
      return null
    }
    return { ciphertext }
  } catch (error) {
    report?.({ operation: 'seal', reason: 'error', error })
    return null
  }
}

export async function openCacheRecord(
  sealer: CacheRecordSealer | undefined,
  physicalKey: string,
  record: CacheValue,
  report?: CacheSealingReporter,
): Promise<{ value: CacheValue } | null> {
  const tenantId = TENANT_KEY.exec(physicalKey)?.[1]
  if (!sealer || !tenantId) {
    report?.({ operation: 'open', reason: 'key_unavailable' })
    return null
  }
  const ciphertext = typeof record === 'object' && record !== null && 'ciphertext' in record ? record.ciphertext : null
  if (typeof ciphertext !== 'string' || ciphertext.length > MAX_ENVELOPE_LENGTH) {
    report?.({ operation: 'open', reason: 'unreadable' })
    return null
  }
  try {
    const plaintext = await sealer.open(tenantId, ciphertext)
    if (plaintext === null || Buffer.byteLength(plaintext) > MAX_RECORD_BYTES) {
      report?.({ operation: 'open', reason: 'unreadable' })
      return null
    }
    const decoded: unknown = JSON.parse(plaintext)
    if (typeof decoded !== 'object' || decoded === null || !('physicalKey' in decoded) || decoded.physicalKey !== physicalKey) {
      report?.({ operation: 'open', reason: 'unreadable' })
      return null
    }
    return { value: 'value' in decoded ? decoded.value : null }
  } catch (error) {
    const unavailable = typeof error === 'object' && error !== null && 'code' in error
      && error.code === 'ENCRYPTION_UNAVAILABLE'
    report?.({ operation: 'open', reason: unavailable ? 'key_unavailable' : 'error', error })
    return null
  }
}
