import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { StaffTeamMember, StaffTimeProject } from '../data/entities'

export { ensureOrganizationScope, ensureTenantScope, extractUndoPayload }

export type StaffCommandScope = {
  tenantId: string | null
  organizationId: string | null
  requireTenant: boolean
  requireOrganization: boolean
  organizationIds?: string[]
}

function deriveActorScope(ctx: CommandRuntimeContext): StaffCommandScope | null {
  const isPrivilegedActor = ctx.auth?.isSuperAdmin === true || ctx.systemActor === true
  const scope = ctx.organizationScope
  const tenantId = ctx.auth?.tenantId ?? scope?.tenantId ?? null
  const selected = ctx.selectedOrganizationId ?? scope?.selectedId ?? null
  const organizationId = selected ?? (!scope && !isPrivilegedActor ? ctx.auth?.orgId ?? null : null)
  const filter = scope ? scope.filterIds : ctx.organizationIds
  const allowed = scope?.allowedIds
  const organizationIds = filter?.filter((id) => !allowed || allowed.includes(id)) ?? allowed
  if (scope?.selectionRejected || (tenantId && scope?.tenantId && scope.tenantId !== tenantId)
    || (organizationId && organizationIds && !organizationIds.includes(organizationId))) {
    return null
  }
  return {
    tenantId,
    organizationId,
    requireTenant: !isPrivilegedActor,
    requireOrganization: !isPrivilegedActor && !scope && !organizationIds,
    ...(!organizationId && organizationIds ? { organizationIds } : {}),
  }
}

/** Preserve the synchronous API for callers that translate at the HTTP boundary. */
export function commandActorScope(ctx: CommandRuntimeContext): StaffCommandScope {
  const scope = deriveActorScope(ctx)
  if (!scope) throw new CrudHttpError(403, { error: 'staff.errors.forbidden' })
  return scope
}

/** Custom routes can forward a command's error body directly. Resolve the locale only on denial. */
export async function resolveCommandActorScope(ctx: CommandRuntimeContext): Promise<StaffCommandScope> {
  const scope = deriveActorScope(ctx)
  if (scope) return scope
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(403, { error: translate('staff.errors.forbidden', 'Forbidden') })
}

export function explicitStaffCommandScope(tenantId: string | null, organizationId: string | null): StaffCommandScope {
  return {
    tenantId,
    organizationId,
    requireTenant: true,
    requireOrganization: true,
  }
}

export function commandInputScope(ctx: CommandRuntimeContext, tenantId: string, organizationId: string): StaffCommandScope {
  if (ctx.auth?.isSuperAdmin === true || ctx.systemActor === true) {
    return explicitStaffCommandScope(tenantId, organizationId)
  }

  ensureTenantScope(ctx, tenantId)
  ensureOrganizationScope(ctx, organizationId)

  const actorTenantId = ctx.auth?.tenantId ?? ctx.organizationScope?.tenantId ?? null
  if (!actorTenantId || actorTenantId !== tenantId) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }

  if (!ctx.organizationScope) {
    const currentOrganizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
    if (!currentOrganizationId || currentOrganizationId !== organizationId) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
  }

  return explicitStaffCommandScope(tenantId, organizationId)
}

export function applyScopeToWhere<TEntity extends object>(
  where: FilterQuery<TEntity>,
  scope: StaffCommandScope,
): FilterQuery<TEntity> {
  const scoped = { ...(where as Record<string, unknown>) }
  if (scope.requireTenant || scope.tenantId !== null) scoped.tenantId = scope.tenantId
  if (scope.organizationIds) scoped.organizationId = { $in: scope.organizationIds }
  else if (scope.requireOrganization || scope.organizationId !== null) scoped.organizationId = scope.organizationId
  return scoped as FilterQuery<TEntity>
}

export function scopeForDecryption(scope: StaffCommandScope): { tenantId: string | null; organizationId: string | null } {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}

export type StaffSnapshotScope = {
  tenantId?: string | null
  organizationId?: string | null
}

type StaffSnapshotScopeSource = {
  tenantId?: string | null
  organizationId?: string | null
}

const NULL_DECRYPTION_SCOPE = { tenantId: null, organizationId: null } as const

export function staffSnapshotScopeFromContext(ctx: CommandRuntimeContext): StaffSnapshotScope | null {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) return null
  return { tenantId }
}

export function staffSnapshotScopeFromSnapshot(source: StaffSnapshotScopeSource | null | undefined): StaffSnapshotScope | null {
  if (!source?.tenantId || !source.organizationId) return null
  return { tenantId: source.tenantId, organizationId: source.organizationId }
}

export function scopedStaffSnapshotWhere(id: string, scope?: StaffSnapshotScope | null) {
  const where: { id: string; tenantId?: string; organizationId?: string } = { id }
  if (scope?.tenantId) where.tenantId = scope.tenantId
  if (scope?.organizationId) where.organizationId = scope.organizationId
  return where
}

export function staffSnapshotDecryptionScope(scope?: StaffSnapshotScope | null) {
  if (!scope) return NULL_DECRYPTION_SCOPE
  return {
    tenantId: scope.tenantId ?? null,
    organizationId: scope.organizationId ?? null,
  }
}

export async function requireTeamMember(
  em: EntityManager,
  memberId: string,
  scope: StaffCommandScope,
  message?: string,
): Promise<StaffTeamMember> {
  const member = await findOneWithDecryption(
    em,
    StaffTeamMember,
    applyScopeToWhere<StaffTeamMember>({ id: memberId, deletedAt: null }, scope),
    undefined,
    scopeForDecryption(scope),
  )
  if (member) return member
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(404, {
    error: message ?? translate('staff.teamMembers.form.errors.notFound', 'Team member not found.'),
  })
}

/**
 * Ensures a supplied `authorUserId` resolves to a live user belonging to the
 * record's tenant scope. Mirrors `customers/lib/interactionUsers.ts`
 * (`requireInteractionUsersInScope`): fails closed when either `tenantId` or
 * `organizationId` is missing, filters by `{ id, tenantId, deletedAt: null }`,
 * and preserves tenant-wide attribution across home organizations within the
 * same tenant.
 */
export async function requireAuthorUserInScope(
  em: EntityManager,
  userId: string,
  scope: StaffSnapshotScope,
): Promise<void> {
  if (scope.tenantId && scope.organizationId) {
    const user = await findOneWithDecryption(
      em,
      User,
      { id: userId, tenantId: scope.tenantId, deletedAt: null },
      undefined,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
    if (user) return
  }
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate('auth.users.form.errors.notFound', 'User not found'),
  })
}

/**
 * Shared row lock every writer takes before it makes a task live on a project (create,
 * portal intake, restore) or points a support routing rule at one. The fallback-project
 * undo holds the exclusive lock across its checks and the project's soft-delete, so a
 * writer either lands first and the undo sees it, or waits and then sees the project
 * gone. Lock order is always project before rule. MUST run inside the writer's
 * transaction; `null` means the project is not live once the lock is granted.
 */
export async function lockLiveProjectForWrite(
  em: EntityManager,
  timeProjectId: string,
  scope: StaffCommandScope,
): Promise<StaffTimeProject | null> {
  return em.findOne(
    StaffTimeProject,
    applyScopeToWhere<StaffTimeProject>({ id: timeProjectId, deletedAt: null }, scope),
    { lockMode: LockMode.PESSIMISTIC_READ },
  )
}
