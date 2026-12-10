import type { TenantDek } from './kms'
import type { EncryptionKeyScope } from '../../modules/encryption'
import { tryGetModules } from '../modules/registry'
import { isTenantDataEncryptionEnabled } from './toggles'
import {
  answerMissingWriteDek,
  forgetPlaintextWriteWarning,
  isUsableWriteDek,
  type RequireWriteDekOptions,
} from './tenantDataEncryptionService'

/**
 * @internal Compatibility bridge for a `tenantEncryptionService` registered in DI by an app or third-party
 * module. A replacement written before `getReadDeks`/`getWriteDek` existed implements only
 * `getDek`; reads and writes keep using that one key. Remove together with `getDek`, no earlier
 * than 0.14.0.
 */
export type TenantKeyService = {
  getDek?(keyId: string | null | undefined): Promise<TenantDek | null>
  getWriteDek?(keyId: string | null | undefined): Promise<TenantDek | null>
  getReadDeks?(keyId: string | null | undefined): Promise<TenantDek[]>
  getStrictReadDeks?(keyId: string | null | undefined): Promise<TenantDek[]>
  getCurrentReadDek?(keyId: string | null | undefined): Promise<TenantDek | null>
}

function missingKeyAccessor(): Error {
  return new Error('[internal] tenantEncryptionService implements neither the key accessors nor getDek()')
}

export function canResolveServiceReadDeks(service: TenantKeyService): boolean {
  return typeof service.getReadDeks === 'function' || typeof service.getDek === 'function'
}

export function canResolveServiceWriteDek(service: TenantKeyService): boolean {
  return typeof service.getWriteDek === 'function' || typeof service.getDek === 'function'
}

export async function resolveServiceWriteDek(
  service: TenantKeyService,
  keyId: string | null | undefined,
): Promise<TenantDek | null> {
  if (typeof service.getWriteDek === 'function') return service.getWriteDek(keyId)
  if (typeof service.getDek === 'function') return service.getDek(keyId)
  throw missingKeyAccessor()
}

export async function resolveServiceReadDeks(
  service: TenantKeyService,
  keyId: string | null | undefined,
  options?: { strictPrimary?: boolean },
): Promise<TenantDek[]> {
  if (options?.strictPrimary === true && typeof service.getStrictReadDeks === 'function') {
    return service.getStrictReadDeks(keyId)
  }
  if (typeof service.getReadDeks === 'function') return service.getReadDeks(keyId)
  if (typeof service.getDek !== 'function') throw missingKeyAccessor()
  const dek = await service.getDek(keyId)
  return dek ? [dek] : []
}

export async function resolveServiceCurrentReadDek(
  service: TenantKeyService,
  keyId: string | null | undefined,
): Promise<TenantDek | null> {
  if (typeof service.getCurrentReadDek === 'function') return service.getCurrentReadDek(keyId)
  return (await resolveServiceReadDeks(service, keyId))[0] ?? null
}

/**
 * @internal The write side of the bridge (D42): a replacement written before Phase 2 may lack
 * `requireWriteDek`, `runWithPinnedWriteDek`, `resolveWriteDecision` and `sealWithWriteDecision`.
 * Callers go through the helpers below instead of requiring those methods.
 */
export type WriteKeyService = TenantKeyService & {
  createDek?(keyId: string): Promise<TenantDek | null>
  provisionNewScopeDek?(keyId: string): Promise<TenantDek | null>
  requireWriteDek?(keyId: string | null | undefined, options?: RequireWriteDekOptions): Promise<TenantDek | null>
  runWithPinnedWriteDek?<T>(keyId: string | null | undefined, fn: () => Promise<T> | T): Promise<T>
  isKmsConfigured?(): boolean
}

export async function provisionNewScopeWriteDek(service: WriteKeyService, keyId: string): Promise<TenantDek | null> {
  if (service.provisionNewScopeDek) return service.provisionNewScopeDek(keyId)
  return requireServiceWriteDek(service, keyId, { provisionFirst: true })
}

/**
 * The key a write for `keyId` seals under, with the answer of `requireWriteDek`: the service's own
 * `requireWriteDek` when it has one; otherwise `getWriteDek`/`getDek`, then `createDek` when that
 * found nothing and provisioning is allowed (not a preview). A throw counts as no key. Without
 * `requireWriteDek`, `provisionFirst` changes nothing: `createDek` still runs only after the lookup.
 * With no usable key: `null` for a preview (`createIfMissing: false`), `EncryptionUnavailableError`
 * under `reject` (or for a secret, or a selected KMS driver), `null` with the warning under `plaintext`.
 */
export async function requireServiceWriteDek(
  service: WriteKeyService,
  keyId: string | null | undefined,
  options?: RequireWriteDekOptions,
): Promise<TenantDek | null> {
  if (typeof service.requireWriteDek === 'function') return service.requireWriteDek(keyId, options)
  if (!isTenantDataEncryptionEnabled() || !keyId) return null
  const preview = options?.createIfMissing === false
  let cause: unknown
  let dek: TenantDek | null = null
  try {
    dek = canResolveServiceWriteDek(service) ? await resolveServiceWriteDek(service, keyId) : null
  } catch (err) {
    cause = err
  }
  const found = dek !== null && dek !== undefined
  if (!isUsableWriteDek(dek)) dek = null
  if (!found && cause === undefined && !preview && typeof service.createDek === 'function') {
    try {
      dek = await service.createDek(keyId)
    } catch (err) {
      cause = err
    }
    if (!isUsableWriteDek(dek)) dek = null
  }
  if (dek) {
    forgetPlaintextWriteWarning(keyId)
    return dek
  }
  if (preview) return null
  return answerMissingWriteDek(keyId, options, cause)
}

/**
 * Runs `fn` with the write key of `keyId` pinned through the service's `runWithPinnedWriteDek`. A
 * replacement without it gets the same check once (`requireServiceWriteDek`: under `reject` with no
 * key it throws before `fn` runs), then `fn` runs unpinned.
 */
export async function runWithServiceWritePin<T>(
  service: WriteKeyService,
  keyId: string | null | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  if (!isTenantDataEncryptionEnabled() || !keyId) return await fn()
  if (typeof service.runWithPinnedWriteDek === 'function') return service.runWithPinnedWriteDek(keyId, fn)
  await requireServiceWriteDek(service, keyId)
  return await fn()
}

/**
 * The key scope a declared module `defaultEncryptionMaps` entry gives `entityId`: `system` when it
 * says so, otherwise `tenant`. Used where only encrypted field names are known (D42 subscriber rule).
 */
export function resolveDeclaredEncryptionKeyScope(entityId: string): EncryptionKeyScope {
  const declared = tryGetModules()
    ?.flatMap((module) => module.defaultEncryptionMaps ?? [])
    .find((map) => map.entityId === entityId)
  return declared?.keyScope === 'system' ? 'system' : 'tenant'
}
