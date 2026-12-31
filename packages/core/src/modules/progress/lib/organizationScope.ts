import { z } from 'zod'
import type { ObjectQuery } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveActiveOrganizationId } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { parseSelectedOrganizationCookie } from '@open-mercato/shared/lib/scope/cookies'
import type { ProgressJob } from '../data/entities'
import type { ProgressListViewer } from './progressService'

const progressStarterIdSchema = z.guid()

export type ProgressOrganizationScope = {
  organizationId?: string | null
  organizationIds?: string[] | null
}

function normalizeScopeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/**
 * Mirrors `makeCrudRoute`'s `withHomeOrganization` (#11834): when an unrestricted
 * principal (such as a freshly logged-in superadmin before `OrganizationSwitcher`
 * initializes `om_selected_org`) creates a progress job in their own tenant with no
 * `om_selected_org` cookie (not `__all__`), return their home organization id so the
 * caller can re-validate it through `organizationScopeService`.
 *
 * Returns `null` when an explicit cookie (including `__all__`) is present, when the
 * principal switched into another tenant, or when the scope is already concrete/finite
 * or rejected.
 */
export function resolveUnscopedCreateHomeOrganizationCandidate(
  auth: NonNullable<AuthContext>,
  scope: OrganizationScope,
  cookieHeader: string | null | undefined,
): string | null {
  if (
    scope.tenantId === null
    || scope.selectedId !== null
    || scope.filterIds !== null
    || scope.allowedIds !== null
    || scope.selectionRejected === true
  ) {
    return null
  }
  if (parseSelectedOrganizationCookie(cookieHeader)) return null
  const actorTenantId = normalizeScopeId(
    auth.actorTenantId === undefined ? auth.tenantId : auth.actorTenantId,
  )
  if (actorTenantId === null || actorTenantId !== scope.tenantId) return null
  return resolveActiveOrganizationId(auth)
}

export function buildProgressOrganizationFilter(
  scope: ProgressOrganizationScope,
): Record<string, unknown> {
  if (scope.organizationIds !== undefined) {
    return scope.organizationIds === null
      ? {}
      : { organizationId: { $in: scope.organizationIds } }
  }
  return scope.organizationId
    ? { organizationId: scope.organizationId }
    : {}
}

export function buildProgressListVisibilityFilter(viewer?: ProgressListViewer): ObjectQuery<ProgressJob> {
  if (!viewer) return {}
  const visible: ObjectQuery<ProgressJob>[] = []
  if (progressStarterIdSchema.safeParse(viewer.userId).success) visible.push({ startedByUserId: viewer.userId })
  if (viewer.managedOrganizationIds === null) {
    if (viewer.canManageWithoutOrganization) return {}
    visible.push({ organizationId: { $ne: null } })
  } else if (viewer.managedOrganizationIds.length > 0) {
    visible.push({ organizationId: { $in: viewer.managedOrganizationIds } })
  }
  if (viewer.canManageWithoutOrganization) visible.push({ organizationId: null })
  return visible.length ? { $or: visible } : { id: { $in: [] } }
}

export function isProgressJobVisibleToViewer(job: ProgressJob, viewer: ProgressListViewer): boolean {
  if (job.startedByUserId === viewer.userId) return true
  if (job.organizationId == null) return viewer.canManageWithoutOrganization
  return viewer.managedOrganizationIds === null || viewer.managedOrganizationIds.includes(job.organizationId)
}
