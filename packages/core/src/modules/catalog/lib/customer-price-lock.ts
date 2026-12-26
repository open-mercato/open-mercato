import { LockMode, type FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CatalogProductPrice } from '../data/entities'

type CustomerPriceReference = { customerId?: string | null; tenantId: string; organizationId: string }

export async function lockCatalogPriceCustomers(em: EntityManager, references: CustomerPriceReference[]): Promise<void> {
  if (!em.isInTransaction()) throw new Error('[internal] price reference locks require an active transaction')
  const customerReferences = references.flatMap((reference) => reference.customerId ? [{
    entityId: 'customers:customer_entity', recordId: reference.customerId,
    tenantId: reference.tenantId, organizationId: reference.organizationId,
  }] : [])
  const missing = await lockLiveEntityReferences(em, customerReferences, scopedLiveRecordCheck('customer_entities'))
  if (missing.length) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(409, { error: translate('catalog.customerMerge.customerChanged'), code: 'customer_reference_changed' })
  }
}

export async function lockCatalogPriceWrite(
  em: EntityManager,
  where: FilterQuery<CatalogProductPrice>,
  targets: CustomerPriceReference[] = [],
): Promise<void> {
  if (!em.isInTransaction()) throw new Error('[internal] price writes require an active transaction')
  const before = await findWithDecryption(em, CatalogProductPrice, where, { disableIdentityMap: true })
  await lockCatalogPriceCustomers(em, [...before, ...targets])
  const after = await findWithDecryption(em, CatalogProductPrice, where, { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' } })
  const customerKey = (row: CatalogProductPrice) => `${row.tenantId}:${row.organizationId}:${row.customerId ?? ''}`
  const expected = new Map(before.map((row) => [row.id, customerKey(row)]))
  if (after.length !== before.length || after.some((row) => expected.get(row.id) !== customerKey(row))) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(409, { error: translate('catalog.customerMerge.customerChanged'), code: 'customer_reference_changed' })
  }
}

export async function writeCatalogPrices<T>(em: EntityManager, mutate: () => Promise<T>): Promise<T> {
  let result!: T
  await withAtomicFlush(em, [async () => { result = await mutate() }], { transaction: true, label: 'catalog.customer-price-write' })
  return result
}
