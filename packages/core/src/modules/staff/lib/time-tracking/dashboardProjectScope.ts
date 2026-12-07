import type { InterceptorBeforeResult, InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { analyticsConfig } from '../../analytics'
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

  const predicates: string[] = []
  const params: string[] = []
  for (const { scope, access } of scopes) {
    if (access.canManageAll) {
      predicates.push('(organization_id = ?)')
      params.push(scope.organizationId)
      continue
    }
    if (access.projectIds.length === 0) continue
    const projectIds = `{${[...new Set(access.projectIds)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).join(',')}}`
    if (entityType === 'staff:staff_time_reports') {
      predicates.push(`(organization_id = ? AND EXISTS (
        SELECT 1 FROM staff_time_report_projects visible_project
        WHERE visible_project.tenant_id = ? AND visible_project.organization_id = ?
          AND visible_project.report_id = staff_time_reports.id
          AND visible_project.time_project_id = ANY(?::uuid[])
      ) AND NOT EXISTS (
        SELECT 1 FROM staff_time_report_projects forbidden_project
        WHERE forbidden_project.tenant_id = ? AND forbidden_project.organization_id = ?
          AND forbidden_project.report_id = staff_time_reports.id
          AND NOT (forbidden_project.time_project_id = ANY(?::uuid[]))
      ))`)
      params.push(scope.organizationId, tenantId, scope.organizationId, projectIds, tenantId, scope.organizationId, projectIds)
    } else {
      const column = entityType === 'staff:staff_time_tasks' ? 'time_project_id' : 'id'
      predicates.push(`(organization_id = ? AND ${column} = ANY(?::uuid[]))`)
      params.push(scope.organizationId, projectIds)
    }
  }
  if (predicates.length === 0) return scopedBody([])
  return {
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: { sql: predicates.join(' OR '), params } },
  }
}
