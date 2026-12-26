import type { EntityManager } from '@mikro-orm/postgresql'
import {
  createCommandOptimisticLockGuardService,
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'

type Scope = { tenantId: string; organizationId?: string | null; expectedUpdatedAt?: string | null }
const optimisticLock = createCommandOptimisticLockGuardService()

// A row lock alone leaves the first writer racing a second insert. All writers,
// including DELETE, use the same transaction-scoped lock for an override slot.
export async function lockOverride(
  tx: EntityManager, resourceKind: string, scope: Scope, agentId?: string | null,
) {
  const key = JSON.stringify([resourceKind, scope.tenantId, scope.organizationId ?? null, agentId ?? null])
  await tx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [key])
}

export async function checkOverrideVersion(
  resourceKind: string,
  scope: Scope,
  row: { id: string; updatedAt: Date } | null | undefined,
  container?: AppContainer,
  request?: Request,
) {
  const lock = { resourceKind, resourceId: row?.id ?? 'absent', expected: scope.expectedUpdatedAt, request }
  if (!row) {
    enforceRecordGoneIsConflict(lock)
    return
  }
  const input = { ...lock, current: row.updatedAt }
  if (container) await enforceCommandOptimisticLockWithGuards(container, input)
  else await optimisticLock.enforce(input)
}
