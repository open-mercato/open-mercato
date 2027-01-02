import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { ProjectAccess } from '../time-tracking/access'
import { resolveStaffProjectAccess } from '../time-tracking/listProjectAccess'

/** A report exposes every project it covers, so the caller needs access to all of them. */
export function canAccessReportProjects(access: ProjectAccess, projectIds: readonly string[]): boolean {
  if (access.canManageAll) return true
  const allowedProjects = new Set(access.projectIds)
  return projectIds.length > 0 && projectIds.every((projectId) => allowedProjects.has(projectId))
}

export async function assertReportProjectAccess(
  container: { resolve: (name: string) => unknown },
  userId: string | null,
  scope: { tenantId: string; organizationId: string },
  projectIds: readonly string[],
  translate: (key: string, fallback: string) => string,
): Promise<void> {
  const access = await resolveStaffProjectAccess(container, userId, scope.tenantId, scope.organizationId)
  if (canAccessReportProjects(access, projectIds)) return
  throw new CrudHttpError(404, {
    error: translate('staff.time_tracking.reports.errors.notFound', 'Report not found or not accessible.'),
  })
}
