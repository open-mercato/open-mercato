import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { CustomerDealPersonLink, CustomerInteraction } from '../data/entities'

const ID_CHUNK_SIZE = 1000

async function countReadableIds(recordAccess: RecordReadGuard, entityId: string, ids: readonly string[]): Promise<number> {
  const unique = Array.from(new Set(ids))
  let total = 0
  for (let offset = 0; offset < unique.length; offset += ID_CHUNK_SIZE) {
    total += (await recordAccess.filterIds(entityId, unique.slice(offset, offset + ID_CHUNK_SIZE))).length
  }
  return total
}

/** Counts only the interactions the caller may read, so restricted deals do not leak through totals. */
export async function countReadableInteractions(
  em: EntityManager,
  recordAccess: RecordReadGuard,
  where: FilterQuery<CustomerInteraction>,
): Promise<number> {
  const scope = await recordAccess.ormScope(E.customers.customer_interaction, em, CustomerInteraction)
  if (scope.kind === 'unrestricted') return em.count(CustomerInteraction, where)
  if (scope.kind === 'deny') return 0
  if (scope.kind === 'filter') {
    return em.count(CustomerInteraction, { $and: [where, scope.filter] } as FilterQuery<CustomerInteraction>)
  }
  const rows = await em.find(CustomerInteraction, where, { fields: ['id'] })
  return countReadableIds(recordAccess, E.customers.customer_interaction, rows.map((row) => row.id))
}

/** Counts the live deals linked to a person that the caller may read. */
export async function countReadablePersonDeals(
  em: EntityManager,
  recordAccess: RecordReadGuard,
  personId: string,
): Promise<number> {
  const where: FilterQuery<CustomerDealPersonLink> = { person: personId, deal: { deletedAt: null } }
  if (!recordAccess.isActive) return em.count(CustomerDealPersonLink, where)
  const links = await em.find(CustomerDealPersonLink, where, { fields: ['deal'] })
  return countReadableIds(recordAccess, E.customers.customer_deal, links.map((link) => link.deal.id))
}
