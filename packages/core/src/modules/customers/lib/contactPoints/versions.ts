import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity } from '../../data/entities'

export function nextVersion(previous: Date | null | undefined, now = new Date()): Date {
  return new Date(Math.max(now.getTime(), previous ? previous.getTime() + 1 : -Infinity))
}

export async function advanceParentVersion(
  em: EntityManager, parent: CustomerEntity, lockedPrevious: Date, now?: Date,
): Promise<Date> {
  const scope = { tenantId: parent.tenantId, organizationId: parent.organizationId }
  const where = { id: parent.id, ...scope }
  await em.flush()
  const updatedAt = nextVersion(lockedPrevious, now ?? new Date())
  const affected = await em.nativeUpdate(CustomerEntity, where, { updatedAt })
  if (affected !== 1) throw new Error('[internal] Locked contact point parent disappeared')
  const refreshed = await findOneWithDecryption(em, CustomerEntity, where, { refresh: true }, scope)
  if (!refreshed) throw new Error('[internal] Locked contact point parent disappeared')
  return refreshed.updatedAt
}
