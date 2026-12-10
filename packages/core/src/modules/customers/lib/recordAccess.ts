import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

export type CustomerParentRefs = { entityId?: string | null; dealId?: string | null }

export async function canReadCustomerParents(access: RecordReadGuard, refs: CustomerParentRefs): Promise<boolean> {
  if (!access.isActive) return true
  if (refs.entityId && !(await access.canRead(E.customers.customer_entity, refs.entityId))) return false
  if (refs.dealId && !(await access.canRead(E.customers.customer_deal, refs.dealId))) return false
  return true
}

export async function filterRowsByCustomerParents<T>(
  access: RecordReadGuard,
  rows: T[],
  readRefs: (row: T) => CustomerParentRefs,
): Promise<T[]> {
  if (!access.isActive || rows.length === 0) return rows
  const refs = rows.map(readRefs)
  const entityIds = refs.map((ref) => ref.entityId).filter((id): id is string => typeof id === 'string' && id.length > 0)
  const dealIds = refs.map((ref) => ref.dealId).filter((id): id is string => typeof id === 'string' && id.length > 0)
  const [readableEntityIds, readableDealIds] = await Promise.all([
    access.filterIds(E.customers.customer_entity, Array.from(new Set(entityIds))),
    access.filterIds(E.customers.customer_deal, Array.from(new Set(dealIds))),
  ])
  const entitySet = new Set(readableEntityIds)
  const dealSet = new Set(readableDealIds)
  return rows.filter((_row, index) => {
    const ref = refs[index]
    if (ref.entityId && !entitySet.has(ref.entityId)) return false
    if (ref.dealId && !dealSet.has(ref.dealId)) return false
    return true
  })
}
