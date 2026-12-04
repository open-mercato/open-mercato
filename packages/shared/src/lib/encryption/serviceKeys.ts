import type { TenantDek } from './kms'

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
): Promise<TenantDek[]> {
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
