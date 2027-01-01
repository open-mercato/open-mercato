import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { z } from 'zod'
import { StaffTeamMember, StaffTimeProject, StaffTimeProjectMember } from '../../data/entities'
import { MANAGE_PROJECTS_FEATURE } from './access'
import { resolveFeatureAccessForOrganizations } from './featureAccess'
import { resolveAssignmentGraceDays } from './listProjectAccess'
import { isWithinAssignmentWindow, normalizeAssignmentGraceDays, toDayIndex } from './projectAssignment'

const VIEW_TASKS_FEATURE = 'staff.timesheets.tasks.view'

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
  if (!candidates.length) return denied
  const em = container.resolve<EntityManager>('em').fork()
  const features = await resolveFeatureAccessForOrganizations(
    container, em, auth.sub, [VIEW_TASKS_FEATURE, MANAGE_PROJECTS_FEATURE], { tenantId, organizationIds: candidates },
  )
  if (!features) return denied

  const organizationIds = candidates.filter((organizationId) => (
    features.get(organizationId)?.has(VIEW_TASKS_FEATURE)
      || (features.has(organizationId) && candidates.length === 1 && organizationId === (ctx.selectedOrganizationId ?? auth.orgId))
  ))
  if (!organizationIds.length) return denied
  const managed = organizationIds.filter((organizationId) => features.get(organizationId)?.has(MANAGE_PROJECTS_FEATURE))
  const canManageAll = managed.length === candidates.length && (
    (Array.isArray(ctx.organizationIds) && candidates.length === ctx.organizationIds.length)
    || (!Array.isArray(ctx.organizationIds) && candidates.length === 1 && !!(ctx.selectedOrganizationId ?? (ctx.organizationScope ? null : auth.orgId)))
    || auth.isSuperAdmin === true
  )
  if (canManageAll) return { canManageAll, projectIds: [], organizationIds, managedOrganizationIds: managed }

  const projects = new Set<string>()
  const scope = { tenantId, organizationId: null }
  const managedOrganizations = new Set(managed)
  const memberOrganizations = organizationIds.filter((organizationId) => !managedOrganizations.has(organizationId))
  if (memberOrganizations.length && !auth.sub.startsWith('api_key:')) {
    const members = await findWithDecryption(em, StaffTeamMember, {
      tenantId, organizationId: { $in: memberOrganizations }, userId: auth.sub, deletedAt: null,
    }, { fields: ['id', 'organizationId'] }, scope)
    const memberOrganizationById = new Map(members.map((member) => [member.id, member.organizationId]))
    if (members.length) {
      const [memberships, configuredGraceDays] = await Promise.all([
        findWithDecryption(em, StaffTimeProjectMember, {
          tenantId, organizationId: { $in: memberOrganizations }, staffMemberId: { $in: [...memberOrganizationById.keys()] },
          status: 'active', deletedAt: null,
        }, { fields: ['organizationId', 'staffMemberId', 'timeProjectId', 'assignedStartDate', 'assignedEndDate'] }, scope),
        resolveAssignmentGraceDays(container, tenantId),
      ])
      const graceDays = normalizeAssignmentGraceDays(configuredGraceDays)
      const today = toDayIndex(new Date())
      for (const membership of memberships) {
        if (!membership.timeProjectId || membership.organizationId !== memberOrganizationById.get(membership.staffMemberId)) continue
        if (today !== null && isWithinAssignmentWindow(membership, today, graceDays)) projects.add(membership.timeProjectId)
      }
    }
  }
  if (managed.length) {
    const rows = await findWithDecryption(em, StaffTimeProject, {
      tenantId, organizationId: { $in: managed }, deletedAt: null,
    }, { fields: ['id'] }, scope)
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
