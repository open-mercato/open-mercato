import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { StaffTeamMember, StaffTimeProject, StaffTimeProjectMember } from '../../../data/entities'
import { MANAGE_PROJECTS_FEATURE } from '../access'
import { resolveTaskListAccess, taskIdListSchema, taskListCacheScope } from '../taskListAccess'
import { resolveAssignmentGraceDays } from '../listProjectAccess'
import { resolveFeatureAccessForOrganizations } from '../featureAccess'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../listProjectAccess', () => ({ resolveAssignmentGraceDays: jest.fn() }))
jest.mock('../featureAccess', () => ({ resolveFeatureAccessForOrganizations: jest.fn() }))

const viewTasks = 'staff.timesheets.tasks.view'
const em = {}
const assignedStartDate = new Date('2000-01-01')
function context(ids: string[] | null): CrudCtx {
  return {
    organizationIds: ids,
    organizationScope: { tenantId: 'tenant', allowedIds: ids, filterIds: ids, selectedId: null },
    selectedOrganizationId: null,
    auth: { sub: 'employee', tenantId: 'tenant', orgId: null },
    container: { resolve: () => ({ fork: () => em }) },
  } as unknown as CrudCtx
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(resolveAssignmentGraceDays).mockResolvedValue(14)
  jest.mocked(resolveFeatureAccessForOrganizations).mockImplementation(async (_container, _em, _user, _features, scope) => (
    new Map(scope.organizationIds.map((id) => [id, new Set(id === 'a' ? [viewTasks, MANAGE_PROJECTS_FEATURE] : [viewTasks])]))
  ))
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => {
    if (entity === StaffTeamMember) return [{ id: 'member-b', organizationId: 'b' }]
    if (entity === StaffTimeProjectMember) {
      return [
        { staffMemberId: 'member-b', organizationId: 'b', timeProjectId: 'member-project', assignedStartDate },
        { staffMemberId: 'member-b', organizationId: 'b', timeProjectId: 'expired-project', assignedStartDate, assignedEndDate: new Date('2000-01-10') },
        { staffMemberId: 'member-b', organizationId: 'c', timeProjectId: 'mismatched-project', assignedStartDate },
      ]
    }
    if (entity === StaffTimeProject) return [{ id: 'manager-project' }]
    return []
  })
})

it.each([2, 50])('keeps mixed grants scoped with fixed work for %i organizations', async (count) => {
  const members = ['b', ...Array.from({ length: count - 2 }, (_, index) => 'org-' + index)]
  const ids = ['a', ...members]
  const ctx = context(ids)
  const access = await resolveTaskListAccess(ctx)
  expect(access).toEqual({ canManageAll: false, projectIds: ['member-project', 'manager-project'], organizationIds: ids, managedOrganizationIds: ['a'] })
  expect(await taskListCacheScope(ctx)).toContain('member-project')
  expect(resolveFeatureAccessForOrganizations).toHaveBeenCalledTimes(1)
  expect(resolveFeatureAccessForOrganizations).toHaveBeenCalledWith(
    ctx.container, em, 'employee', [viewTasks, MANAGE_PROJECTS_FEATURE], { tenantId: 'tenant', organizationIds: ids },
  )
  expect(resolveAssignmentGraceDays).toHaveBeenCalledTimes(1)
  expect(findWithDecryption).toHaveBeenCalledTimes(3)
  expect(findWithDecryption).toHaveBeenCalledWith(
    em, StaffTimeProjectMember,
    { tenantId: 'tenant', organizationId: { $in: members }, staffMemberId: { $in: ['member-b'] }, status: 'active', deletedAt: null },
    expect.objectContaining({ fields: expect.arrayContaining(['organizationId', 'staffMemberId']) }),
    { tenantId: 'tenant', organizationId: null },
  )
  expect(findWithDecryption).toHaveBeenCalledWith(
    em, StaffTimeProject, { tenantId: 'tenant', organizationId: { $in: ['a'] }, deletedAt: null }, { fields: ['id'] },
    { tenantId: 'tenant', organizationId: null },
  )
})

it('never falls back to the home organization for a revoked scope', async () => {
  const ctx = context([])
  if (ctx.auth) ctx.auth.orgId = 'a'
  expect(await resolveTaskListAccess(ctx)).toMatchObject({ canManageAll: false, organizationIds: [], projectIds: [] })
  expect(resolveFeatureAccessForOrganizations).not.toHaveBeenCalled()
})

it('skips an organization without the view grant', async () => {
  jest.mocked(resolveFeatureAccessForOrganizations).mockResolvedValueOnce(new Map([
    ['a', new Set([MANAGE_PROJECTS_FEATURE])],
    ['b', new Set([viewTasks])],
  ]))
  expect(await resolveTaskListAccess(context(['a', 'b']))).toMatchObject({ organizationIds: ['b'], projectIds: ['member-project'] })
})

it('fails closed without a batch ACL decision', async () => {
  jest.mocked(resolveFeatureAccessForOrganizations).mockResolvedValueOnce(null)
  expect(await resolveTaskListAccess(context(['a', 'b']))).toMatchObject({ organizationIds: [], projectIds: [] })
  expect(findWithDecryption).not.toHaveBeenCalled()
})

it('does not resolve a Staff membership for an API key', async () => {
  const ctx = context(['b'])
  if (ctx.auth) ctx.auth.sub = 'api_key:key'
  expect(await resolveTaskListAccess(ctx)).toMatchObject({ organizationIds: ['b'], projectIds: [] })
  expect(findWithDecryption).not.toHaveBeenCalled()
})

it('accepts only bounded lists of UUIDs', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  expect(taskIdListSchema.safeParse(id + ', ' + id).success).toBe(true)
  expect(taskIdListSchema.safeParse(id + ',invalid').success).toBe(false)
  expect(taskIdListSchema.safeParse(Array(1001).fill(id).join(',')).success).toBe(false)
})
