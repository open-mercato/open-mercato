import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export { ensureOrganizationScope, ensureSameScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
export { applyLiveProposalCountDelta } from '../lib/liveProposalCount'

export const ASSISTED_SELLING_STORE_SETTINGS_RESOURCE_KIND = 'assisted_selling.store_settings'
export const ASSISTED_SELLING_THREAD_RESOURCE_KIND = 'assisted_selling.thread'
export const ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND = 'assisted_selling.proposal'

/**
 * Wildcard-aware feature check through `rbacService` (spec §6.1, S21), evaluated in the
 * organization of the record the action touches, never with `organizationId: null`.
 */
export async function requireAssistedSellingFeatures(
  ctx: CommandRuntimeContext,
  features: string[],
  organizationId: string,
): Promise<void> {
  const auth = ctx.auth
  if (!auth?.sub || !auth.tenantId) {
    throw new CrudHttpError(403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' })
  }
  const rbac = ctx.container.resolve<RbacService | null>('rbacService')
  const granted =
    !!rbac && (await rbac.userHasAllFeatures(auth.sub, features, { tenantId: auth.tenantId, organizationId }))
  if (!granted) {
    throw new CrudHttpError(403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' })
  }
}

function invalidAssignee(): CrudHttpError {
  return new CrudHttpError(400, { error: 'assisted_selling.errors.invalid_assignee', code: 'invalid_assignee' })
}

/**
 * An assignee other than the caller must be a live staff user of the tenant holding
 * `assisted_selling.threads.participate` in the thread's organization. Unknown, deleted,
 * cross-tenant and ungranted users answer the same `400 invalid_assignee`.
 */
export async function requireAssistedSellingStaffAssignee(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
  assigneeActorId: string,
): Promise<void> {
  const em = ctx.container.resolve<EntityManager>('em').fork()
  const assignee = await findOneWithDecryption(
    em,
    User,
    { id: assigneeActorId, tenantId: scope.tenantId, deletedAt: null },
    undefined,
    scope,
  )
  if (!assignee) throw invalidAssignee()
  const rbac = ctx.container.resolve<RbacService | null>('rbacService')
  const granted =
    !!rbac &&
    (await rbac.userHasAllFeatures(assigneeActorId, ['assisted_selling.threads.participate'], scope))
  if (!granted) throw invalidAssignee()
}

export type VersionedRecord = {
  id: string
  updatedAt?: Date | string | null
}

export async function enforceAssistedSellingOptimisticLock(
  ctx: CommandRuntimeContext,
  record: VersionedRecord | null | undefined,
  resourceKind = ASSISTED_SELLING_STORE_SETTINGS_RESOURCE_KIND,
  expected?: string | Date | null,
): Promise<void> {
  if (!record) return
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind,
    resourceId: record.id,
    current: record.updatedAt ?? null,
    expected: expected ?? undefined,
    request: ctx.request ?? null,
  })
}
