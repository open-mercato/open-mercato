import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getStaffMembersByUserId } from '../../staffMemberResolver'
import { scopeStaffProjectWidget } from '../dashboardProjectScope'
import { MANAGE_PROJECTS_FEATURE } from '../access'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../staffMemberResolver', () => ({ getStaffMembersByUserId: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const execute = jest.fn()
const managers = new Set<string>()
const loadRows = jest.mocked(findWithDecryption)
const tenantId = 'tenant'
const organizationId = 'organization'
const otherOrganizationId = 'another-organization'
const userId = 'user'

function context(
  organizationIds = [organizationId],
  decideFeatures: (required: string[], org: string) => boolean = () => true,
) {
  const rbacService = {
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[], scope: { organizationId: string }) =>
      required.includes(MANAGE_PROJECTS_FEATURE) ? managers.has(scope.organizationId) : decideFeatures(required, scope.organizationId)),
    getGrantedFeatures: jest.fn(async () => []),
  }
  return {
    userId, tenantId, organizationId, organizationIds,
    em: { getConnection: () => ({ execute }) } as unknown as EntityManager,
    container: createContainer().register('rbacService', asValue(rbacService)),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  managers.clear()
  execute.mockResolvedValue([organizationId, otherOrganizationId].map((organization_id) => ({
    organization_id, member_ids: ['own-staff'], project_ids: ['visible-project'],
  })))
})

it.each([
  ['staff:staff_time_projects', 'id', 'id'],
  ['staff:staff_time_tasks', 'timeProjectId', 'time_project_id'],
])('conjoins the project scope with existing filters for %s', async (entityType, field, column) => {
  const filters = [{ field, operator: 'eq', value: 'another-project' }]
  await expect(scopeStaffProjectWidget({ entityType, filters }, context())).resolves.toEqual({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: {
      sql: `(organization_id = ? AND ${column} = ANY(?::uuid[]))`,
      params: [organizationId, '{visible-project}'],
    } },
  })
  expect(loadRows).not.toHaveBeenCalled()
})

it('filters mixed-project reports before aggregation', async () => {
  const entityType = 'staff:staff_time_reports'
  await expect(scopeStaffProjectWidget({ entityType }, context())).resolves.toMatchObject({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: {
      sql: expect.stringContaining('AND NOT EXISTS'),
      params: [organizationId, tenantId, organizationId, '{visible-project}', tenantId, organizationId, '{visible-project}'],
    } },
  })
  expect(loadRows).not.toHaveBeenCalled()
})

it('does not widen the second organization when the actor manages only the first', async () => {
  managers.add(organizationId)
  const entityType = 'staff:staff_time_projects'
  await expect(scopeStaffProjectWidget({ entityType }, context([organizationId, otherOrganizationId]))).resolves.toEqual({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: {
      sql: '(organization_id = ?) OR (organization_id = ? AND id = ANY(?::uuid[]))',
      params: [organizationId, otherOrganizationId, '{visible-project}'],
    } },
  })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute.mock.calls[0][1].slice(2)).toEqual([tenantId, userId, '{another-organization}'])
  expect(loadRows).not.toHaveBeenCalled()
})

it('adds an empty scope when a caller has no project memberships', async () => {
  execute.mockResolvedValueOnce([])
  const entityType = 'staff:staff_time_projects'
  await expect(scopeStaffProjectWidget({ entityType }, context())).resolves.toEqual({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: { field: 'id', operator: 'in', value: [] } },
  })
})


it('separately scopes entry ownership, active projects and timesheet view in each organization', async () => {
  const thirdOrganizationId = 'yet-another-organization'
  managers.add(organizationId)
  const state = context([organizationId, otherOrganizationId, thirdOrganizationId], (required, org) => {
    if (org === thirdOrganizationId) return false
    if (required.includes('staff.timesheets.manage_all')) return org === organizationId
    return true
  })
  await expect(scopeStaffProjectWidget({ entityType: 'staff:staff_time_entries' }, state)).resolves.toMatchObject({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: {
      sql: expect.stringContaining('time_project_id IS NULL AND staff_member_id = ANY'),
      params: [organizationId, otherOrganizationId, '{visible-project}', '{own-staff}', '{own-staff}'],
    } },
  })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute.mock.calls[0][1].slice(2)).toEqual([tenantId, userId, '{another-organization}'])
  expect(state.container.resolve('rbacService').getGrantedFeatures).not.toHaveBeenCalled()
})

it('limits entry managers without project management to their visible projects and own project-less entries', async () => {
  await expect(scopeStaffProjectWidget({ entityType: 'staff:staff_time_entries' }, context())).resolves.toMatchObject({
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: {
      sql: '(organization_id = ? AND (time_project_id = ANY(?::uuid[]) OR (time_project_id IS NULL AND staff_member_id = ANY(?::uuid[]))))',
      params: [organizationId, '{visible-project}', '{own-staff}'],
    } },
  })
})

it('refuses time-entry self-scope for a caller without a linked staff member', async () => {
  execute.mockResolvedValueOnce([])
  jest.mocked(getStaffMembersByUserId).mockResolvedValue([])
  const state = context([organizationId], (required) => !required.includes('staff.timesheets.manage_all'))

  await expect(scopeStaffProjectWidget({ entityType: 'staff:staff_time_entries' }, state)).resolves.toEqual({
    ok: false,
    statusCode: 403,
    message: 'User is not a staff member.',
  })
  expect(getStaffMembersByUserId).toHaveBeenCalledWith(state.em, userId, tenantId, null)
})

it('replaces client-supplied staff member filters with server-side ownership for self-only entries', async () => {
  const entityType = 'staff:staff_time_entries'
  const entryFilter = { field: 'id', operator: 'eq', value: 'entry' }
  const filters = [entryFilter, { field: 'staffMemberId', operator: 'eq', value: 'another-staff' }]
  const state = context([organizationId], (required) => !required.includes('staff.timesheets.manage_all'))

  await expect(scopeStaffProjectWidget({ entityType, filters }, state)).resolves.toMatchObject({
    body: { entityType, filters: [entryFilter] },
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: {
      sql: expect.stringContaining('AND staff_member_id = ANY(?::uuid[])'),
      params: [organizationId, '{visible-project}', '{own-staff}', '{own-staff}'],
    } },
  })
})

it('batches active memberships once for all authorized organizations', async () => {
  const state = context([organizationId, otherOrganizationId])
  await scopeStaffProjectWidget({ entityType: 'staff:staff_time_projects' }, state)
  expect(execute).toHaveBeenCalledTimes(1)
  const [sql, params] = execute.mock.calls[0]
  expect(sql).toContain('m.tenant_id = s.tenant_id AND m.organization_id = s.organization_id')
  expect(sql).toContain('m.assigned_end_date >= ?::date')
  expect(params.slice(2)).toEqual([tenantId, userId, '{another-organization,organization}'])
  expect(state.container.resolve('rbacService').getGrantedFeatures).not.toHaveBeenCalled()
})
