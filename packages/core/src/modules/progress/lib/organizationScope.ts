import { z } from 'zod'
import type { ObjectQuery } from '@mikro-orm/postgresql'
import type { ProgressJob } from '../data/entities'
import type { ProgressListViewer } from './progressService'

const progressStarterIdSchema = z.guid()

export type ProgressOrganizationScope = {
  organizationId?: string | null
  organizationIds?: string[] | null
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
