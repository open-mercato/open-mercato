import { resolveEncryptionMode, resolveReadDeks, type KmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'

/**
 * @internal Where the pin's write memo comes from: the DI `tenantEncryptionService`'s
 * `requireWriteDek(tenantId, { secret: true })`, whose key maps are process-wide (D55). It may throw
 * (no key available); the pin memoizes that failure too.
 */
export type TenantWriteDekSource = (tenantId: string) => Promise<TenantDek | null>

/**
 * @internal A `KmsService` for one OAuth grant operation, split into a write memo and read members
 * (D56). `requireWriteDek(tenantId)` resolves the write key lazily, once, through the
 * {@link TenantWriteDekSource}, so the encrypts under one Grant Lock use the same key (App Spec I6);
 * only the save path calls it. The read members (`getTenantDek`, `getTenantReadDeks`,
 * `getCachedTenantDek`) never create a key: reads gate on the `readCredentialRowLayered` outcome.
 */
export type TenantDekPin = KmsService & {
  requireWriteDek(tenantId: string | null | undefined): Promise<TenantDek | null>
}

type WriteEntry = { dek: TenantDek | null; error: unknown; failed: boolean }

/**
 * @internal Wraps one `KmsService` for one operation. The write memo answers every
 * `requireWriteDek(tenantId)` from the first resolution of `writeDek` (a failed resolution rethrows
 * its error with no further call). The read members never provision: `getTenantDek` and
 * `createTenantDek` answer the memoized write key when the save path already resolved it and
 * otherwise the wrapped KMS's current read key (listed once per tenant); `getTenantReadDeks`
 * (memoized write key first, then the wrapped read keys, listed once per tenant) and
 * `getCachedTenantDek` (forwarded: a write key is no proof that the current key is in hand, since
 * until 3c it may be the derived key) exist only when the wrapped KMS
 * defines them, so a single-key KMS stays single-key behind the pin. `readKeyListingIsComplete` is
 * forwarded. Only the encryption toggle is checked first; `kms.isHealthy()` decides nothing.
 */
export function pinTenantDek(kms: KmsService, writeDek: TenantWriteDekSource): TenantDekPin {
  const writes = new Map<string, Promise<WriteEntry>>()

  function writeEntryFor(tenantId: string): Promise<WriteEntry> {
    const existing = writes.get(tenantId)
    if (existing) return existing
    const resolving = writeDek(tenantId).then(
      (dek): WriteEntry => ({ dek: dek?.key ? dek : null, error: null, failed: false }),
      (error: unknown): WriteEntry => ({ dek: null, error, failed: true }),
    )
    writes.set(tenantId, resolving)
    return resolving
  }

  async function memoizedWriteDek(tenantId: string): Promise<TenantDek | null> {
    const entry = writes.get(tenantId)
    return entry ? (await entry).dek : null
  }

  const listed = new Map<string, Promise<TenantDek[]>>()

  function wrappedReadDeks(tenantId: string): Promise<TenantDek[]> {
    const existing = listed.get(tenantId)
    if (existing) return existing
    const listing = resolveReadDeks(kms, tenantId)
    listed.set(tenantId, listing)
    return listing
  }

  async function readDek(tenantId: string): Promise<TenantDek | null> {
    if (resolveEncryptionMode(kms) === 'disabled') return null
    const memo = await memoizedWriteDek(tenantId)
    if (memo) return memo
    return (await wrappedReadDeks(tenantId))[0] ?? null
  }

  const readMembers: Pick<KmsService, 'getTenantReadDeks' | 'getCachedTenantDek'> = {}
  if (typeof kms.getTenantReadDeks === 'function') {
    readMembers.getTenantReadDeks = async (tenantId: string): Promise<TenantDek[]> => {
      if (resolveEncryptionMode(kms) === 'disabled') return []
      const memo = await memoizedWriteDek(tenantId)
      const others = await wrappedReadDeks(tenantId)
      const deks: TenantDek[] = memo ? [memo] : []
      for (const dek of others) {
        if (dek?.key && !deks.some((existing) => existing.key === dek.key)) deks.push(dek)
      }
      return deks
    }
  }
  const wrappedGetCachedTenantDek = kms.getCachedTenantDek?.bind(kms)
  if (wrappedGetCachedTenantDek) {
    readMembers.getCachedTenantDek = (tenantId: string) => wrappedGetCachedTenantDek(tenantId)
  }

  return {
    ...readMembers,
    ...(kms.readKeyListingIsComplete === true ? { readKeyListingIsComplete: true } : {}),
    async requireWriteDek(tenantId: string | null | undefined): Promise<TenantDek | null> {
      if (!tenantId || resolveEncryptionMode(kms) === 'disabled') return null
      const entry = await writeEntryFor(tenantId)
      if (entry.failed) throw entry.error
      return entry.dek
    },
    getTenantDek: readDek,
    createTenantDek: readDek,
    isHealthy: () => kms.isHealthy(),
    invalidateDek: (tenantId: string) => kms.invalidateDek?.(tenantId),
  }
}
