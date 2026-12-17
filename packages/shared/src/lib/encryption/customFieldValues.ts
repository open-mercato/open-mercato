import { isEncryptedReadEnabled } from './readGate'
import type { EntityManager } from '@mikro-orm/core'
import { createLogger } from '../logger'
import { encryptWithAesGcm, decryptWithAesGcm, isEncryptedPayloadShape } from './aes'
import {
  TenantDataEncryptionService,
  isUnavailableKeyLookupKept,
  type DecryptStatus,
} from './tenantDataEncryptionService'
import { EncryptionUnavailableError, isEncryptionUnavailableError } from './encryptionUnavailableError'
import { resolveEncryptionRetryAfterSeconds } from './kms'
import { isTenantDataEncryptionEnabled, resolveEncryptionUnavailablePolicy } from './toggles'
import { requireServiceWriteDek, resolveServiceCurrentReadDek } from './serviceKeys'

const logger = createLogger('shared').child({ component: 'encryption' })

/**
 * Custom field kinds that ALWAYS round-trip as a string. The encrypt path
 * stores raw strings unwrapped, so blindly running `JSON.parse` on the
 * decrypted payload coerces text values like `"123"` or `"true"` back into
 * numbers/booleans (issue #1734). For these kinds, callers MUST pass the
 * `kind` option so we keep the decrypted value as a string.
 *
 * Numeric (`integer`/`float`) and `boolean` kinds rely on JSON round-trip
 * because the encrypt path JSON-stringifies the typed value before storage.
 * Omitting the kind preserves legacy round-trip behavior for backward
 * compatibility.
 */
const STRING_TYPED_CUSTOM_FIELD_KINDS = new Set([
  'text',
  'multiline',
  'select',
  'currency',
  'dictionary',
  'phone',
  'email',
  'url',
  'string',
])

export type DecryptCustomFieldOptions = {
  /** Field kind, e.g. from `CustomFieldDef.kind`. When string-typed, the helper preserves the decrypted string verbatim. */
  kind?: string | null
  writeContext?: EncryptCustomFieldOptions
  /** Set to `false` when an encrypted value has no read key or stays sealed after every read key. Plaintext never changes it. */
  status?: DecryptStatus
}

function shouldPreserveAsString(kind: string | null | undefined): boolean {
  if (!kind) return false
  return STRING_TYPED_CUSTOM_FIELD_KINDS.has(kind)
}

const serviceCache = new WeakMap<EntityManager, TenantDataEncryptionService>()

export function resolveTenantEncryptionService(
  em: EntityManager,
  provided?: TenantDataEncryptionService | null,
): TenantDataEncryptionService | null {
  if (provided) return provided
  const cached = serviceCache.get(em)
  if (cached) return cached
  const service = new TenantDataEncryptionService(em as any)
  serviceCache.set(em, service)
  return service
}

function isUsableDekKey(key: string | null): boolean {
  return typeof key === 'string' && Buffer.from(key, 'base64').byteLength === 32
}

function writeKeyCacheEntry(tenantId: string): string {
  return `write:${tenantId}`
}

async function resolveReadDekKey(
  service: TenantDataEncryptionService | null,
  tenantId: string | null | undefined,
  cache?: Map<string | null, string | null>,
): Promise<string | null> {
  const scopedTenantId = tenantId ?? null
  if (!service || !isEncryptedReadEnabled(service) || !scopedTenantId) return null
  if (cache?.has(scopedTenantId)) return cache.get(scopedTenantId) ?? null
  const current = await resolveServiceCurrentReadDek(service, scopedTenantId)
  const key = current?.key ?? null
  cache?.set(scopedTenantId, key)
  return key
}

/**
 * The key a custom-field write seals under, through `requireWriteDek` (D7; a replacement service
 * without it goes through the `serviceKeys.ts` bridge, D42): `null` means the
 * `plaintext` policy stores the value as is. A missing key under `reject` throws
 * `EncryptionUnavailableError`; a lookup that fails for another reason is mapped to it.
 */
async function resolveWriteDekKey(
  service: TenantDataEncryptionService | null,
  tenantId: string,
  cache?: Map<string | null, string | null>,
): Promise<string | null> {
  const cacheEntry = writeKeyCacheEntry(tenantId)
  if (cache?.has(cacheEntry)) {
    const cached = cache.get(cacheEntry) ?? null
    if (isUsableDekKey(cached)) return cached
  }
  if (!service) {
    if (resolveEncryptionUnavailablePolicy() === 'plaintext') return null
    throw new EncryptionUnavailableError({ retryAfterSeconds: retryAfterSeconds() })
  }
  let dek: Awaited<ReturnType<TenantDataEncryptionService['requireWriteDek']>>
  try {
    dek = await requireServiceWriteDek(service, tenantId)
  } catch (error) {
    cache?.set(cacheEntry, null)
    if (isEncryptionUnavailableError(error)) throw error
    throw new EncryptionUnavailableError({ cause: error, retryAfterSeconds: retryAfterSeconds() })
  }
  const key = dek?.key ?? null
  if (!isUsableDekKey(key)) {
    if (key !== null) {
      cache?.set(cacheEntry, null)
      throw new EncryptionUnavailableError({ retryAfterSeconds: retryAfterSeconds() })
    }
    return null
  }
  cache?.set(cacheEntry, key)
  if (cache && !cache.get(tenantId)) cache.set(tenantId, key)
  return key
}

function retryAfterSeconds(): number | null {
  return resolveEncryptionRetryAfterSeconds()
}

/** @internal Seeds a per-call key cache with the write key a caller already resolved. */
export function seedWriteKeyCache(cache: Map<string | null, string | null>, tenantId: string, key: string): void {
  cache.set(writeKeyCacheEntry(tenantId), key)
}

// Throttle rejection warnings by tenant, entity and field until the tenant's key recovers.
const ENCRYPTION_UNAVAILABLE_WARN_CAP = 5000
const unavailableWarnings = new Set<string>()

/** Test seam for the process-global write warning cache. */
export function resetEncryptedFieldPlaintextFallbackWarnCache(): void {
  unavailableWarnings.clear()
}

function clearEncryptionUnavailableWarnings(tenantId: string): void {
  if (!unavailableWarnings.size) return
  const prefix = `${tenantId}|`
  for (const warnKey of unavailableWarnings) {
    if (warnKey.startsWith(prefix)) unavailableWarnings.delete(warnKey)
  }
}

function warnOnEncryptionUnavailable(tenantId: string, options?: EncryptCustomFieldOptions): void {
  try {
    const entity = options?.entityId ?? null
    const field = options?.fieldKey ?? null
    const warnKey = `${tenantId}|${entity ?? 'unknown'}|${field ?? 'unknown'}`
    if (unavailableWarnings.has(warnKey)) return
    if (unavailableWarnings.size >= ENCRYPTION_UNAVAILABLE_WARN_CAP) {
      const oldest = unavailableWarnings.values().next().value
      if (oldest !== undefined) unavailableWarnings.delete(oldest)
    }
    unavailableWarnings.add(warnKey)
    logger.warn('Encrypted custom field write rejected because the tenant key is unavailable', {
      tenantId,
      entity,
      field,
      hint: 'Restore tenant encryption key access and retry the write.',
    })
  } catch {
    // Preserve the write error if the diagnostic fails.
  }
}

export type EncryptCustomFieldOptions = {
  /** Entity the value belongs to, e.g. `customers:person`. Used only to identify the field in diagnostics. */
  entityId?: string | null
  /** Custom field key, e.g. from `CustomFieldDef.key`. Used only to identify the field in diagnostics. */
  fieldKey?: string | null
}

function rejectEncryptedWrite(
  tenantId: string,
  options?: EncryptCustomFieldOptions,
  cause?: unknown,
): never {
  warnOnEncryptionUnavailable(tenantId, options)
  if (isEncryptionUnavailableError(cause)) throw cause
  throw new EncryptionUnavailableError({ cause, retryAfterSeconds: retryAfterSeconds() })
}

/**
 * Seals a custom-field value with the tenant's write key. Without one the value follows
 * `OM_ENCRYPTION_UNAVAILABLE_POLICY` (D7): `reject` throws a 503 `EncryptionUnavailableError` with
 * `Retry-After`, `plaintext` stores it as is.
 */
export async function encryptCustomFieldValue(
  value: unknown,
  tenantId: string | null | undefined,
  service: TenantDataEncryptionService | null,
  cache?: Map<string | null, string | null>,
  options?: EncryptCustomFieldOptions,
): Promise<unknown> {
  if (value === undefined || value === null || !tenantId || !isTenantDataEncryptionEnabled()) return value

  let key: string | null
  try {
    key = await resolveWriteDekKey(service, tenantId, cache)
  } catch (error) {
    if (isEncryptionUnavailableError(error)) rejectEncryptedWrite(tenantId, options, error)
    throw error
  }
  if (!key) return value
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  const encrypted = encryptWithAesGcm(serialized, key).value
  clearEncryptionUnavailableWarnings(tenantId)
  return encrypted
}

/**
 * @internal Opens a value the current tenant key could not, with the tenant's other read keys
 * (`TenantDataEncryptionService.getReadDeks`), e.g. a value sealed with the env fallback key
 * during a Vault outage. Returns the serialized plaintext, or `null` when no key opens it. A
 * caller that decrypted with a key other than the current one (rotation pins the old key) gets
 * `null`, so its explicit choice is never second-guessed.
 */
export async function decryptWithOtherReadKeys(
  value: unknown,
  tenantId: string | null | undefined,
  service: TenantDataEncryptionService | null,
  triedKey: string,
): Promise<string | null> {
  if (!service || !tenantId || typeof service.getReadDeks !== 'function' || !isEncryptedPayloadShape(value)) return null
  const [current, ...others] = await service.getReadDeks(tenantId)
  if (!current || current.key !== triedKey) return null
  for (const dek of others) {
    const decrypted = decryptWithAesGcm(value, dek.key)
    if (decrypted !== null) return decrypted
  }
  return null
}

/**
 * A sealed custom-field value that no read key opened fails closed when its key is unavailable
 * (`TenantDataEncryptionService.assertSealedReadAllowed`); a replacement service without the
 * method keeps the stored value.
 */
function assertSealedValueReadable(
  service: TenantDataEncryptionService | null,
  tenantId: string | null | undefined,
  options?: DecryptCustomFieldOptions,
): void {
  if (!service || !tenantId || typeof service.assertSealedReadAllowed !== 'function') return
  try {
    service.assertSealedReadAllowed(tenantId)
  } catch (error) {
    if (options?.writeContext && isTenantDataEncryptionEnabled()) rejectEncryptedWrite(tenantId, options.writeContext, error)
    throw error
  }
}

export async function decryptCustomFieldValue(
  value: unknown,
  tenantId: string | null | undefined,
  service: TenantDataEncryptionService | null,
  cache?: Map<string | null, string | null>,
  options?: DecryptCustomFieldOptions,
): Promise<unknown> {
  if (value === undefined || value === null || typeof value !== 'string') return value
  const keyLookupAttempted = Boolean(tenantId && isEncryptedReadEnabled(service))
  const status = options?.status
  const keepSealed = () => {
    if (status) status.readKeyAvailable = false
    return value
  }
  let key: string | null
  try {
    key = await resolveReadDekKey(service, tenantId, cache)
  } catch (error) {
    if (tenantId && options?.writeContext && isTenantDataEncryptionEnabled()) {
      rejectEncryptedWrite(tenantId, options.writeContext, error)
    }
    if (isUnavailableKeyLookupKept(error) && isEncryptedPayloadShape(value)) return keepSealed()
    throw error
  }
  if (!key) {
    if (keyLookupAttempted && isEncryptedPayloadShape(value)) {
      keepSealed()
      assertSealedValueReadable(service, tenantId, options)
      return value
    }
    return value
  }
  let decrypted: string | null
  try {
    decrypted = decryptWithAesGcm(value, key) ?? await decryptWithOtherReadKeys(value, tenantId, service, key)
  } catch (error) {
    if (isUnavailableKeyLookupKept(error)) return keepSealed()
    throw error
  }
  if (decrypted === null) {
    if (isEncryptedPayloadShape(value)) {
      keepSealed()
      assertSealedValueReadable(service, tenantId, options)
      return value
    }
    return value
  }
  if (shouldPreserveAsString(options?.kind ?? null)) return decrypted
  try {
    return JSON.parse(decrypted)
  } catch {
    return decrypted
  }
}
