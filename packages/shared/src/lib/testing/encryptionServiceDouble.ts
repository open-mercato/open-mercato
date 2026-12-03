import { resolveVaultRecoveryCooldownMs, type TenantDek } from '../encryption/kms'
import type { RequireWriteDekOptions, TenantDataEncryptionService } from '../encryption/tenantDataEncryptionService'
import { EncryptionUnavailableError } from '../encryption/encryptionUnavailableError'
import { isTenantDataEncryptionEnabled, resolveEncryptionUnavailablePolicy } from '../encryption/toggles'

type LegacyWriteKeyStubs = {
  isEnabled?: () => boolean
  getWriteDek?: (keyId: string) => Promise<Pick<TenantDek, 'key'> | null | undefined>
  createDek?: (keyId: string) => Promise<Pick<TenantDek, 'key'> | null | undefined>
}

function isUsableKey(dek: Pick<TenantDek, 'key'> | null | undefined): boolean {
  return typeof dek?.key === 'string' && Buffer.from(dek.key, 'base64').byteLength === 32
}

/**
 * Test helper: a `requireWriteDek` for an encryption-service double that only stubs `getWriteDek`
 * and `createDek`, with the real rules — a usable key from `getWriteDek` first, provisioning through
 * `createDek` only when the lookup found nothing and the double reports enabled, no provisioning for
 * a preview, a throwing lookup counts as no key, and no key rejects under `reject` (or for a secret)
 * and returns `null` under `plaintext`.
 */
export function requireWriteDekFromStubs(
  stubs: LegacyWriteKeyStubs,
): (keyId: string | null | undefined, options?: RequireWriteDekOptions) => Promise<TenantDek | null> {
  return async (keyId, options) => {
    if (!isTenantDataEncryptionEnabled() || !keyId) return null
    const preview = options?.createIfMissing === false
    let cause: unknown
    let dek: Pick<TenantDek, 'key'> | null = null
    try {
      dek = (await stubs.getWriteDek?.(keyId)) ?? null
    } catch (err) {
      cause = err
    }
    const found = dek !== null
    if (!isUsableKey(dek)) dek = null
    if (!found && cause === undefined && !preview && stubs.isEnabled?.() !== false && typeof stubs.createDek === 'function') {
      try {
        dek = (await stubs.createDek(keyId)) ?? null
      } catch (err) {
        cause = err
      }
      if (!isUsableKey(dek)) dek = null
    }
    if (dek) return { tenantId: keyId, fetchedAt: Date.now(), ...dek }
    if (preview) return null
    if (options?.secret || resolveEncryptionUnavailablePolicy() === 'reject') {
      throw new EncryptionUnavailableError({ cause, retryAfterSeconds: Math.max(1, Math.ceil(resolveVaultRecoveryCooldownMs() / 1000)) })
    }
    return null
  }
}

type WritePinMethods = Pick<TenantDataEncryptionService, 'requireWriteDek' | 'runWithPinnedWriteDek'>

/**
 * Adds `requireWriteDek` (derived from the double's own stubs) and a `runWithPinnedWriteDek` that
 * refuses through it before running the callback, unless the double already has them.
 */
export function withRequireWriteDek<T extends LegacyWriteKeyStubs>(double: T): T & WritePinMethods {
  const existing = double as Partial<WritePinMethods>
  const requireWriteDek = existing.requireWriteDek ?? requireWriteDekFromStubs(double)
  const runWithPinnedWriteDek: TenantDataEncryptionService['runWithPinnedWriteDek'] = existing.runWithPinnedWriteDek
    ?? (async (keyId, fn) => {
      await requireWriteDek(keyId)
      return await fn()
    })
  return Object.assign(double, { requireWriteDek, runWithPinnedWriteDek })
}
