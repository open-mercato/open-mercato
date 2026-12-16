import type { CacheRecordSealer, CacheValue } from './types'

const MAX_RECORD_BYTES = 64 * 1024 * 1024
const MAX_ENVELOPE_LENGTH = Math.ceil(MAX_RECORD_BYTES / 3) * 4 + 128
const TENANT_KEY = /^tenant:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):key:sealed:v1:/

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
): Promise<{ ciphertext: string } | null> {
  const tenantId = TENANT_KEY.exec(physicalKey)?.[1]
  if (!sealer || !tenantId) return null
  try {
    const plaintext = JSON.stringify({ physicalKey, value })
    if (Buffer.byteLength(plaintext) > MAX_RECORD_BYTES) return null
    const ciphertext = await sealer.seal(tenantId, plaintext)
    return ciphertext && ciphertext.length <= MAX_ENVELOPE_LENGTH ? { ciphertext } : null
  } catch {
    return null
  }
}

export async function openCacheRecord(
  sealer: CacheRecordSealer | undefined,
  physicalKey: string,
  record: CacheValue,
): Promise<{ value: CacheValue } | null> {
  const tenantId = TENANT_KEY.exec(physicalKey)?.[1]
  if (!sealer || !tenantId || typeof record !== 'object' || record === null || !('ciphertext' in record)) return null
  const { ciphertext } = record
  if (typeof ciphertext !== 'string' || ciphertext.length > MAX_ENVELOPE_LENGTH) return null
  try {
    const plaintext = await sealer.open(tenantId, ciphertext)
    if (plaintext === null || Buffer.byteLength(plaintext) > MAX_RECORD_BYTES) return null
    const decoded: unknown = JSON.parse(plaintext)
    if (typeof decoded !== 'object' || decoded === null || !('physicalKey' in decoded) || decoded.physicalKey !== physicalKey) return null
    return { value: 'value' in decoded ? decoded.value : null }
  } catch {
    return null
  }
}
