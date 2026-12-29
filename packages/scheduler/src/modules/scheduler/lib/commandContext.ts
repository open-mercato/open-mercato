import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'

const SCHEDULER_SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000'

type ScheduledCommandContextSchedule = {
  id: string
  tenantId?: string | null
  organizationId?: string | null
  scopeType: 'system' | 'organization' | 'tenant'
  createdByUserId?: string | null
  updatedByUserId?: string | null
}

export type ScheduledCommandActorOptions = {
  /**
   * The user who manually triggered this run, when there is one. Unattended runs
   * pass null/undefined and use the schedule's most recent editor or creator.
   */
  triggeredByUserId?: string | null
  /**
   * Live organization restriction resolved from the executing actor's ACL for
   * tenant-scoped schedules (`null` = unrestricted, `string[]` = explicit orgs).
   * When omitted on a `tenant`-scoped schedule, `buildScheduledCommandContext`
   * fails closed (`allowedIds: []`) rather than widening to unrestricted `null`.
   */
  allowedOrganizationIds?: readonly string[] | null
}

export type ScheduledCommandAclService = {
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{
    isSuperAdmin?: boolean
    organizations?: readonly string[] | null
  } | null>
}

/**
 * Resolve the real user a scheduled run acts as: the person who triggered it,
 * else the most recent user who updated the schedule, else the schedule's
 * creator, else nobody.
 *
 * Using `updatedByUserId ?? createdByUserId` closes the confused-deputy vector
 * where a lower-privileged editor modifies a command schedule originally created
 * by a higher-privileged user.
 *
 * This is the single definition of that precedence, and it deliberately returns
 * `null` rather than the system actor when no id is usable. Callers that need
 * an identity for the command context substitute the system actor themselves;
 * the RBAC gate must instead keep rejecting an actor-less schedule with its own
 * clear error, rather than running an RBAC lookup against the all-zeros system id.
 */
export function resolveScheduledCommandActorUserId(
  schedule: Pick<ScheduledCommandContextSchedule, 'createdByUserId' | 'updatedByUserId'>,
  options?: ScheduledCommandActorOptions,
): string | null {
  const candidates = [
    options?.triggeredByUserId,
    schedule.updatedByUserId,
    schedule.createdByUserId,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (trimmed.length > 0) return trimmed
  }
  return null
}

function normalizeOrganizationIds(ids: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(ids)) return []
  return Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
}

/**
 * Resolves the executing actor's live `allowedOrganizationIds` from ACL for
 * tenant-scoped scheduled commands. Returns `null` only when the actor is
 * verified to hold unrestricted organization access (`isSuperAdmin`, `null`, or
 * `'__all__'`), and fails closed (`[]`) otherwise.
 */
export async function resolveScheduledCommandAllowedOrganizationIds(
  schedule: ScheduledCommandContextSchedule,
  rbacService: ScheduledCommandAclService | null | undefined,
  options?: Pick<ScheduledCommandActorOptions, 'triggeredByUserId'>,
): Promise<string[] | null> {
  if (schedule.scopeType === 'system') {
    return null
  }
  if (schedule.scopeType === 'organization') {
    return schedule.organizationId ? [schedule.organizationId] : []
  }

  const actorUserId = resolveScheduledCommandActorUserId(schedule, options)
  if (!actorUserId || typeof rbacService?.loadAcl !== 'function') {
    return []
  }

  const acl = await rbacService.loadAcl(actorUserId, {
    tenantId: schedule.tenantId ?? null,
    organizationId: null,
  })
  if (!acl) {
    return []
  }
  if (
    acl.isSuperAdmin === true
    || acl.organizations === null
    || (Array.isArray(acl.organizations) && acl.organizations.includes('__all__'))
  ) {
    return null
  }
  return normalizeOrganizationIds(acl.organizations)
}

function buildScheduledCommandAuth(
  schedule: ScheduledCommandContextSchedule,
  options?: ScheduledCommandActorOptions,
): Exclude<AuthContext, null> {
  const actorId = resolveScheduledCommandActorUserId(schedule, options) || SCHEDULER_SYSTEM_ACTOR_ID
  return {
    sub: actorId,
    userId: actorId,
    tenantId: schedule.tenantId ?? null,
    orgId: schedule.organizationId ?? null,
    isSuperAdmin: false,
  }
}

export function buildScheduledCommandContext(
  schedule: ScheduledCommandContextSchedule,
  container: AppContainer,
  options?: ScheduledCommandActorOptions,
): CommandRuntimeContext {
  const tenantId = schedule.tenantId ?? null
  const organizationId = schedule.organizationId ?? null

  if (schedule.scopeType === 'organization') {
    const scopedOrgIds = organizationId ? [organizationId] : []
    return {
      container,
      auth: buildScheduledCommandAuth(schedule, options),
      organizationScope: {
        selectedId: organizationId,
        filterIds: scopedOrgIds,
        allowedIds: scopedOrgIds,
        tenantId,
      },
      selectedOrganizationId: organizationId,
      organizationIds: scopedOrgIds,
      request: undefined,
    }
  }

  if (schedule.scopeType === 'system') {
    return {
      container,
      auth: buildScheduledCommandAuth(schedule, options),
      organizationScope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: null,
      },
      selectedOrganizationId: null,
      organizationIds: null,
      request: undefined,
    }
  }

  // Tenant-scoped schedules only receive unrestricted `allowedIds: null` when
  // the caller explicitly resolved and passed `allowedOrganizationIds: null`
  // from live ACL. Otherwise fail closed to the resolved org list or `[]`.
  const resolvedAllowedIds = options?.allowedOrganizationIds === null
    ? null
    : normalizeOrganizationIds(options?.allowedOrganizationIds)

  return {
    container,
    auth: buildScheduledCommandAuth(schedule, options),
    organizationScope: {
      selectedId: null,
      filterIds: resolvedAllowedIds,
      allowedIds: resolvedAllowedIds,
      tenantId,
    },
    selectedOrganizationId: null,
    organizationIds: resolvedAllowedIds,
    request: undefined,
  }
}

export async function buildScheduledCommandContextWithLiveAcl(
  schedule: ScheduledCommandContextSchedule,
  container: AppContainer,
  rbacService: ScheduledCommandAclService | null | undefined,
  options?: Pick<ScheduledCommandActorOptions, 'triggeredByUserId'>,
): Promise<CommandRuntimeContext> {
  const allowedOrganizationIds = await resolveScheduledCommandAllowedOrganizationIds(
    schedule,
    rbacService,
    options,
  )
  return buildScheduledCommandContext(schedule, container, {
    ...options,
    allowedOrganizationIds,
  })
}
