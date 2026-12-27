/** @jest-environment node */
// C1 pinned: `staff.timesheets.tasks.view` is granted to every employee, so a column
// query that is not intersected with `resolveTaskListAccess` hands a Team Member the
// board configuration — names, colours, done/default policy — of every project in the
// organization, including the ones they are not a member of.
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args),
}))

import { buildTaskStatusListFilters } from '../route'
import { StaffTeamMember, StaffTimeProjectMember } from '../../../../data/entities'
import { MANAGE_PROJECTS_FEATURE } from '../../../../lib/time-tracking/access'

const mockGetFeatureDecisions = jest.fn()
const rbacService = { getFeatureDecisionsForOrganizations: mockGetFeatureDecisions }
const TASKS_VIEW_FEATURE = 'staff.timesheets.tasks.view'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const STAFF_MEMBER_ID = '55555555-5555-4555-8555-555555555555'
const MEMBER_PROJECT_ID = '44444444-4444-4444-8444-444444444444'
const FOREIGN_PROJECT_ID = '44444444-4444-4444-8444-4444444444ff'
const STATUS_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
const OTHER_STATUS_ID = 'aaaaaaaa-0000-4000-8000-000000000002'
const IMPOSSIBLE_ID = '00000000-0000-0000-0000-000000000000'

type QueryInput = Record<string, unknown>

let assignedProjectIds: string[]

async function findAssignmentRows(entity: unknown, where: unknown) {
  const scope = { tenantId: TENANT_ID, organizationId: { $in: [ORG_ID] }, deletedAt: null }
  if (entity === StaffTeamMember) {
    expect(where).toEqual({ ...scope, userId: USER_ID })
    return [{ id: STAFF_MEMBER_ID, organizationId: ORG_ID }]
  }
  expect(entity).toBe(StaffTimeProjectMember)
  expect(where).toEqual({ ...scope, staffMemberId: { $in: [STAFF_MEMBER_ID] }, status: 'active' })
  return assignedProjectIds.map((timeProjectId) => ({
    timeProjectId, staffMemberId: STAFF_MEMBER_ID, organizationId: ORG_ID,
    assignedStartDate: new Date('2020-01-01T00:00:00Z'),
  }))
}

function ctxFor(): CrudCtx {
  return {
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => ({ find: findAssignmentRows }) }
        if (name === 'rbacService') return rbacService
        throw new Error(`[internal] unexpected resolve ${name}`)
      },
    },
  } as unknown as CrudCtx
}

function asMember(projectIds: string[]) {
  assignedProjectIds = projectIds
  mockGetFeatureDecisions.mockResolvedValue(new Map([[ORG_ID, new Set([TASKS_VIEW_FEATURE])]]))
}

function asManager() {
  mockGetFeatureDecisions.mockResolvedValue(new Map([[ORG_ID, new Set([TASKS_VIEW_FEATURE, MANAGE_PROJECTS_FEATURE])]]))
}

const run = (query: QueryInput) => buildTaskStatusListFilters(query as never, ctxFor())

beforeEach(() => {
  mockGetFeatureDecisions.mockReset()
  assignedProjectIds = []
})

describe('buildTaskStatusListFilters — project access', () => {
  it('narrows a member to the boards of the projects they are assigned to', async () => {
    asMember([MEMBER_PROJECT_ID])

    await expect(run({})).resolves.toEqual({ time_project_id: { $in: [MEMBER_PROJECT_ID] } })
  })

  it('keeps every assigned project when no board is named', async () => {
    asMember([MEMBER_PROJECT_ID, FOREIGN_PROJECT_ID])

    await expect(run({})).resolves.toEqual({
      time_project_id: { $in: [MEMBER_PROJECT_ID, FOREIGN_PROJECT_ID] },
    })
  })

  it('gives a non-member no column at all', async () => {
    asMember([])

    await expect(run({})).resolves.toEqual({ time_project_id: { $in: [IMPOSSIBLE_ID] } })
  })

  it('refuses another project board, even when named explicitly', async () => {
    asMember([MEMBER_PROJECT_ID])

    await expect(run({ timeProjectId: FOREIGN_PROJECT_ID })).resolves.toEqual({
      time_project_id: { $in: [IMPOSSIBLE_ID] },
    })
  })

  it('refuses another project board when the caller is a member of nothing', async () => {
    asMember([])

    await expect(run({ timeProjectId: FOREIGN_PROJECT_ID })).resolves.toEqual({
      time_project_id: { $in: [IMPOSSIBLE_ID] },
    })
  })

  it('keeps a requested board when the member is assigned to it', async () => {
    asMember([MEMBER_PROJECT_ID, FOREIGN_PROJECT_ID])

    await expect(run({ timeProjectId: MEMBER_PROJECT_ID })).resolves.toEqual({
      time_project_id: { $in: [MEMBER_PROJECT_ID] },
    })
  })

  it('leaves a manager unnarrowed but still honours an explicit board', async () => {
    asManager()

    await expect(run({})).resolves.toEqual({})
    await expect(run({ timeProjectId: FOREIGN_PROJECT_ID })).resolves.toEqual({
      time_project_id: FOREIGN_PROJECT_ID,
    })
  })

  it('fails closed when the access decision cannot be made', async () => {
    mockGetFeatureDecisions.mockRejectedValue(new Error('[internal] rbac down'))

    await expect(run({})).resolves.toEqual({ time_project_id: { $in: [IMPOSSIBLE_ID] } })
  })

  it('resolves the caller access once per query', async () => {
    asMember([MEMBER_PROJECT_ID])

    await run({ timeProjectId: MEMBER_PROJECT_ID })

    expect(mockGetFeatureDecisions).toHaveBeenCalledTimes(1)
    expect(mockGetFeatureDecisions).toHaveBeenCalledWith(expect.anything(), USER_ID,
      [TASKS_VIEW_FEATURE, MANAGE_PROJECTS_FEATURE], { tenantId: TENANT_ID, organizationIds: [ORG_ID] })
  })
})

describe('buildTaskStatusListFilters — id narrowing', () => {
  it('keeps the explicit id list for a caller with broad access', async () => {
    asManager()

    await expect(run({ ids: `${STATUS_ID}, ${OTHER_STATUS_ID}` })).resolves.toEqual({
      id: { $in: [STATUS_ID, OTHER_STATUS_ID] },
    })
  })

  it('does not filter by id when none is asked for', async () => {
    asManager()

    await expect(run({ ids: '' })).resolves.toEqual({})
  })

  it('intersects an id list with the project narrowing', async () => {
    asMember([MEMBER_PROJECT_ID])

    await expect(run({ ids: STATUS_ID })).resolves.toEqual({
      time_project_id: { $in: [MEMBER_PROJECT_ID] },
      id: { $in: [STATUS_ID] },
    })
  })

  it('answers a non-member nothing even when they name a column id', async () => {
    asMember([])

    await expect(run({ ids: STATUS_ID })).resolves.toEqual({
      time_project_id: { $in: [IMPOSSIBLE_ID] },
    })
  })

  it('narrows to nothing rather than widening when the id list parses empty', async () => {
    asManager()

    await expect(run({ ids: ' , ' })).resolves.toEqual({ id: { $in: [IMPOSSIBLE_ID] } })
  })
})
