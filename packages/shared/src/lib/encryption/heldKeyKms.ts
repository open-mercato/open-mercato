import { resolveReadDeks, type KmsService, type TenantDek } from './kms'

/** @internal The part of `TenantDataEncryptionService` that reports the current key the process holds. */
export type HeldCurrentDekSource = {
  getHeldCurrentDek?(keyId: string | null | undefined): TenantDek | null
}

/**
 * @internal Wraps a `KmsService` a reader builds for one request so its reads also count the current
 * key the process already holds in `TenantDataEncryptionService`'s process-wide key maps (D55): the
 * held key is offered first among the read keys and counts as "the current key is in hand"
 * (`getCachedTenantDek`). A read-only view: `getTenantDek` and `createTenantDek` both answer the
 * first read key and never provision. Returns `kms` unchanged when `source` cannot report a
 * held key.
 */
export function withHeldCurrentDek(kms: KmsService, source: HeldCurrentDekSource | null | undefined): KmsService {
  const getHeld = source?.getHeldCurrentDek?.bind(source)
  if (!getHeld) return kms
  const held = (tenantId: string): TenantDek | null => {
    const dek = getHeld(tenantId)
    return dek?.key ? dek : null
  }
  const readDek = async (tenantId: string): Promise<TenantDek | null> =>
    held(tenantId) ?? (await resolveReadDeks(kms, tenantId))[0] ?? null
  const wrapped: KmsService = {
    isHealthy: () => kms.isHealthy(),
    getTenantDek: readDek,
    createTenantDek: readDek,
    invalidateDek: (tenantId) => kms.invalidateDek?.(tenantId),
    getCachedTenantDek: (tenantId) => held(tenantId) ?? kms.getCachedTenantDek?.(tenantId) ?? null,
  }
  const isConfigured = kms.isConfigured?.bind(kms)
  if (isConfigured) {
    wrapped.isConfigured = isConfigured
  }
  const describeMode = kms.describeMode?.bind(kms)
  if (describeMode) {
    wrapped.describeMode = describeMode
  }
  const listReadDeks = kms.getTenantReadDeks?.bind(kms)
  if (listReadDeks) {
    wrapped.getTenantReadDeks = async (tenantId) => {
      const first = held(tenantId)
      const listed = await listReadDeks(tenantId)
      if (!first) return listed
      return [first, ...listed.filter((dek) => dek?.key !== first.key)]
    }
  }
  const listStrictReadDeks = kms.getStrictTenantReadDeks?.bind(kms)
  if (listStrictReadDeks) {
    wrapped.getStrictTenantReadDeks = async (tenantId) => {
      const first = held(tenantId)
      if (first) {
        const listed = listReadDeks ? await listReadDeks(tenantId) : []
        return [first, ...listed.filter((dek) => dek?.key !== first.key)]
      }
      return listStrictReadDeks(tenantId)
    }
  }
  if (kms.readKeyListingIsComplete === true) return { ...wrapped, readKeyListingIsComplete: true }
  return wrapped
}
