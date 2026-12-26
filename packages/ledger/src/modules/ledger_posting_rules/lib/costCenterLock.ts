import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CostCenter } from '../data/entities'

export async function lockLiveCostCenter(
  em: EntityManager,
  costCenterId: string,
  scope: { organizationId: string; tenantId: string },
  lockMode: LockMode.PESSIMISTIC_WRITE | LockMode.PESSIMISTIC_READ,
): Promise<CostCenter | null> {
  return em.findOne(
    CostCenter,
    { id: costCenterId, organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null },
    { lockMode, refresh: true },
  )
}
