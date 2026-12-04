import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { PickTask } from '../data/entities'

export const NON_CANCELLED_PICK_STATUSES = ['open', 'in_progress', 'done', 'short'] as const

type Scope = { tenantId: string; organizationId: string }

export async function findNonCancelledPickTasks(
  em: EntityManager,
  scope: Scope,
  filter: { reservationId?: string; salesOrderId?: string },
): Promise<PickTask[]> {
  return findWithDecryption(
    em,
    PickTask,
    {
      organizationId: scope.organizationId,
      deletedAt: null,
      status: { $in: [...NON_CANCELLED_PICK_STATUSES] },
      ...(filter.reservationId ? { reservationId: filter.reservationId } : {}),
      ...(filter.salesOrderId ? { salesOrderId: filter.salesOrderId } : {}),
    },
    { orderBy: { id: 'asc' } },
    scope,
  )
}
