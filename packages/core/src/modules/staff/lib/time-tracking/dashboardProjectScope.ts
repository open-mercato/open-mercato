import type { InterceptorBeforeResult, InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { analyticsConfig } from '../../analytics'
import { StaffTimeProject, StaffTimeReport, StaffTimeReportProject } from '../../data/entities'
import { resolveFeatureAccess } from './featureAccess'
import { resolveStaffProjectAccess } from './listProjectAccess'

type ProjectDatabase = { staff_time_projects: { organization_id: string; tenant_id: string; deleted_at: Date | null } }

const scopedWidgetFilters = new Map([
  ['staff:staff_time_projects', 'id'],
  ['staff:staff_time_tasks', 'timeProjectId'],
  ['staff:staff_time_reports', 'id'],
])

export async function scopeStaffProjectWidget(
  body: Record<string, unknown>,
  context: InterceptorContext,
): Promise<InterceptorBeforeResult | null> {
  const entityType = body.entityType
  const filterField = typeof entityType === 'string' ? scopedWidgetFilters.get(entityType) : undefined
  if (!filterField) return null

  const scopedBody = (ids: string[]): InterceptorBeforeResult => ({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: { field: filterField, operator: 'in', value: ids } },
  })
  const { container, em, tenantId, userId } = context
  if (!tenantId || !userId) return scopedBody([])
  if (context.organizationIds === null && context.auth?.isSuperAdmin === true) return { ok: true }

  const organizations = context.organizationIds === null
    ? (await em.getKysely<ProjectDatabase>().selectFrom('staff_time_projects').select('organization_id').distinct()
        .where('tenant_id', '=', tenantId).where('deleted_at', 'is', null).execute())
        .map(({ organization_id }) => organization_id)
    : context.organizationIds ?? (context.organizationId ? [context.organizationId] : [])
  if (organizations.length === 0) return scopedBody([])

  const required = analyticsConfig.entities.find((entity) => entity.entityId === entityType)?.requiredFeatures ?? []
  const scopes = []
  for (const organizationId of organizations) {
    const scope = { tenantId, organizationId }
    if (!(await resolveFeatureAccess(container, userId, required, scope)).allowed) continue
    scopes.push({ scope, access: await resolveStaffProjectAccess(container, userId, tenantId, organizationId) })
  }
  if (context.organizationIds !== null && scopes.length === organizations.length
    && scopes.every(({ access }) => access.canManageAll)) return { ok: true }

  const ids = new Set<string>()
  for (const { scope, access } of scopes) {
    if (entityType === 'staff:staff_time_reports') {
      if (access.canManageAll) {
        const reports = await findWithDecryption(em, StaffTimeReport, { ...scope, deletedAt: null }, { fields: ['id'] }, scope)
        reports.forEach(({ id }) => ids.add(id))
      } else if (access.projectIds.length > 0) {
        const projectIds = new Set(access.projectIds)
        const candidates = await findWithDecryption(em, StaffTimeReportProject,
          { ...scope, timeProjectId: { $in: access.projectIds } }, { fields: ['reportId'] }, scope)
        const reportIds = [...new Set(candidates.map(({ reportId }) => reportId))]
        if (reportIds.length === 0) continue
        const links = await findWithDecryption(em, StaffTimeReportProject,
          { ...scope, reportId: { $in: reportIds } }, { fields: ['reportId', 'timeProjectId'] }, scope)
        for (const { reportId } of links) ids.add(reportId)
        for (const { reportId, timeProjectId } of links) if (!projectIds.has(timeProjectId)) ids.delete(reportId)
      }
      continue
    }

    if (access.canManageAll) {
      const projects = await findWithDecryption(em, StaffTimeProject, { ...scope, deletedAt: null }, { fields: ['id'] }, scope)
      projects.forEach(({ id }) => ids.add(id))
    } else {
      access.projectIds.forEach((id) => ids.add(id))
    }
  }
  return scopedBody([...ids].sort((left, right) => left.localeCompare(right)))
}
