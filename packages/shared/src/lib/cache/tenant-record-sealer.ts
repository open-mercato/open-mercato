import { hkdfSync } from 'node:crypto'
import type { CacheRecordSealer } from '@open-mercato/cache'
import { decryptWithAesGcm, encryptWithAesGcm } from '../encryption/aes'
import type { TenantDataEncryptionService } from '../encryption/tenantDataEncryptionService'

type TenantKeys = Pick<TenantDataEncryptionService, 'requireWriteDek' | 'getCurrentReadDek' | 'getReadDeks'>

function cacheEncryptionKey(tenantDek: string): string {
  const key = Buffer.from(tenantDek, 'base64')
  if (key.length !== 32) throw new Error('[internal] Invalid tenant cache encryption key')
  return Buffer.from(hkdfSync('sha256', key, '', 'open-mercato:cache-record:v1', 32)).toString('base64')
}

export function createTenantCacheRecordSealer(resolveKeys: () => Promise<TenantKeys>): CacheRecordSealer {
  let pendingKeys: Promise<TenantKeys> | undefined
  function getKeys(): Promise<TenantKeys> {
    pendingKeys ??= resolveKeys().catch((error: unknown) => {
      pendingKeys = undefined
      throw error
    })
    return pendingKeys
  }

  return {
    async seal(tenantId, plaintext) {
      const keys = await getKeys()
      const current = await keys.requireWriteDek(tenantId, { createIfMissing: false, secret: true })
      return current ? encryptWithAesGcm(plaintext, cacheEncryptionKey(current.key)).raw : null
    },
    async open(tenantId, ciphertext) {
      const keys = await getKeys()
      const current = await keys.getCurrentReadDek(tenantId)
      if (current) {
        const plaintext = decryptWithAesGcm(ciphertext, cacheEncryptionKey(current.key), { requireValidUtf8: true })
        if (plaintext !== null) return plaintext
      }
      for (const candidate of await keys.getReadDeks(tenantId)) {
        if (candidate.key === current?.key) continue
        const plaintext = decryptWithAesGcm(ciphertext, cacheEncryptionKey(candidate.key), { requireValidUtf8: true })
        if (plaintext !== null) return plaintext
      }
      return null
    },
  }
}
