/** @jest-environment node */
// R3 pinned: a task query that is not intersected with `resolveTaskListAccess` hands a
// non-member another client's task titles. Every branch of the list filter is
// exercised here, including the "asked for one id" path the drawer uses.
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args),
}))

import { SUPPORT_FILTER_MAX_TASK_IDS, buildTaskListFilters, markTaskListTotalCapped } from '../route'
import { StaffTeamMember, StaffTimeProjectMember } from '../../../../data/entities'
import { MANAGE_PROJECTS_FEATURE } from '../../../../lib/time-tracking/access'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const mockGetFeatureDecisions = jest.fn()
const rbacService = { getFeatureDecisionsForOrganizations: mockGetFeatureDecisions }
const TASKS_VIEW_FEATURE = 'staff.timesheets.tasks.view'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const STAFF_MEMBER_ID = '55555555-5555-4555-8555-555555555555'
const MEMBER_PROJECT_ID = '44444444-4444-4444-8444-444444444444'
const FOREIGN_PROJECT_ID = '44444444-4444-4444-8444-4444444444ff'
const TASK_ID = 'bbbbbbbb-0000-4000-8000-000000000001'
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

const run = (query: QueryInput) => buildTaskListFilters(query as never, ctxFor())

beforeEach(() => {
  mockGetFeatureDecisions.mockReset()
  assignedProjectIds = []
})

describe('buildTaskListFilters — project access', () => {
  it('narrows a member to the projects they are assigned to', async () => {
    asMember([MEMBER_PROJECT_ID])

    await expect(run({})).resolves.toEqual({ time_project_id: { $in: [MEMBER_PROJECT_ID] } })
  })

  it('gives a non-member nothing from the list', async () => {
    asMember([])

    await expect(run({})).resolves.toEqual({ time_project_id: { $in: [IMPOSSIBLE_ID] } })
  })

  it('gives a non-member nothing when they ask for one id', async () => {
    asMember([])

    await expect(run({ id: TASK_ID })).resolves.toEqual({ time_project_id: { $in: [IMPOSSIBLE_ID] } })
    await expect(run({ ids: TASK_ID })).resolves.toEqual({ time_project_id: { $in: [IMPOSSIBLE_ID] } })
  })

  it('refuses a project the member is not assigned to, even when named explicitly', async () => {
    asMember([MEMBER_PROJECT_ID])

    await expect(run({ timeProjectId: FOREIGN_PROJECT_ID })).resolves.toEqual({
      time_project_id: { $in: [IMPOSSIBLE_ID] },
    })
  })

  it('keeps a requested project when the member is assigned to it', async () => {
    asMember([MEMBER_PROJECT_ID, FOREIGN_PROJECT_ID])

    await expect(run({ timeProjectId: MEMBER_PROJECT_ID })).resolves.toEqual({
      time_project_id: { $in: [MEMBER_PROJECT_ID] },
    })
  })

  it('leaves a manager unnarrowed but still honours an explicit project', async () => {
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

    await run({ q: 'koszyk' })

    expect(mockGetFeatureDecisions).toHaveBeenCalledTimes(1)
    expect(mockGetFeatureDecisions).toHaveBeenCalledWith(expect.anything(), USER_ID,
      [TASKS_VIEW_FEATURE, MANAGE_PROJECTS_FEATURE], { tenantId: TENANT_ID, organizationIds: [ORG_ID] })
  })
})

describe('buildTaskListFilters — board and drawer filters', () => {
  beforeEach(() => {
    asManager()
  })

  it('excludes children when the board asks for top-level only', async () => {
    await expect(run({ topLevelOnly: 'true' })).resolves.toEqual({ parent_task_id: { $eq: null } })
  })

  it('does not filter by parent unless asked', async () => {
    await expect(run({ topLevelOnly: 'false' })).resolves.toEqual({})
  })

  it('returns one parent checklist when a parent is named', async () => {
    await expect(run({ parentTaskId: TASK_ID, topLevelOnly: 'true' })).resolves.toEqual({
      parent_task_id: TASK_ID,
    })
  })

  it('filters by column, assignee and title search', async () => {
    const filters = await run({
      taskStatusId: 'aaaaaaaa-0000-4000-8000-000000000002',
      assigneeStaffMemberId: '66666666-6666-4666-8666-666666666666',
      q: 'koszyk',
    })

    expect(filters).toEqual({
      task_status_id: 'aaaaaaaa-0000-4000-8000-000000000002',
      assignee_staff_member_id: '66666666-6666-4666-8666-666666666666',
      title: { $ilike: '%koszyk%' },
    })
  })

  it('intersects an id list with the project narrowing', async () => {
    asMember([MEMBER_PROJECT_ID])

    await expect(run({ ids: `${TASK_ID}, ${IMPOSSIBLE_ID}` })).resolves.toEqual({
      time_project_id: { $in: [MEMBER_PROJECT_ID] },
      id: { $in: [TASK_ID, IMPOSSIBLE_ID] },
    })
  })
})

/**
 * W9 — the board's tag chips used to filter loaded rows only, so a match on page two
 * was invisible. The server filter must mean exactly what the chips mean: every
 * selected tag, not any of them.
 */
describe('buildTaskListFilters — tag filter (W9)', () => {
  const TAG_A = 'cccccccc-0000-4000-8000-00000000000a'
  const TAG_B = 'cccccccc-0000-4000-8000-00000000000b'
  const TASK_A = 'bbbbbbbb-0000-4000-8000-00000000000a'
  const TASK_B = 'bbbbbbbb-0000-4000-8000-00000000000b'

  type TagRow = { taskId: string; tagId: string }

  function ctxWithTagRows(rows: TagRow[] | Error): CrudCtx {
    const find = jest.fn().mockReturnThis()
    const query = {
      select: jest.fn().mockReturnThis(),
      where: find,
      groupBy: jest.fn().mockReturnThis(),
      having: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      execute: async () => {
        if (rows instanceof Error) throw rows
        const ids = find.mock.calls.find(([key]) => key === 'tag_id')?.[2] as string[]
        const count = query.having.mock.calls[0][2]
        const cursor = find.mock.calls.filter(([key]) => key === 'task_id').at(-1)?.[2] as string | undefined
        const tagsByTask = new Map<string, Set<string>>()
        for (const row of rows) {
          if (!ids.includes(row.tagId)) continue
          const tags = tagsByTask.get(row.taskId) ?? new Set<string>()
          tags.add(row.tagId)
          tagsByTask.set(row.taskId, tags)
        }
        return [...tagsByTask.keys()].sort()
          .filter(task => (!cursor || task > cursor) && tagsByTask.get(task)?.size === count)
          .slice(0, query.limit.mock.calls[0][0])
          .map(task_id => ({ task_id }))
      },
    }
    return {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
      container: {
        resolve: (name: string) => {
          if (name === 'em') return { fork: () => ({ getKysely: () => ({ selectFrom: () => query }) }) }
          if (name === 'rbacService') return rbacService
          throw new Error(`[internal] unexpected resolve ${name}`)
        },
      },
      __find: find,
    } as unknown as CrudCtx
  }

  const runWithTags = (query: QueryInput, rows: TagRow[] | Error) =>
    buildTaskListFilters(query as never, ctxWithTagRows(rows))

  beforeEach(() => {
    asManager()
  })

  it('keeps only tasks carrying every selected tag', async () => {
    const rows = [
      { taskId: TASK_A, tagId: TAG_A },
      { taskId: TASK_A, tagId: TAG_B },
      { taskId: TASK_B, tagId: TAG_A },
    ]

    await expect(runWithTags({ tagIds: `${TAG_A},${TAG_B}` }, rows)).resolves.toEqual({
      id: { $in: [TASK_A] },
    })
  })

  it('matches every task carrying the single selected tag', async () => {
    const rows = [
      { taskId: TASK_A, tagId: TAG_A },
      { taskId: TASK_B, tagId: TAG_A },
    ]

    await expect(runWithTags({ tagIds: TAG_A }, rows)).resolves.toEqual({
      id: { $in: [TASK_A, TASK_B] },
    })
  })

  it('preserves tagged matches beyond the first ID batch', async () => {
    const rows = Array.from({ length: 1001 }, (_, index) => ({
      taskId: 'bbbbbbbb-0000-4000-8000-' + String(index).padStart(12, '0'), tagId: TAG_A,
    }))
    const result = await runWithTags({ tagIds: TAG_A }, rows)
    expect(result.id).toEqual({ $in: rows.map(({ taskId }) => taskId) })
  })

  it('narrows to nothing when no task carries the combination', async () => {
    await expect(runWithTags({ tagIds: `${TAG_A},${TAG_B}` }, [])).resolves.toEqual({
      id: { $in: [IMPOSSIBLE_ID] },
    })
  })

  it('narrows to nothing rather than widening when the lookup fails', async () => {
    await expect(
      runWithTags({ tagIds: TAG_A }, new Error('[internal] db down')),
    ).resolves.toEqual({ id: { $in: [IMPOSSIBLE_ID] } })
  })

  it('scopes the tag lookup to the caller tenant and organization', async () => {
    const ctx = ctxWithTagRows([{ taskId: TASK_A, tagId: TAG_A }])
    await buildTaskListFilters({ tagIds: TAG_A } as never, ctx)

    const find = (ctx as unknown as { __find: jest.Mock }).__find
    expect(find).toHaveBeenCalledWith('tenant_id', '=', TENANT_ID)
    expect(find).toHaveBeenCalledWith('organization_id', 'in', [ORG_ID])
    expect(find).toHaveBeenCalledWith('tag_id', 'in', [TAG_A])
  })

  it('intersects the tag filter with an explicit id list', async () => {
    const rows = [
      { taskId: TASK_A, tagId: TAG_A },
      { taskId: TASK_B, tagId: TAG_A },
    ]

    await expect(runWithTags({ tagIds: TAG_A, ids: TASK_B }, rows)).resolves.toEqual({
      id: { $in: [TASK_B] },
    })
  })

  it('does not query tags when no tag is selected', async () => {
    const ctx = ctxWithTagRows([])
    await buildTaskListFilters({} as never, ctx)

    expect((ctx as unknown as { __find: jest.Mock }).__find).not.toHaveBeenCalled()
  })
})

describe('buildTaskListFilters — support filters', () => {
  const TASK_A = 'bbbbbbbb-0000-4000-8000-00000000001a'
  const TASK_B = 'bbbbbbbb-0000-4000-8000-00000000001b'

  function ctxWithTicketRows(rows: { taskId: string }[] | Error) {
    const find = jest.fn(async () => {
      if (rows instanceof Error) throw rows
      return rows
    })
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
      container: {
        resolve: (name: string) => {
          if (name === 'em') return { fork: () => ({ find }) }
          if (name === 'rbacService') return rbacService
          throw new Error(`[internal] unexpected resolve ${name}`)
        },
      },
    } as unknown as CrudCtx
    return { ctx, find }
  }

  beforeEach(() => {
    asManager()
  })

  it('caps the materialized ticket lookup, newest first, and scopes it', async () => {
    const { ctx, find } = ctxWithTicketRows([{ taskId: TASK_A }])

    await expect(buildTaskListFilters({ supportUnnotified: 'true' } as never, ctx)).resolves.toEqual({ id: { $in: [TASK_A] } })

    expect(find.mock.calls[0][1]).toEqual(expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, unnotifiedAt: { $ne: null } }))
    expect(find.mock.calls[0][2]).toEqual(expect.objectContaining({ limit: SUPPORT_FILTER_MAX_TASK_IDS + 1, orderBy: { createdAt: 'desc' } }))
  })

  it('reports a truncated support filter as a capped total', async () => {
    const rows = Array.from({ length: SUPPORT_FILTER_MAX_TASK_IDS + 1 }, (_unused, index) => ({ taskId: `task-${index}` }))
    const { ctx } = ctxWithTicketRows(rows)
    const request = new Request('http://localhost/api/staff/timesheets/tasks?supportCategory=billing')
    const scopedCtx = { ...ctx, request } as CrudCtx

    const filters = await buildTaskListFilters({ supportCategory: 'billing' } as never, scopedCtx)
    const narrowed = (filters.id as { $in: string[] }).$in
    expect(narrowed).toHaveLength(SUPPORT_FILTER_MAX_TASK_IDS)

    const payload: Record<string, unknown> = { items: [], total: SUPPORT_FILTER_MAX_TASK_IDS }
    markTaskListTotalCapped(payload, { request })
    expect(payload.totalIsCapped).toBe(true)
  })

  it('leaves the total uncapped when the support filter fits', async () => {
    const { ctx } = ctxWithTicketRows([{ taskId: TASK_A }])
    const request = new Request('http://localhost/api/staff/timesheets/tasks?supportCategory=billing')
    await buildTaskListFilters({ supportCategory: 'billing' } as never, { ...ctx, request } as CrudCtx)

    const payload: Record<string, unknown> = { items: [], total: 1 }
    markTaskListTotalCapped(payload, { request })
    expect(payload.totalIsCapped).toBeUndefined()
  })

  it('intersects the support filter with an explicit id list', async () => {
    const { ctx } = ctxWithTicketRows([{ taskId: TASK_A }, { taskId: TASK_B }])
    await expect(buildTaskListFilters({ supportCategory: 'billing', ids: `${TASK_B},${TASK_ID}` } as never, ctx)).resolves.toEqual({
      id: { $in: [TASK_B] },
    })
  })

  it('narrows to nothing rather than widening when the lookup fails', async () => {
    const { ctx } = ctxWithTicketRows(new Error('[internal] db down'))
    await expect(buildTaskListFilters({ supportCategory: 'billing' } as never, ctx)).resolves.toEqual({ id: { $in: [IMPOSSIBLE_ID] } })
  })

  it('rethrows an encryption outage instead of narrowing to nothing (D37)', async () => {
    const unavailable = new EncryptionUnavailableError()
    const { ctx } = ctxWithTicketRows(unavailable)
    await expect(buildTaskListFilters({ supportCategory: 'billing' } as never, ctx)).rejects.toBe(unavailable)
  })
})
