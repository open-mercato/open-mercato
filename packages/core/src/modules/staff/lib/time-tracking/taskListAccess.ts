import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { z } from 'zod'
import { StaffTimeProject } from '../../data/entities'
import { resolveFeatureAccess } from './featureAccess'
import { resolveStaffProjectAccess } from './listProjectAccess'

export const taskIdListSchema = z.string().max(40960).refine(raw =>
  z.array(z.string().trim().uuid()).min(1).max(1000).safeParse(raw.split(',')).success,
)

type TaskContext = Pick<CrudCtx, 'auth' | 'container' | 'selectedOrganizationId' | 'organizationIds' | 'organizationScope'>
type ProjectDb = { staff_time_projects: { tenant_id: string; organization_id: string; deleted_at: Date | null } }
type TaskListAccess = { managedOrganizationIds: string[]; organizationIds: string[]; canManageAll: boolean; projectIds: string[] }
const accessByContext = new WeakMap<TaskContext, Promise<TaskListAccess>>()

async function loadOrganizations(ctx: TaskContext, tenantId: string): Promise<string[]> {
  const scope = ctx.organizationScope
  if (scope?.selectionRejected) return []
  const ids = ctx.organizationIds ?? scope?.filterIds ?? scope?.allowedIds
  if (ids) {
    return [...new Set(ids)].filter(id => id &&
      (!scope?.allowedIds || scope.allowedIds.includes(id)) &&
      (!scope?.filterIds || scope.filterIds.includes(id)))
  }
  const single = ctx.selectedOrganizationId ?? (scope ? null : ctx.auth?.orgId)
  if (single) return [single]
  if (!scope || scope.filterIds !== null || scope.allowedIds !== null || scope.tenantId !== tenantId) return []
  // Only a positively resolved, unbounded organization scope may enumerate
  // project organizations. A missing scope must never grant tenant-wide access.
  const em = ctx.container.resolve<EntityManager>('em')
  const rows = await em.getKysely<ProjectDb>().selectFrom('staff_time_projects')
    .select('organization_id').distinct().where('tenant_id', '=', tenantId).where('deleted_at', 'is', null).execute()
  return rows.map(row => row.organization_id)
}

async function loadAccess(ctx: TaskContext): Promise<TaskListAccess> {
  const { auth, container } = ctx
  const tenantId = auth?.tenantId
  const denied: TaskListAccess = { canManageAll: false, projectIds: [], organizationIds: [], managedOrganizationIds: [] }
  if (!tenantId || !auth?.sub) return denied
  const candidates = await loadOrganizations(ctx, tenantId)
  const managed: string[] = []
  const projects = new Set<string>()
  const organizationIds: string[] = []
  for (const organizationId of candidates) {
    // A single selected organization already passed the route's feature gate.
    if (candidates.length > 1 || organizationId !== (ctx.selectedOrganizationId ?? auth.orgId)) {
      const view = await resolveFeatureAccess(container, auth.sub, ['staff.timesheets.tasks.view'], { tenantId, organizationId })
      if (!view.allowed) continue
    }
    const access = await resolveStaffProjectAccess(container, auth.sub, tenantId, organizationId)
    organizationIds.push(organizationId)
    if (access.canManageAll) managed.push(organizationId)
    else for (const id of access.projectIds) projects.add(id)
  }
  if (!organizationIds.length) return denied
  // When grants differ by organization, a manager in A is still only a member
  // in B. The combined result must then be a finite project allow-list.
  const canManageAll = managed.length === candidates.length && (
    (Array.isArray(ctx.organizationIds) && candidates.length === ctx.organizationIds.length)
    || (!Array.isArray(ctx.organizationIds) && candidates.length === 1 && !!(ctx.selectedOrganizationId ?? (ctx.organizationScope ? null : auth.orgId)))
    || auth.isSuperAdmin === true
  )
  if (!canManageAll && managed.length) {
    const em = container.resolve<EntityManager>('em').fork()
    const rows = await em.find(StaffTimeProject, { tenantId, organizationId: { $in: managed }, deletedAt: null }, { fields: ['id'] })
    for (const row of rows) projects.add(row.id)
  }
  return { canManageAll, projectIds: [...projects], organizationIds, managedOrganizationIds: managed }
}

/** Share the same access decision across filters and the CRUD page cache. */
export function resolveTaskListAccess(ctx: TaskContext): Promise<TaskListAccess> {
  const cached = accessByContext.get(ctx)
  if (cached) return cached
  const access = loadAccess(ctx)
  accessByContext.set(ctx, access)
  return access
}

export async function taskListCacheScope(ctx: TaskContext): Promise<string> {
  const access = await resolveTaskListAccess(ctx)
  const compareIds = (left: string, right: string) => left.localeCompare(right)
  return JSON.stringify([
    [...access.organizationIds].sort(compareIds),
    access.canManageAll ? '*' : [...access.projectIds].sort(compareIds),
  ])
}
