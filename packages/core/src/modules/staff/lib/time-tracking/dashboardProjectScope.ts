import type { InterceptorBeforeResult, InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { analyticsConfig } from '../../analytics'
import { getOwnStaffMemberIds, getStaffMembersByUserId } from '../staffMemberResolver'
import { resolveFeatureAccess } from './featureAccess'
import { resolveStaffProjectAccess } from './listProjectAccess'

type OrganizationScopedRow = { organization_id: string; tenant_id: string; deleted_at: Date | null }
type ProjectDatabase = {
  staff_time_projects: OrganizationScopedRow
  staff_time_entries: OrganizationScopedRow
}

const ENTRY_WIDGET = 'staff:staff_time_entries'

const scopedWidgetFilters = new Map([
  [ENTRY_WIDGET, 'id'],
  ['staff:staff_time_projects', 'id'],
  ['staff:staff_time_tasks', 'timeProjectId'],
  ['staff:staff_time_reports', 'id'],
])

function toUuidArray(ids: readonly string[]): string {
  return `{${[...new Set(ids)].sort((left, right) => left.localeCompare(right)).join(',')}}`
}

export async function denyMissingStaffMember() {
  const { translate } = await resolveTranslations()
  return {
    ok: false as const,
    statusCode: 403,
    message: translate('staff.timesheets.errors.notStaffMember', 'User is not a staff member.'),
  }
}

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

  const isEntry = entityType === ENTRY_WIDGET
  const organizations = context.organizationIds === null
    ? (await em.getKysely<ProjectDatabase>().selectFrom(isEntry ? 'staff_time_entries' : 'staff_time_projects').select('organization_id').distinct()
        .where('tenant_id', '=', tenantId).where('deleted_at', 'is', null).execute())
        .map(({ organization_id }) => organization_id)
    : context.organizationIds ?? (context.organizationId ? [context.organizationId] : [])
  if (organizations.length === 0) return scopedBody([])

  const required = analyticsConfig.entities.find((entity) => entity.entityId === entityType)?.requiredFeatures ?? []
  const scopes = []
  for (const organizationId of organizations) {
    const scope = { tenantId, organizationId }
    if (!(await resolveFeatureAccess(container, userId, required, scope)).allowed) continue
    const access = await resolveStaffProjectAccess(container, userId, tenantId, organizationId)
    const canManageAllEntries = isEntry && (await resolveFeatureAccess(container, userId, ['staff.timesheets.manage_all'], scope)).allowed
    scopes.push({ scope, access, canManageAllEntries })
  }
  if (context.organizationIds !== null && scopes.length === organizations.length
    && scopes.every(({ access, canManageAllEntries }) => access.canManageAll && (!isEntry || canManageAllEntries))) return { ok: true }

  const predicates: string[] = []
  const params: string[] = []
  for (const { scope, access, canManageAllEntries } of scopes) {
    if (isEntry) {
      const ownIds = !access.canManageAll || !canManageAllEntries
        ? await getOwnStaffMemberIds(em, userId, tenantId, scope.organizationId)
        : []
      if (!canManageAllEntries && ownIds.length === 0) continue
      if (!access.canManageAll && access.projectIds.length === 0 && ownIds.length === 0) continue

      const conditions = ['organization_id = ?']
      params.push(scope.organizationId)
      if (!access.canManageAll) {
        conditions.push('(time_project_id = ANY(?::uuid[]) OR (time_project_id IS NULL AND staff_member_id = ANY(?::uuid[])))')
        params.push(toUuidArray(access.projectIds), toUuidArray(ownIds))
      }
      if (!canManageAllEntries) {
        conditions.push('staff_member_id = ANY(?::uuid[])')
        params.push(toUuidArray(ownIds))
      }
      predicates.push(`(${conditions.join(' AND ')})`)
      continue
    }
    if (access.canManageAll) {
      predicates.push('(organization_id = ?)')
      params.push(scope.organizationId)
      continue
    }
    if (access.projectIds.length === 0) continue
    const projectIds = toUuidArray(access.projectIds)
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
  const selfScopedEntries = isEntry && !scopes.some(({ canManageAllEntries }) => canManageAllEntries)
  if (predicates.length === 0) {
    if (selfScopedEntries) {
      const memberships = await getStaffMembersByUserId(em, userId, tenantId, null)
      if (memberships.length === 0) return denyMissingStaffMember()
    }
    return scopedBody([])
  }
  return {
    ok: true,
    ...(selfScopedEntries && Array.isArray(body.filters) ? {
      body: {
        ...body,
        filters: body.filters.filter((filter: unknown) =>
          !(filter && typeof filter === 'object' && 'field' in filter && filter.field === 'staffMemberId')),
      },
    } : {}),
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: { sql: predicates.join(' OR '), params } },
  }
}
