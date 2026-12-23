import { isUtf8 } from 'node:buffer'
import { createDecipheriv, hkdf, randomBytes } from 'node:crypto'
import type { CacheRecordSealer } from '@open-mercato/cache'
import { encryptWithAesGcm } from '../encryption/aes'
import { EncryptionUnavailableError } from '../encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '../encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '../encryption/toggles'

type TenantKeys = Pick<TenantDataEncryptionService, 'getDek' | 'getReadDeks'>

const KEY_RESOLUTION_RETRY_MS = 1_000
const CACHE_SALT_BYTES = 32
const AES_GCM_IV_BYTES = 12
const AES_GCM_TAG_BYTES = 16
const AES_256_KEY_BYTES = 32
const SALTED_ENVELOPE_PREFIX = 'v2:'

function createUnavailableError(cause?: unknown): EncryptionUnavailableError {
  const error = new EncryptionUnavailableError()
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { value: cause, enumerable: false, configurable: true })
  }
  return error
}

async function cacheEncryptionKey(tenantDek: string, salt?: Buffer): Promise<string> {
  const key = Buffer.from(tenantDek, 'base64')
  if (key.length !== AES_256_KEY_BYTES) throw new Error('[internal] Invalid tenant cache encryption key')
  const info = salt ? 'open-mercato:cache-record:v2' : 'open-mercato:cache-record:v1'
  const derived = await new Promise<ArrayBuffer>((resolve, reject) => {
    hkdf('sha256', key, salt ?? '', info, AES_256_KEY_BYTES, (error, derivedKey) => {
      if (error) reject(error)
      else resolve(derivedKey)
    })
  })
  return Buffer.from(derived).toString('base64')
}

function decryptUtf8Payload(payload: string, keyBase64: string): string | null {
  if (!payload) return null
  const parts = payload.split(':')
  if (parts.length !== 4 || parts[3] !== 'v1') return null
  const [ivB64, ciphertextB64, tagB64] = parts as [string, string, string]
  const key = Buffer.from(keyBase64, 'base64')
  const iv = Buffer.from(ivB64, 'base64')
  const ciphertext = Buffer.from(ciphertextB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  if (
    key.length !== AES_256_KEY_BYTES
    || iv.length !== AES_GCM_IV_BYTES
    || tag.length !== AES_GCM_TAG_BYTES
    || (ciphertextB64 !== '' && ciphertext.length === 0)
    || iv.toString('base64') !== ivB64
    || ciphertext.toString('base64') !== ciphertextB64
    || tag.toString('base64') !== tagB64
  ) {
    return null
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AES_GCM_TAG_BYTES })
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    if (!isUtf8(plaintext)) return null
    return plaintext.toString('utf8')
  } catch {
    return null
  }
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
      throw createUnavailableError(cause)
    })
    return pendingKeys
  }

  return {
    async seal(tenantId, plaintext) {
      if (!isTenantDataEncryptionEnabled()) return null
      const keys = await getKeys()
      const current = await keys.getDek(tenantId)
      if (!current) return null
      const salt = randomBytes(CACHE_SALT_BYTES)
      const encryptionKey = await cacheEncryptionKey(current.key, salt)
      const encrypted = encryptWithAesGcm(plaintext, encryptionKey).raw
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
      const current = await keys.getDek(tenantId)
      if (current) {
        const plaintext = decryptUtf8Payload(payload, await cacheEncryptionKey(current.key, salt))
        if (plaintext !== null) return plaintext
      }
      const candidates = await keys.getReadDeks(tenantId)
      if (!current && candidates.length === 0) throw createUnavailableError()
      for (const candidate of candidates) {
        if (candidate.key === current?.key) continue
        const plaintext = decryptUtf8Payload(payload, await cacheEncryptionKey(candidate.key, salt))
        if (plaintext !== null) return plaintext
      }
      return null
    },
  }
}
