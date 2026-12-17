import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveStaffProjectAccess } from '../time-tracking/listProjectAccess'

export async function assertReportProjectAccess(
  container: { resolve: (name: string) => unknown },
  userId: string | null,
  scope: { tenantId: string; organizationId: string },
  projectIds: readonly string[],
  translate: (key: string, fallback: string) => string,
): Promise<void> {
  const access = await resolveStaffProjectAccess(container, userId, scope.tenantId, scope.organizationId)
  if (access.canManageAll) return
  const allowedProjects = new Set(access.projectIds)
  if (projectIds.length > 0 && projectIds.every((projectId) => allowedProjects.has(projectId))) return
  throw new CrudHttpError(404, {
    error: translate('staff.time_tracking.reports.errors.notFound', 'Report not found or not accessible.'),
  })
}
