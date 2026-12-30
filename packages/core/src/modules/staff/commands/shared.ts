import type { CommandReplayOperation, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { ReplayRbacService } from '@open-mercato/shared/lib/commands/replay-authorization'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { StaffTeamMember, StaffTimeProject } from '../data/entities'
import {
  MANAGE_PROJECTS_FEATURE,
  resolveProjectAccess,
  type ProjectAccess,
} from '../lib/time-tracking/access'
import { resolveAssignmentGraceDaysFromContainer } from '../lib/time-tracking/projectAssignment'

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

export type StaffReplayScope = {
  tenantId: string
  organizationId: string
}

export function isStaffReplaySystemActor(ctx: CommandRuntimeContext): boolean {
  return ctx.systemActor === true && !ctx.auth
}

export function normalizeStaffReplayId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isNonEmptyPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && Object.keys(value).length > 0
}

export function resolveConsistentStaffReplayId(params: {
  operation: CommandReplayOperation
  inputId: unknown
  canonicalIds: readonly unknown[]
}): { ok: true; id: string | null } | { ok: false; id: null } {
  const normalizedInputId = normalizeStaffReplayId(params.inputId)
  const normalizedCanonical = params.canonicalIds
    .map((candidate) => normalizeStaffReplayId(candidate))
    .filter((id): id is string => id !== null)
  const canonicalId = normalizedCanonical[0] ?? null
  if (normalizedCanonical.some((id) => id !== canonicalId)) {
    return { ok: false, id: null }
  }
  if (params.operation === 'redo' && normalizedInputId) {
    if (canonicalId && normalizedInputId !== canonicalId) {
      return { ok: false, id: null }
    }
    return { ok: true, id: normalizedInputId }
  }
  return { ok: true, id: canonicalId ?? normalizedInputId }
}

export function resolveStaffReplayInputRecord(
  logEntry: { commandPayload?: unknown } | null | undefined,
  input?: unknown,
): Record<string, unknown> | null {
  if (isNonEmptyPlainRecord(input)) {
    if ('__redoInput' in input) {
      if (isNonEmptyPlainRecord(input.__redoInput)) {
        return input.__redoInput
      }
    } else {
      const keys = Object.keys(input)
      const isPureUndoEnvelope = keys.length === 1 && keys[0] === 'undo'
      if (!isPureUndoEnvelope) {
        return input
      }
    }
  }
  const commandPayload = logEntry?.commandPayload
  if (isPlainRecord(commandPayload) && isNonEmptyPlainRecord(commandPayload.__redoInput)) {
    return commandPayload.__redoInput
  }
  return null
}

export function resolveStaffReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager {
  if (
    explicitEm
    && typeof explicitEm === 'object'
    && typeof (explicitEm as Partial<EntityManager>).findOne === 'function'
  ) {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  const resolved = ctx.container.resolve('em') as EntityManager
  return typeof resolved.fork === 'function' ? resolved.fork() : resolved
}

export async function throwStaffReplayForbidden(
  key = 'staff.errors.forbidden',
  fallback = 'Forbidden',
): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(403, { error: translate(key, fallback) })
}

export function resolveStaffReplayScope(
  ctx: CommandRuntimeContext,
  tenantId: unknown,
  organizationId: unknown,
): StaffReplayScope | null {
  const normalizedTenantId = normalizeStaffReplayId(tenantId)
  const normalizedOrganizationId = normalizeStaffReplayId(organizationId)
  if (!normalizedTenantId || !normalizedOrganizationId) return null
  try {
    ensureTenantScope(ctx, normalizedTenantId)
    ensureOrganizationScope(ctx, normalizedOrganizationId)
  } catch {
    return null
  }
  return {
    tenantId: normalizedTenantId,
    organizationId: normalizedOrganizationId,
  }
}

export async function hasStaffReplayFeature(
  ctx: CommandRuntimeContext,
  feature: string,
  scope: StaffReplayScope,
  em?: EntityManager,
): Promise<boolean> {
  if (isStaffReplaySystemActor(ctx)) return true
  const userId = normalizeStaffReplayId(ctx.auth?.sub)
  if (!userId) return false
  let rbac: ReplayRbacService | undefined
  try {
    rbac = ctx.container.resolve('rbacService') as ReplayRbacService | undefined
  } catch {
    return false
  }
  if (!rbac || typeof rbac !== 'object') return false
  try {
    if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function' && em) {
      return (await rbac.userHasAllFeaturesWithEntityManager(em, userId, [feature], scope)) === true
    }
    if (typeof rbac.userHasAllFeatures === 'function') {
      return (await rbac.userHasAllFeatures(userId, [feature], scope)) === true
    }
    return false
  } catch (err) {
    try {
      createLogger('staff').warn('Failed to evaluate staff replay feature check', {
        feature,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        error: err instanceof Error ? err.message : String(err),
      })
      getTelemetryRuntime()?.reportError(err, {
        module: 'staff',
        code: 'staff.replay_feature_check_failed',
        attributes: { feature },
      })
    } catch {
      // Never allow logging/telemetry failures to weaken the fail-closed denial
    }
    return false
  }
}

export async function resolveStaffReplayProjectAccess(
  ctx: CommandRuntimeContext,
  scope: StaffReplayScope,
  em: EntityManager,
): Promise<ProjectAccess> {
  const userId = normalizeStaffReplayId(ctx.auth?.sub)
  if (!userId) {
    return { canManageAll: false, projectIds: [], staffMemberId: null }
  }
  const canManageAll = await hasStaffReplayFeature(ctx, MANAGE_PROJECTS_FEATURE, scope, em)
  const assignmentGraceDays = await resolveAssignmentGraceDaysFromContainer(ctx.container, scope.tenantId)
  return resolveProjectAccess({
    em,
    userId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    canManageAll,
    assignmentGraceDays,
  })
}
