import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerContactPoint, type CustomerEntity } from '../../data/entities'
import type { ContactPointGuards } from './cascadeGuards'
import { CONTACT_POINT_MAX_TOMBSTONES_PER_KIND, type ContactPointKind } from './constants'
import { contactPointReplayConflict } from './errors'

export async function applyTombstoneRetention(
  em: EntityManager, parent: CustomerEntity, kind: ContactPointKind, guards: ContactPointGuards,
): Promise<string[]> {
  const scope = { tenantId: parent.tenantId, organizationId: parent.organizationId }
  const where = { ...scope, entity: parent.id, kind, deletedAt: { $ne: null } }
  const overflow = await em.createQueryBuilder(CustomerContactPoint)
    .select('id')
    .where(where)
    .orderBy({ deletedAt: 'desc', id: 'desc' })
    .offset(CONTACT_POINT_MAX_TOMBSTONES_PER_KIND)
    .execute<Array<{ id: string }>>('all')
  const ids = overflow.map(row => row.id).reverse()
  if (!ids.length) return ids
  for (const id of ids) await guards.child({ operation: 'delete', id })
  const deleted = await em.nativeDelete(CustomerContactPoint, { ...where, id: { $in: ids } })
  if (deleted !== ids.length) throw await contactPointReplayConflict()
  return ids
}
