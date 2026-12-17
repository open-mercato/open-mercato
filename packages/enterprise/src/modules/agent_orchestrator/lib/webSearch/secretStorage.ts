/**
 * Encryption at rest for web-search adapter credentials.
 *
 * Adapter API keys are masked on the wire (`maskSecrets`) but were written to
 * `module_configs.value` in plaintext, so a database dump — or anyone with read
 * access to that one table — held every tenant's SERP, Exa and Firecrawl keys.
 * Masking protects the browser; it does nothing for the row.
 *
 * The keys are encrypted with the tenant's own DEK, the same one
 * `TenantDataEncryptionService` issues for entity fields. The map-driven
 * `encryptEntityPayload` path does not fit: it keys off an `entityId` and a flat
 * field list, while these values are nested under
 * `adapterOptions.<adapterId>.<field>` in a generic key/value document. So this
 * uses the same AES-GCM primitive directly, and encrypts EXACTLY the fields the
 * adapter itself declared `secret: true` — never a guess at what looks
 * sensitive.
 *
 * **No key follows the policy (D8).** Under the default
 * `OM_ENCRYPTION_UNAVAILABLE_POLICY=reject` a save without a usable key fails
 * with a 503 `EncryptionUnavailableError`. Under `plaintext` the values are
 * stored as they were before and `encryptAdapterSecrets` reports
 * `encrypted: false` so the caller can log it and the settings page can say so.
 * What must never happen is silence.
 *
 * SERVER ONLY.
 */
import { isEncryptedReadEnabled } from '@open-mercato/shared/lib/encryption/readGate'
import type { AwilixContainer } from 'awilix'
import {
  describeOptionsSchema,
  resolveAdapterModules,
  type AdapterRegistryEntry,
} from '@open-mercato/web-research'
import {
  decryptWithAesGcm,
  encryptWithAesGcm,
  isEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/aes'
import { EncryptionUnavailableError, isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { readSelectedKmsDriverId } from '@open-mercato/shared/lib/encryption/kms-driver'
import {
  isTenantDataEncryptionEnabled,
  resolveEncryptionUnavailablePolicy,
} from '@open-mercato/shared/lib/encryption/toggles'
import {
  requireServiceWriteDek,
  resolveServiceReadDeks,
  runWithServiceWritePin,
  type WriteKeyService,
} from '@open-mercato/shared/lib/encryption/serviceKeys'

/** The subset of `TenantDataEncryptionService` this needs. */
type EncryptionServiceLike = WriteKeyService & {
  isEnabled(): boolean
}

export type AdapterSecretField = { name: string; secret?: boolean }

/** `describeOptionsSchema(module)` shape, narrowed to what matters here. */
export type AdapterSecretFields = Record<string, readonly AdapterSecretField[]>

export type EncryptAdapterSecretsResult = {
  adapterOptions: Record<string, unknown>
  /** False when no DEK was available — the caller MUST surface this. */
  encrypted: boolean
  /**
   * Set when a RETAINED credential (one the caller did not replace) is sealed
   * under a key no longer readable. Nothing was rewritten; the caller MUST refuse
   * the save so the stored value stays intact (#10655).
   */
  unreadableStoredSecret?: true
}

function resolveEncryptionService(container: AwilixContainer): EncryptionServiceLike | null {
  try {
    const service = container.resolve('tenantEncryptionService') as EncryptionServiceLike
    return typeof service?.isEnabled === 'function' ? service : null
  } catch {
    return null
  }
}

/**
 * The key a save seals adapter secrets under, through `requireWriteDek` (D8): it provisions the
 * tenant's DEK on first write, as every other write path does. Without a key a save throws
 * `EncryptionUnavailableError` under `OM_ENCRYPTION_UNAVAILABLE_POLICY=reject` (a missing
 * `tenantEncryptionService` counts as no key) and gets `null` under `plaintext`, so the values are
 * stored as is and reported `encrypted: false`. A missing tenant id keeps today's result (`null`).
 *
 * The pre-save preview never provisions and never throws: creating key material is a KMS state
 * change, not a lookup (#5950). A replacement service without `requireWriteDek()` goes through the
 * `serviceKeys.ts` bridge with the same rules (D42).
 */
async function resolveDek(
  container: AwilixContainer,
  tenantId: string | null,
  options: { createIfMissing: boolean } = { createIfMissing: false },
): Promise<string | null> {
  if (!tenantId) return null
  const service = resolveEncryptionService(container)
  if (!options.createIfMissing) {
    if (!service) return null
    try {
      return (await requireServiceWriteDek(service, tenantId, { createIfMissing: false }))?.key ?? null
    } catch {
      return null
    }
  }
  if (!service) {
    if (!isTenantDataEncryptionEnabled() || resolveEncryptionUnavailablePolicy() === 'plaintext') return null
    throw new EncryptionUnavailableError()
  }
  return (await requireServiceWriteDek(service, tenantId))?.key ?? null
}

/**
 * Every key a stored value may have been sealed under: the current one first,
 * then any older key the tenant still accepts for reads after a rotation. Never
 * provisions.
 */
async function resolveReadDeks(container: AwilixContainer, tenantId: string | null): Promise<string[]> {
  const service = resolveEncryptionService(container)
  if (!service || !isEncryptedReadEnabled(service) || !tenantId) return []
  try {
    return (await resolveServiceReadDeks(service, tenantId)).map((dek) => dek.key).filter((key) => !!key)
  } catch (err) {
    if (isEncryptionUnavailableError(err)) throw err
    return []
  }
}

function decryptWithAny(value: string, keys: readonly string[]): string | null {
  for (const key of keys) {
    const plain = decryptWithAesGcm(value, key)
    if (plain !== null) return plain
  }
  return null
}

function secretNames(fields: readonly AdapterSecretField[] | undefined): string[] {
  return (fields ?? []).filter((field) => field.secret === true).map((field) => field.name)
}

/** Whether any declared-secret option in `adapterOptions` holds a non-empty string, i.e. a save must seal it. */
export function adapterOptionsCarrySecret(adapterOptions: unknown, fieldsByAdapter: AdapterSecretFields): boolean {
  if (typeof adapterOptions !== 'object' || adapterOptions === null) return false
  return Object.entries(adapterOptions as Record<string, unknown>).some(([adapterId, rawOptions]) => {
    if (typeof rawOptions !== 'object' || rawOptions === null) return false
    const values = rawOptions as Record<string, unknown>
    return secretNames(fieldsByAdapter[adapterId]).some((name) => typeof values[name] === 'string' && (values[name] as string).length > 0)
  })
}

/**
 * Runs `fn` with the tenant's write key pinned, so a save that seals adapter
 * credentials inside its row lock answers `requireWriteDek` from the pin instead
 * of provisioning or fetching the key from the KMS while the lock is held. Under
 * `reject` with no key it throws before `fn` runs, as the sealing step would.
 */
export async function runWithAdapterSecretWritePin<T>(
  container: AwilixContainer,
  tenantId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const service = resolveEncryptionService(container)
  if (!service) return fn()
  return runWithServiceWritePin(service, tenantId, fn)
}

/**
 * Encrypt every declared-secret option value in place.
 *
 * A value that already decrypts under the current DEK is left alone rather than
 * double-wrapped. A value sealed under an older read key (a tenant key rotation)
 * is re-sealed under the current one, so it keeps working after the old key goes.
 *
 * `retainedAdapterOptions` is what the caller restored from the stored row (as
 * `decryptAdapterSecrets` returned it). A retained value that still has the
 * ciphertext shape opened under NO read key cannot be re-sealed without wrapping
 * the ciphertext itself — which would hand the adapter garbage as its key. The
 * whole save is refused instead (`unreadableStoredSecret`) and nothing changes.
 * An explicitly supplied replacement never matches the retained value, so it is
 * always accepted.
 */
export async function encryptAdapterSecrets(
  container: AwilixContainer,
  tenantId: string | null,
  adapterOptions: Record<string, unknown>,
  fieldsByAdapter: AdapterSecretFields,
  retainedAdapterOptions: Record<string, unknown> = {},
): Promise<EncryptAdapterSecretsResult> {
  if (!adapterOptionsCarrySecret(adapterOptions, fieldsByAdapter)) return { adapterOptions, encrypted: true }
  const dek = await resolveDek(container, tenantId, { createIfMissing: true })
  if (!dek) return { adapterOptions, encrypted: false }
  const readKeys = [dek, ...(await resolveReadDeks(container, tenantId)).filter((key) => key !== dek)]

  const next: Record<string, unknown> = { ...adapterOptions }
  for (const [adapterId, rawOptions] of Object.entries(adapterOptions)) {
    if (typeof rawOptions !== 'object' || rawOptions === null) continue
    const names = secretNames(fieldsByAdapter[adapterId])
    if (names.length === 0) continue

    const retained = retainedAdapterOptions[adapterId]
    const retainedOptions =
      typeof retained === 'object' && retained !== null ? (retained as Record<string, unknown>) : {}
    const options = { ...(rawOptions as Record<string, unknown>) }
    for (const name of names) {
      const value = options[name]
      if (typeof value !== 'string' || value.length === 0) continue
      if (decryptWithAesGcm(value, dek) !== null) continue
      const underOlderKey = decryptWithAny(value, readKeys)
      if (underOlderKey !== null) {
        options[name] = encryptWithAesGcm(underOlderKey, dek).value
        continue
      }
      if (retainedOptions[name] === value && isEncryptedPayloadShape(value)) {
        return { adapterOptions, encrypted: true, unreadableStoredSecret: true }
      }
      options[name] = encryptWithAesGcm(value, dek).value
    }
    next[adapterId] = options
  }
  return { adapterOptions: next, encrypted: true }
}

/**
 * Decrypt every declared-secret option value.
 *
 * Every key the tenant still accepts for reads is tried, current first, so a
 * credential sealed before a key rotation stays usable. Keep unreadable sealed
 * values for masking and save validation. Provider callers use the unreadable
 * adapter IDs to exclude those values from adapter construction, including when
 * the key service reports a temporary outage.
 */
export async function decryptAdapterSecrets(
  container: AwilixContainer,
  tenantId: string | null,
  adapterOptions: Record<string, unknown>,
  fieldsByAdapter: AdapterSecretFields,
  onUnreadable?: (adapterId: string) => void,
): Promise<Record<string, unknown>> {
  const readKeys = await resolveReadDeks(container, tenantId).catch((error: unknown) => {
    if (!onUnreadable || !isEncryptionUnavailableError(error)) throw error
    return []
  })
  if (readKeys.length === 0 && !onUnreadable) return adapterOptions

  const next: Record<string, unknown> = { ...adapterOptions }
  for (const [adapterId, rawOptions] of Object.entries(adapterOptions)) {
    if (typeof rawOptions !== 'object' || rawOptions === null) continue
    const names = secretNames(fieldsByAdapter[adapterId])
    if (names.length === 0) continue

    const options = { ...(rawOptions as Record<string, unknown>) }
    for (const name of names) {
      const value = options[name]
      if (typeof value !== 'string' || value.length === 0) continue
      const plain = decryptWithAny(value, readKeys)
      if (plain !== null) options[name] = plain
      else if (onUnreadable && isEncryptedPayloadShape(value)) onUnreadable(adapterId)
    }
    next[adapterId] = options
  }
  return next
}

/**
 * Which option fields each installed adapter declares secret.
 *
 * Read from the adapters themselves rather than from a list here, so a
 * third-party adapter's credential is protected the moment it is installed —
 * a hand-maintained list would silently miss it.
 */
export function adapterSecretFields(container: AwilixContainer): AdapterSecretFields {
  let entries: readonly AdapterRegistryEntry[]
  try {
    entries = (container.resolve('webResearchAdapterEntries') as AdapterRegistryEntry[]) ?? []
  } catch {
    return {}
  }
  const fields: Record<string, readonly AdapterSecretField[]> = {}
  for (const loaded of resolveAdapterModules(entries).loaded) {
    fields[loaded.module.id] = describeOptionsSchema(loaded.module) as readonly AdapterSecretField[]
  }
  return fields
}

/**
 * Whether a stored credential would be encrypted right now.
 *
 * Asked BEFORE a save so the settings page can warn while the operator is still
 * deciding whether to paste a key, rather than after the key is already on disk
 * in the clear. It never provisions a DEK, so a tenant without one yet answers
 * false here even though the save would create one — a spurious warning is
 * recoverable, a false "encrypted" is not.
 */
export async function canEncryptSecrets(
  container: AwilixContainer,
  tenantId: string | null,
): Promise<boolean> {
  return (await resolveDek(container, tenantId)) !== null
}

export type SecretsWithoutKey = 'plaintext' | 'refused'

/**
 * What a save does with adapter secrets when no tenant key can be found or created, mirroring
 * `requireWriteDek`: with encryption off or under `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext`
 * the values are stored as is; under `reject`, or whenever a KMS driver is selected, the save
 * is refused. Lets the settings page say which of the two applies before a key is pasted.
 */
export function describeSecretsWithoutKey(): SecretsWithoutKey {
  if (!isTenantDataEncryptionEnabled()) return 'plaintext'
  let driverSelected = true
  try {
    driverSelected = readSelectedKmsDriverId() !== null
  } catch {
    driverSelected = true
  }
  if (driverSelected) return 'refused'
  return resolveEncryptionUnavailablePolicy() === 'plaintext' ? 'plaintext' : 'refused'
}
