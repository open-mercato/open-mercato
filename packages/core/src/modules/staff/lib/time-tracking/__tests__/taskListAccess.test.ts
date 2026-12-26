import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTaskListAccess, taskIdListSchema, taskListCacheScope } from '../taskListAccess'
import { resolveStaffProjectAccess } from '../listProjectAccess'
import { resolveFeatureAccess } from '../featureAccess'

jest.mock('../listProjectAccess', () => ({ resolveStaffProjectAccess: jest.fn() }))
jest.mock('../featureAccess', () => ({ resolveFeatureAccess: jest.fn() }))

const find = jest.fn(async () => [{ id: 'manager-project' }])
function context(ids: string[] | null): CrudCtx {
  return {
    organizationIds: ids,
    organizationScope: { tenantId: 'tenant', allowedIds: ids, filterIds: ids, selectedId: null },
    selectedOrganizationId: null,
    auth: { sub: 'employee', tenantId: 'tenant', orgId: null },
    container: { resolve: () => ({ fork: () => ({ find }) }) },
  } as unknown as CrudCtx
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(resolveFeatureAccess).mockResolvedValue({ allowed: true, resolved: true, grantedFeatures: [] })
  jest.mocked(resolveStaffProjectAccess).mockImplementation(async (_container, _user, _tenant, org) => ({
    canManageAll: org === 'a', staffMemberId: null, projectIds: org === 'b' ? ['member-project'] : [],
  }))
})

it('keeps mixed manager and member grants scoped in the list and cache', async () => {
  const ctx = context(['a', 'b'])
  const access = await resolveTaskListAccess(ctx)
  expect(access).toMatchObject({ canManageAll: false, projectIds: ['member-project', 'manager-project'] })
  expect(find).toHaveBeenCalledWith(expect.anything(), { tenantId: 'tenant', organizationId: { $in: ['a'] }, deletedAt: null }, { fields: ['id'] })
  expect(await taskListCacheScope(ctx)).toContain('member-project')
  expect(resolveStaffProjectAccess).toHaveBeenCalledTimes(2)
})

it('never falls back to the home organization for a revoked scope', async () => {
  const ctx = context([])
  if (ctx.auth) ctx.auth.orgId = 'a'
  expect(await resolveTaskListAccess(ctx)).toMatchObject({ canManageAll: false, organizationIds: [], projectIds: [] })
  expect(resolveStaffProjectAccess).not.toHaveBeenCalled()
})

it('skips an organization without the view grant', async () => {
  jest.mocked(resolveFeatureAccess).mockResolvedValueOnce({ allowed: false, resolved: true, grantedFeatures: [] })
  expect(await resolveTaskListAccess(context(['a', 'b']))).toMatchObject({ organizationIds: ['b'], projectIds: ['member-project'] })
})

it('accepts only bounded lists of UUIDs', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  expect(taskIdListSchema.safeParse(id + ', ' + id).success).toBe(true)
  expect(taskIdListSchema.safeParse(id + ',invalid').success).toBe(false)
  expect(taskIdListSchema.safeParse(Array(1001).fill(id).join(',')).success).toBe(false)
})
