import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerRole } from '../data/entities'

export function findRoleForUpdate(
  em: EntityManager,
  id: string,
  scope: { tenantId: string | null; organizationId: string | null },
) {
  return findOneWithDecryption(em, CustomerRole, { ...scope, id, deletedAt: null }, {
    lockMode: LockMode.PESSIMISTIC_WRITE,
    refresh: true,
  }, scope)
}

export function nextRoleVersion(current: Date | null): Date {
  return new Date(Math.max(Date.now(), current ? current.getTime() + 1 : 0))
}
