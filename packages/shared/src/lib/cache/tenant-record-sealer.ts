import { hkdfSync, randomBytes } from 'node:crypto'
import type { CacheRecordSealer } from '@open-mercato/cache'
import { decryptWithAesGcm, encryptWithAesGcm } from '../encryption/aes'
import { EncryptionUnavailableError } from '../encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '../encryption/tenantDataEncryptionService'

type TenantKeys = Pick<TenantDataEncryptionService, 'requireWriteDek' | 'getCurrentReadDek' | 'getReadDeks'>

const KEY_RESOLUTION_RETRY_MS = 1_000
const CACHE_SALT_BYTES = 32
const SALTED_ENVELOPE_PREFIX = 'v2:'

function cacheEncryptionKey(tenantDek: string, salt?: Buffer): string {
  const key = Buffer.from(tenantDek, 'base64')
  if (key.length !== 32) throw new Error('[internal] Invalid tenant cache encryption key')
  const info = salt ? 'open-mercato:cache-record:v2' : 'open-mercato:cache-record:v1'
  return Buffer.from(hkdfSync('sha256', key, salt ?? '', info, 32)).toString('base64')
}

export function createTenantCacheRecordSealer(resolveKeys: () => Promise<TenantKeys>): CacheRecordSealer {
  let pendingKeys: Promise<TenantKeys> | undefined
  let retryAt: number | undefined
  function getKeys(): Promise<TenantKeys> {
    if (retryAt !== undefined && Date.now() >= retryAt) {
      pendingKeys = undefined
      retryAt = undefined
    }
    pendingKeys ??= Promise.resolve().then(resolveKeys).catch((cause: unknown) => {
      retryAt = Date.now() + KEY_RESOLUTION_RETRY_MS
      throw new EncryptionUnavailableError({ cause })
    })
    return pendingKeys
  }

  return {
    async seal(tenantId, plaintext) {
      const keys = await getKeys()
      const current = await keys.requireWriteDek(tenantId, { createIfMissing: false, secret: true })
      if (!current) return null
      const salt = randomBytes(CACHE_SALT_BYTES)
      const encrypted = encryptWithAesGcm(plaintext, cacheEncryptionKey(current.key, salt)).raw
      return `${SALTED_ENVELOPE_PREFIX}${salt.toString('base64')}:${encrypted}`
    },
    async open(tenantId, ciphertext) {
      let payload = ciphertext
      let salt: Buffer | undefined
      if (ciphertext.startsWith(SALTED_ENVELOPE_PREFIX)) {
        const saltStart = SALTED_ENVELOPE_PREFIX.length
        const saltEnd = saltStart + Math.ceil(CACHE_SALT_BYTES / 3) * 4
        if (ciphertext[saltEnd] !== ':') return null
        const encodedSalt = ciphertext.slice(saltStart, saltEnd)
        salt = Buffer.from(encodedSalt, 'base64')
        if (salt.length !== CACHE_SALT_BYTES || salt.toString('base64') !== encodedSalt) return null
        payload = ciphertext.slice(saltEnd + 1)
      }

      const keys = await getKeys()
      const current = await keys.getCurrentReadDek(tenantId)
      if (current) {
        const plaintext = decryptWithAesGcm(payload, cacheEncryptionKey(current.key, salt), { requireValidUtf8: true })
        if (plaintext !== null) return plaintext
      }
      const candidates = await keys.getReadDeks(tenantId)
      if (!current && candidates.length === 0) throw new EncryptionUnavailableError()
      for (const candidate of candidates) {
        if (candidate.key === current?.key) continue
        const plaintext = decryptWithAesGcm(payload, cacheEncryptionKey(candidate.key, salt), { requireValidUtf8: true })
        if (plaintext !== null) return plaintext
      }
      return null
    },
  }
}
