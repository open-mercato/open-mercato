import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isUnrestrictedOrganizationScope } from '@open-mercato/shared/lib/auth/organizationAccess'
import type {
  OrganizationScope,
  OrganizationScopeRequest,
  OrganizationScopeService,
} from '@open-mercato/shared/lib/auth/principal-service'

export type ScheduleScopeActor = {
  tenantId?: string | null
  orgId?: string | null
  isSuperAdmin?: boolean
}

export type ScheduleOrganizationScope = Pick<
  OrganizationScope,
  'tenantId' | 'selectedId' | 'filterIds' | 'allowedIds'
>

export type ScheduleRequestScopeContainer = {
  resolve<T = unknown>(token: string): T
}

export type ResolvedScheduleRequestScope = {
  auth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  selectedOrganizationId: string | null
  organizationIds: string[] | null
}

export type ScheduleScopeType = 'system' | 'organization' | 'tenant'

/**
 * The scope columns of a loaded `ScheduledJob` row. Every field is optional because the
 * entity declares them that way (`tenantId?: string | null`), so a required shape here
 * could not accept the row the routes actually load.
 *
 * `undefined` is therefore normalized to `null` on read. That is fail-closed where it
 * matters: an absent `tenantId` classifies the row as system-scoped, which restricts it to
 * super admins rather than widening it. An absent `organizationId` is reachable only when
 * the row explicitly declares `scopeType === 'tenant'`, matching the list endpoint.
 */
export type ScheduleScopeSubject = {
  scopeType?: ScheduleScopeType | null
  tenantId?: string | null
  organizationId?: string | null
}

export type ScheduleAccessDecision = 'allowed' | 'not_found' | 'forbidden'

export type ScheduleAccessOptions = {
  /** Write and trigger actions require access to all organizations for tenant schedules. */
  action?: 'read' | 'write' | 'trigger'
  /**
   * When true (used by mutating/manual-trigger paths such as `scheduler.jobs.trigger`),
   * tenant-wide schedules (`organizationId == null`, `scopeType === 'tenant'`) require
   * unrestricted access across all organizations; restricted callers receive `forbidden`.
   * Read paths omit this flag so read/list visibility stays unchanged.
   */
  requireAllOrganizationsForTenantScope?: boolean
  /**
   * Optional resolved organization id filter list from `CommandRuntimeContext`, used as
   * an additional fail-closed signal when `scope` is omitted by direct non-HTTP callers.
   */
  organizationIds?: readonly string[] | null
}

function normalizeOrganizationIds(ids: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(ids)) return null
  return ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
}

function normalizeOrganizationId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isOrganizationAllowedByScope(
  organizationId: string,
  scope: ScheduleOrganizationScope | null | undefined,
): boolean {
  if (!scope) return true
  const normalizedAllowed = normalizeOrganizationIds(scope.allowedIds)
  if (normalizedAllowed !== null && !normalizedAllowed.includes(organizationId)) {
    return false
  }
  const normalizedFilter = normalizeOrganizationIds(scope.filterIds)
  if (normalizedFilter !== null && !normalizedFilter.includes(organizationId)) {
    return false
  }
  return true
}

/**
 * Resolves the single authorized organization id from a scheduler command/route context
 * without widening back to a home `auth.orgId` that the resolved scope excludes.
 */
export function resolveScopedSchedulerOrganizationId(ctx: {
  auth?: ScheduleScopeActor | null
  selectedOrganizationId?: string | null
  organizationScope?: (ScheduleOrganizationScope & { selectionRejected?: boolean }) | null
  organizationIds?: readonly string[] | null
}): string | null {
  const scope = ctx.organizationScope ?? null
  if (scope?.selectionRejected) return null

  const normalizedFilter = normalizeOrganizationIds(scope?.filterIds)
  const normalizedAllowed = normalizeOrganizationIds(scope?.allowedIds)
  if (
    (normalizedFilter !== null && normalizedFilter.length === 0)
    || (normalizedAllowed !== null && normalizedAllowed.length === 0)
  ) {
    return null
  }

  const selected = normalizeOrganizationId(ctx.selectedOrganizationId) ?? normalizeOrganizationId(scope?.selectedId)
  if (selected) {
    return isOrganizationAllowedByScope(selected, scope) ? selected : null
  }

  const authOrgId = normalizeOrganizationId(ctx.auth?.orgId)
  if (scope) {
    if (authOrgId && isOrganizationAllowedByScope(authOrgId, scope)) {
      return authOrgId
    }
    if (normalizedFilter && normalizedFilter.length === 1) {
      return normalizedFilter[0]
    }
    if (normalizedAllowed && normalizedAllowed.length === 1) {
      return normalizedAllowed[0]
    }
    return null
  }

  const normalizedCtxOrgIds = normalizeOrganizationIds(ctx.organizationIds)
  if (normalizedCtxOrgIds !== null) {
    if (normalizedCtxOrgIds.length === 0) return null
    if (authOrgId && normalizedCtxOrgIds.includes(authOrgId)) return authOrgId
    if (normalizedCtxOrgIds.length === 1) return normalizedCtxOrgIds[0]
    return null
  }

  return authOrgId
}

export function resolveAuthorizedAuthHomeOrganizationId(
  auth: ScheduleScopeActor | null | undefined,
  scope: { allowedIds?: readonly string[] | null; filterIds?: readonly string[] | null } | null | undefined,
): string | null {
  const authOrgId = normalizeOrganizationId(auth?.orgId)
  if (!authOrgId) return null
  if (!scope) return authOrgId
  const normalizedAllowed = normalizeOrganizationIds(scope.allowedIds)
  const normalizedFilter = normalizeOrganizationIds(scope.filterIds)
  if (normalizedAllowed !== null && !normalizedAllowed.includes(authOrgId)) return null
  if (normalizedFilter !== null && !normalizedFilter.includes(authOrgId)) return null
  return authOrgId
}

/**
 * Determines whether an actor has unrestricted access to all organizations in the tenant.
 *
 * - A missing actor fails closed (`false`).
 * - Super admins always satisfy the check.
 * - When a resolved `OrganizationScope` is supplied, explicit empty scopes or a missing
 *   `tenantId` fail closed and non-super-admins must have `allowedIds === null`.
 * - When `scope` is omitted (non-HTTP / direct callers), a missing `actor.tenantId`, any
 *   explicit `organizationIds` array, or a non-null `actor.orgId` fails closed; only a
 *   tenant-bound actor with no organization binding passes.
 */
export function hasAllOrganizationsAccess(
  actor: ScheduleScopeActor | null | undefined,
  scope?: ScheduleOrganizationScope | null,
  organizationIds?: readonly string[] | null,
): boolean {
  if (!actor) return false
  if (actor.isSuperAdmin === true) return true
  if (scope) {
    if (typeof scope.tenantId !== 'string' || scope.tenantId.trim().length === 0) {
      return false
    }
    const normalizedFilterIds = normalizeOrganizationIds(scope.filterIds)
    const normalizedAllowedIds = normalizeOrganizationIds(scope.allowedIds)
    if (
      (normalizedFilterIds !== null && normalizedFilterIds.length === 0)
      || (normalizedAllowedIds !== null && normalizedAllowedIds.length === 0)
    ) {
      return false
    }
    return isUnrestrictedOrganizationScope({
      isSuperAdmin: false,
      allowedOrganizationIds: scope.allowedIds,
    })
  }
  if (typeof actor.tenantId !== 'string' || actor.tenantId.trim().length === 0) {
    return false
  }
  if (Array.isArray(organizationIds)) {
    return false
  }
  return (actor.orgId ?? null) === null
}

/**
 * Resolves the caller's effective organization scope for hand-rolled scheduler routes
 * through the decoupled `organizationScopeService` DI seam (`@open-mercato/shared`).
 *
 * Fails closed by throwing when `organizationScopeService` is unavailable so routes never
 * silently degrade to comparing only the static JWT `auth.orgId`.
 */
export async function resolveScheduleRequestScope(input: {
  container: ScheduleRequestScopeContainer
  auth: NonNullable<AuthContext>
  request: OrganizationScopeRequest
}): Promise<ResolvedScheduleRequestScope> {
  const organizationScopeService = input.container.resolve<OrganizationScopeService>('organizationScopeService')
  if (!organizationScopeService || typeof organizationScopeService.resolveForRequest !== 'function') {
    throw new Error('organizationScopeService is not available in the request container')
  }

  const scope = await organizationScopeService.resolveForRequest({
    auth: input.auth,
    request: input.request,
  })
  const scopedTenantId = scope.tenantId ?? null
  const scopedOrgId = scope.selectedId ?? null
  const scopedAuth: NonNullable<AuthContext> = {
    ...input.auth,
    tenantId: scopedTenantId,
    orgId: scopedOrgId,
  }

  const normalizedFilterIds = normalizeOrganizationIds(scope.filterIds)
  const normalizedAllowedIds = normalizeOrganizationIds(scope.allowedIds)
  const hasExplicitEmptyScope =
    (normalizedFilterIds !== null && normalizedFilterIds.length === 0)
    || (normalizedAllowedIds !== null && normalizedAllowedIds.length === 0)

  let organizationIds: string[] | null
  if (hasExplicitEmptyScope) {
    organizationIds = []
  } else if (scope.filterIds === null) {
    organizationIds = scope.allowedIds === null
      ? null
      : (normalizedAllowedIds && normalizedAllowedIds.length > 0
          ? Array.from(new Set(normalizedAllowedIds))
          : [])
  } else if (normalizedFilterIds !== null && normalizedFilterIds.length > 0) {
    organizationIds = Array.from(new Set(normalizedFilterIds))
  } else if (
    scopedOrgId
    && (scope.allowedIds === null || (normalizedAllowedIds !== null && normalizedAllowedIds.includes(scopedOrgId)))
  ) {
    organizationIds = [scopedOrgId]
  } else {
    organizationIds = []
  }

  return {
    auth: scopedAuth,
    organizationScope: scope,
    selectedOrganizationId: scopedOrgId,
    organizationIds,
  }
}

/**
 * Decides whether an actor may act on a single schedule that was loaded by id alone.
 *
 * Isolation belongs here, on the loaded row, and never in the `where` clause: a
 * system-scoped schedule carries a null `tenantId`, so folding the actor's tenant into the
 * lookup makes that row unmatchable and turns every system-scope check below into dead code.
 * `commands/jobs.ts` (update/delete) and `api/jobs/buildFilters.ts` (list) already model
 * visibility this way.
 *
 * System scope is classified exactly as `ensureCanManageSystemScopedJob` classifies it —
 * `scopeType === 'system' || tenantId == null` — so update, delete, trigger, executions and
 * queue-jobs cannot disagree about what a system-scoped row is. `organizationId` deliberately
 * plays no part in that test: a row with a null tenant is system-scoped whether or not an
 * organization is set, which is how the create validator's scope refinement and the two
 * command guards already read it.
 *
 * `not_found` vs `forbidden` is deliberate. Another tenant's or another organization's
 * schedule answers `not_found`, because a 403 would confirm that the id exists. Only a
 * system-scoped schedule answers `forbidden` — its existence is a property of the
 * deployment, not of a tenant.
 *
 * An unresolved actor tenant fails closed for everyone, super admins included, matching
 * `buildSchedulerJobsFilters`, which returns an unmatchable filter when the tenant is
 * falsy. Such an actor cannot see a tenant-bound schedule in the list either.
 *
 * Super-admin status reads the immutable `isSuperAdmin` flag derived from RoleAcl/UserAcl at
 * session resolution. Never compare role names, which are tenant-mutable and spoofable.
 *
 * Organization isolation uses the resolved `OrganizationScope` when provided:
 * - An explicit empty scope (`filterIds: []` or `allowedIds: []`) fails closed with `not_found`
 *   for every tenant- and organization-bound schedule, matching `buildSchedulerJobsFilters`.
 * - An org-null non-system row is reachable only when `scopeType === 'tenant'`. When
 *   `options.requireAllOrganizationsForTenantScope` is true (manual trigger / mutating access),
 *   a caller without unrestricted all-organizations access receives `forbidden` (403) instead of
 *   `not_found` because tenant-wide schedules are already listed to same-tenant callers.
 * - An org-bound row is allowed when its organization id is permitted by `scope.allowedIds`
 *   (or `allowedIds === null`) and matched by `scope.filterIds` (or `filterIds === null`
 *   under an explicit unrestricted "All organizations" selection where `allowedIds === null`).
 * - When `scope` is omitted (non-HTTP / unit callers), org-bound rows require a non-null
 *   `actor.orgId` equal to `schedule.organizationId`, failing closed when `actor.orgId` is null.
 */
export function resolveScheduleAccess(
  schedule: ScheduleScopeSubject,
  actor: ScheduleScopeActor | null | undefined,
  scope?: ScheduleOrganizationScope | null,
  options?: ScheduleAccessOptions,
): ScheduleAccessDecision {
  const isSuperAdmin = actor?.isSuperAdmin === true
  const scheduleTenantId = schedule.tenantId ?? null
  const actorTenantId = scope ? (scope.tenantId ?? null) : (actor?.tenantId ?? null)

  if (schedule.scopeType === 'system' || scheduleTenantId === null) {
    if (isSuperAdmin) return 'allowed'
    // A row mislabelled `system` while still bound to a tenant must not confirm its
    // existence across a tenant boundary — answering 403 there would tell an actor in one
    // tenant that the id exists in another, which is the disclosure the `not_found`
    // decisions below exist to prevent. Only a genuinely tenant-less row answers 403.
    if (scheduleTenantId !== null && scheduleTenantId !== actorTenantId) return 'not_found'
    return 'forbidden'
  }

  if (actorTenantId === null) return 'not_found'
  if (scheduleTenantId !== actorTenantId) return 'not_found'

  const normalizedFilterIds = normalizeOrganizationIds(scope?.filterIds)
  const normalizedAllowedIds = normalizeOrganizationIds(scope?.allowedIds)
  if (
    (normalizedFilterIds !== null && normalizedFilterIds.length === 0)
    || (normalizedAllowedIds !== null && normalizedAllowedIds.length === 0)
  ) {
    return 'not_found'
  }

  const scheduleOrganizationId = schedule.organizationId ?? null
  if (scheduleOrganizationId === null) {
    if (schedule.scopeType !== 'tenant') return 'not_found'
    if (
      (options?.requireAllOrganizationsForTenantScope === true || options?.action === 'write' || options?.action === 'trigger')
      && !hasAllOrganizationsAccess(actor, scope, options.organizationIds)
    ) {
      return 'forbidden'
    }
    return 'allowed'
  }

  if (scope) {
    if (scope.allowedIds !== null) {
      if (normalizedAllowedIds === null || !normalizedAllowedIds.includes(scheduleOrganizationId)) {
        return 'not_found'
      }
    }
    if (scope.filterIds !== null) {
      if (normalizedFilterIds === null || !normalizedFilterIds.includes(scheduleOrganizationId)) {
        return 'not_found'
      }
    }
    return 'allowed'
  }

  const actorOrganizationId = actor?.orgId ?? null
  if (actorOrganizationId === null || scheduleOrganizationId !== actorOrganizationId) {
    return 'not_found'
  }

  return 'allowed'
}
