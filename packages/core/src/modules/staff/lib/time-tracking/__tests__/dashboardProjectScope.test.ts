import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getOwnStaffMemberIds, getStaffMembersByUserId } from '../../staffMemberResolver'
import { scopeStaffProjectWidget } from '../dashboardProjectScope'
import { resolveStaffProjectAccess } from '../listProjectAccess'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../listProjectAccess', () => ({ resolveStaffProjectAccess: jest.fn() }))
jest.mock('../../staffMemberResolver', () => ({ getOwnStaffMemberIds: jest.fn(), getStaffMembersByUserId: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const resolveProjectAccess = jest.mocked(resolveStaffProjectAccess)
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
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[], scope: { organizationId: string }) => decideFeatures(required, scope.organizationId)),
    getGrantedFeatures: jest.fn(async () => []),
  }
  return {
    userId, tenantId, organizationId, organizationIds,
    em: {} as EntityManager,
    container: createContainer().register('rbacService', asValue(rbacService)),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getOwnStaffMemberIds).mockResolvedValue(['own-staff'])
  resolveProjectAccess.mockResolvedValue({ canManageAll: false, projectIds: ['visible-project'], staffMemberId: 'member' })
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
  resolveProjectAccess.mockResolvedValueOnce({ canManageAll: true, projectIds: [], staffMemberId: null })
  const entityType = 'staff:staff_time_projects'
  await expect(scopeStaffProjectWidget({ entityType }, context([organizationId, otherOrganizationId]))).resolves.toEqual({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: {
      sql: '(organization_id = ?) OR (organization_id = ? AND id = ANY(?::uuid[]))',
      params: [organizationId, otherOrganizationId, '{visible-project}'],
    } },
  })
  expect(resolveProjectAccess).toHaveBeenNthCalledWith(2, expect.anything(), userId, tenantId, otherOrganizationId)
  expect(loadRows).not.toHaveBeenCalled()
})

it('adds an empty scope when a caller has no project memberships', async () => {
  resolveProjectAccess.mockResolvedValueOnce({ canManageAll: false, projectIds: [], staffMemberId: null })
  const entityType = 'staff:staff_time_projects'
  await expect(scopeStaffProjectWidget({ entityType }, context())).resolves.toEqual({
    ok: true,
    metadata: { [ANALYTICS_WIDGET_SCOPE_FILTER]: { field: 'id', operator: 'in', value: [] } },
  })
})


it('separately scopes entry ownership, active projects and timesheet view in each organization', async () => {
  const thirdOrganizationId = 'yet-another-organization'
  resolveProjectAccess.mockResolvedValueOnce({ canManageAll: true, projectIds: [], staffMemberId: null })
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
  expect(resolveProjectAccess).toHaveBeenCalledTimes(2)
  expect(getOwnStaffMemberIds).toHaveBeenCalledWith(state.em, userId, tenantId, otherOrganizationId)
  expect(getOwnStaffMemberIds).not.toHaveBeenCalledWith(state.em, userId, tenantId, thirdOrganizationId)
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
  jest.mocked(getOwnStaffMemberIds).mockResolvedValue([])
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
