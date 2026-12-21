/**
 * Bounded Work Inbox pagination (#8165).
 *
 * Pins the coordinator contract from `.ai/specs/2026-11-22-bounded-work-inbox-pagination.md`:
 * one global page of keys is selected before anything is hydrated, records
 * loaded stay ≤ limit whatever the offset, legacy prefix providers are reported
 * and bridged through their deprecated `list`, and a failing source is removed and the SAME window is
 * re-selected over the survivors. The SQL half of the contract runs against
 * PostgreSQL in `work-inbox-bounded.pg.test.ts`.
 */

import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'
import {
  clearWorkInboxSources,
  compareWorkInboxRows,
  compareWorkInboxText,
  registerWorkInboxSources,
  sortWorkInboxRows,
} from '../work-inbox/provider'
import type { WorkInboxQuery, WorkInboxRow, WorkInboxScope, WorkInboxSourceContext } from '../work-inbox/provider'
import { sqlWorkInboxReadSession } from '../work-inbox/read-session'
import { listClaimableWorkInbox, listWorkInbox } from '../work-inbox/service'
import { buildUserTaskWorkInboxWhere, userTaskWorkInboxSource } from '../work-inbox/user-task-source'
import { UserTask } from '../../data/entities'
import { makeTaskVisibilityContext } from './helpers/taskVisibilityContext'
import {
  makeBoundedStubSource,
  makeLegacyListSource,
  makeMemoryWorkInboxReadSession,
  type MemoryReadSession,
} from './helpers/workInboxMemory'

const TENANT_ID = '11111111-2222-4333-8444-aaaaaaaaaaaa'
const ORG_ID = '11111111-2222-4333-8444-bbbbbbbbbbbb'
const USER_ID = '11111111-2222-4333-8444-cccccccccccc'
const NOW = new Date('2026-07-28T12:00:00.000Z')

const scope: WorkInboxScope = {
  tenantId: TENANT_ID,
  organizationIds: [ORG_ID],
  userId: USER_ID,
  roles: ['approver'],
  visibility: makeTaskVisibilityContext({
    userId: USER_ID,
    tenantId: TENANT_ID,
    organizationIds: [ORG_ID],
    roleNames: ['approver'],
    grantedFeatures: ['workflows.tasks.view', 'workflows.tasks.view_all'],
  }),
}

function makeQuery(overrides: Partial<WorkInboxQuery> = {}): WorkInboxQuery {
  return {
    kinds: null,
    moduleIds: null,
    entityTypes: null,
    roles: null,
    priorities: null,
    statuses: null,
    overdueOnly: false,
    myWork: false,
    assignedTo: null,
    workflowInstanceId: null,
    limit: 50,
    offset: 0,
    now: NOW,
    ...overrides,
  }
}

function makeRow(overrides: Partial<WorkInboxRow> = {}): WorkInboxRow {
  return {
    id: 'row-1',
    kind: 'user_task',
    moduleId: 'workflows',
    title: 'Work',
    description: null,
    status: 'PENDING',
    priority: null,
    dueDate: null,
    overdue: false,
    createdAt: '2026-07-28T09:00:00.000Z',
    updatedAt: '2026-07-28T09:00:00.000Z',
    assignedTo: null,
    assignedToRoles: null,
    claimedBy: null,
    entityTypes: [],
    entityBindings: [],
    detailHref: null,
    actions: [],
    details: {},
    ...overrides,
  }
}

function makeContext(session: MemoryReadSession, em: unknown = {}): WorkInboxSourceContext {
  return {
    scope,
    resolve: <T,>(name: string): T => {
      if (name === 'workInboxReadSession') return session as T
      if (name === 'em') return em as T
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  }
}

function seriesRows(kind: string, moduleId: string, count: number, startMinute: number, step: number): WorkInboxRow[] {
  return Array.from({ length: count }, (_, index) => {
    const minute = startMinute + index * step
    return makeRow({
      id: `${kind}-${String(index).padStart(4, '0')}`,
      kind,
      moduleId,
      createdAt: new Date(Date.UTC(2026, 6, 1, 0, minute)).toISOString(),
    })
  })
}

describe('canonical ordering (#8165 Q4)', () => {
  test('two undated rows fall through to the creation and id tie-breaks instead of NaN', () => {
    const older = makeRow({ id: 'b', createdAt: '2026-07-01T00:00:00.000Z' })
    const newer = makeRow({ id: 'a', createdAt: '2026-07-02T00:00:00.000Z' })

    expect(compareWorkInboxRows(older, newer)).toBeLessThan(0)
    expect(Number.isNaN(compareWorkInboxRows(older, newer))).toBe(false)
  })

  test('invalid due and creation dates sort as absent (last), never as NaN', () => {
    const rows = [
      makeRow({ id: 'invalid-due', dueDate: 'not-a-date' }),
      makeRow({ id: 'dated', dueDate: '2026-08-01T00:00:00.000Z' }),
      makeRow({ id: 'invalid-created', createdAt: 'nope' }),
    ]

    expect(sortWorkInboxRows(rows).map((row) => row.id)).toEqual(['dated', 'invalid-due', 'invalid-created'])
  })

  test('equal sort keys tie-break by id, then module, then kind — never by registry order', () => {
    const fromTask = makeRow({ id: 'same', kind: 'user_task', moduleId: 'workflows' })
    const fromProposal = makeRow({ id: 'same', kind: 'agent_disposition', moduleId: 'agent_orchestrator' })

    expect(sortWorkInboxRows([fromTask, fromProposal])).toEqual(sortWorkInboxRows([fromProposal, fromTask]))
    expect(sortWorkInboxRows([fromTask, fromProposal])[0]?.moduleId).toBe('agent_orchestrator')
  })

  test('text tie-breaks use UTF-8 byte order (PostgreSQL COLLATE "C")', () => {
    expect(compareWorkInboxText('Z', 'a')).toBeLessThan(0)
    expect(compareWorkInboxText('￿', '\u{1F600}')).toBeLessThan(0)
    expect(compareWorkInboxText('abc', 'abc')).toBe(0)
  })

  test('the comparator is antisymmetric and transitive over a mixed sample', () => {
    const sample = [
      makeRow({ id: 'a', priority: 'high' }),
      makeRow({ id: 'b', priority: null, dueDate: '2026-08-01T00:00:00.000Z' }),
      makeRow({ id: 'c', priority: 'medium' }),
      makeRow({ id: 'd', priority: 'low', dueDate: 'bad' }),
      makeRow({ id: 'e', priority: null, createdAt: 'bad' }),
    ]
    for (const left of sample) {
      for (const right of sample) {
        expect(Math.sign(compareWorkInboxRows(left, right)) + Math.sign(compareWorkInboxRows(right, left))).toBe(0)
        for (const third of sample) {
          if (compareWorkInboxRows(left, right) < 0 && compareWorkInboxRows(right, third) < 0) {
            expect(compareWorkInboxRows(left, third)).toBeLessThan(0)
          }
        }
      }
    }
  })
})

describe('bounded coordinator', () => {
  let session: MemoryReadSession

  beforeEach(() => {
    clearWorkInboxSources()
    session = makeMemoryWorkInboxReadSession()
  })

  test('interleaved sources page against one global order, at the start, inside and deep', async () => {
    const tasks = makeBoundedStubSource('user_task', 'workflows', seriesRows('user_task', 'workflows', 30, 0, 2))
    const proposals = makeBoundedStubSource(
      'agent_disposition',
      'agent_orchestrator',
      seriesRows('agent_disposition', 'agent_orchestrator', 30, 1, 2),
    )
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])
    registerWorkInboxSources([{ moduleId: 'agent_orchestrator', sources: [proposals] }])
    const reference = sortWorkInboxRows([
      ...seriesRows('user_task', 'workflows', 30, 0, 2),
      ...seriesRows('agent_disposition', 'agent_orchestrator', 30, 1, 2),
    ]).map((row) => row.id)

    for (const offset of [0, 20, 55]) {
      const result = await listWorkInbox(makeQuery({ limit: 20, offset }), makeContext(session))
      expect(result.rows.map((row) => row.id)).toEqual(reference.slice(offset, offset + 20))
      expect(result.total).toBe(60)
      expect(result.candidateCount).toBe(Math.min(20, 60 - offset))
    }
  })

  test('hydrates only the selected page: records loaded never grow with the offset', async () => {
    const tasks = makeBoundedStubSource('user_task', 'workflows', seriesRows('user_task', 'workflows', 400, 0, 1))
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])

    await listWorkInbox(makeQuery({ limit: 10, offset: 380 }), makeContext(session))

    expect(tasks.hydratedIds).toHaveLength(1)
    expect(tasks.hydratedIds[0]).toHaveLength(10)
    expect(session.selectedWindows).toEqual([{ limit: 10, offset: 380, sources: ['user_task'] }])
  })

  test('an offset past the total hydrates nothing and still reports the exact total', async () => {
    const tasks = makeBoundedStubSource('user_task', 'workflows', seriesRows('user_task', 'workflows', 3, 0, 1))
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])

    const result = await listWorkInbox(makeQuery({ limit: 10, offset: 100000 }), makeContext(session))

    expect(result.rows).toEqual([])
    expect(result.total).toBe(3)
    expect(result.candidateCount).toBe(0)
    expect(tasks.hydratedIds).toEqual([])
    expect(session.selectedWindows).toEqual([])
  })

  test('a legacy prefix-only provider is reported and still merged through the deprecated list bridge', async () => {
    const legacy = makeLegacyListSource('legacy_kind', 'legacy_module')
    legacy.list.mockImplementation(async () => ({
      rows: [makeRow({ id: 'legacy-1', kind: 'legacy_kind', moduleId: 'legacy_module', priority: 'high' })],
      total: 1,
    }))
    const tasks = makeBoundedStubSource('user_task', 'workflows', [makeRow({ id: 'task-1' })])
    registerWorkInboxSources([{ moduleId: 'legacy_module', sources: [legacy] }])
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])

    const result = await listWorkInbox(makeQuery({ limit: 10, offset: 0 }), makeContext(session))

    expect(legacy.list).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 0, limit: 10 }),
      expect.anything(),
    )
    expect(result.rows.map((row) => row.id)).toEqual(['legacy-1', 'task-1'])
    expect(result.total).toBe(2)
    expect(result.kinds).toEqual(expect.arrayContaining(['user_task', 'legacy_kind']))
    expect(result.degradedKinds).toEqual(['legacy_kind'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'legacy_module', kind: 'legacy_kind', code: 'bounded-pagination-unsupported' },
    ])
  })

  test('the legacy bridge reads the bounded sources as the same prefix and pages the merged window', async () => {
    const legacy = makeLegacyListSource('legacy_kind', 'legacy_module')
    legacy.list.mockImplementation(async () => ({
      rows: seriesRows('legacy_kind', 'legacy_module', 3, 1, 2),
      total: 3,
    }))
    const tasks = makeBoundedStubSource('user_task', 'workflows', seriesRows('user_task', 'workflows', 3, 0, 2))
    registerWorkInboxSources([{ moduleId: 'legacy_module', sources: [legacy] }])
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])

    const all = sortWorkInboxRows([
      ...seriesRows('legacy_kind', 'legacy_module', 3, 1, 2),
      ...seriesRows('user_task', 'workflows', 3, 0, 2),
    ])
    const result = await listWorkInbox(makeQuery({ limit: 2, offset: 2 }), makeContext(session))

    expect(legacy.list).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, limit: 4 }), expect.anything())
    expect(session.selectedWindows).toEqual([{ limit: 4, offset: 0, sources: ['user_task'] }])
    expect(result.rows.map((row) => row.id)).toEqual(all.slice(2, 4).map((row) => row.id))
    expect(result.total).toBe(6)
    expect(result.candidateCount).toBe(2)
  })

  test('a failing legacy provider is reported as failed and does not hide bounded work', async () => {
    const legacy = makeLegacyListSource('legacy_kind', 'legacy_module')
    legacy.list.mockImplementation(async () => {
      throw new Error('legacy outage')
    })
    const tasks = makeBoundedStubSource('user_task', 'workflows', [makeRow({ id: 'task-1' })])
    registerWorkInboxSources([{ moduleId: 'legacy_module', sources: [legacy] }])
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])

    const result = await listWorkInbox(makeQuery(), makeContext(session))

    expect(result.rows.map((row) => row.id)).toEqual(['task-1'])
    expect(result.kinds).toEqual(['user_task'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'legacy_module', kind: 'legacy_kind', code: 'bounded-pagination-unsupported' },
      { moduleId: 'legacy_module', kind: 'legacy_kind', code: 'source-failed' },
    ])
  })

  test('no admitted source returns an empty page without a degraded false positive', async () => {
    const result = await listWorkInbox(makeQuery(), makeContext(session))

    expect(result).toMatchObject({ rows: [], total: 0, kinds: [], degradedKinds: [], sourceIssues: [] })
  })

  test('a hydration failure removes that source and re-selects the same window over the survivors', async () => {
    const tasks = makeBoundedStubSource('user_task', 'workflows', seriesRows('user_task', 'workflows', 5, 0, 2))
    const proposals = makeBoundedStubSource(
      'agent_disposition',
      'agent_orchestrator',
      seriesRows('agent_disposition', 'agent_orchestrator', 5, 1, 2),
      {
        hydrate: async () => {
          throw new Error('[internal] proposal store unavailable')
        },
      },
    )
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])
    registerWorkInboxSources([{ moduleId: 'agent_orchestrator', sources: [proposals] }])

    const result = await listWorkInbox(makeQuery({ limit: 4, offset: 1 }), makeContext(session))

    expect(result.rows.map((row) => row.id)).toEqual([
      'user_task-0001',
      'user_task-0002',
      'user_task-0003',
      'user_task-0004',
    ])
    expect(result.total).toBe(5)
    expect(result.kinds).toEqual(['user_task'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'agent_orchestrator', kind: 'agent_disposition', code: 'source-failed' },
    ])
    expect(session.selectedWindows).toHaveLength(2)
  })

  test('a hydrator returning a row outside the selected page is treated as a failed source', async () => {
    const tasks = makeBoundedStubSource('user_task', 'workflows', seriesRows('user_task', 'workflows', 3, 0, 1), {
      hydrate: async () => ({ rows: [makeRow({ id: 'not-selected' })], total: 1 }),
    })
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])

    const result = await listWorkInbox(makeQuery(), makeContext(session))

    expect(result.rows).toEqual([])
    expect(result.total).toBe(0)
    expect(result.degradedKinds).toEqual(['user_task'])
  })

  test('a row must belong to the source that contributed its key', async () => {
    const row = makeRow()
    const tasks = makeBoundedStubSource('user_task', 'workflows', [row], {
      hydrate: async () => ({ rows: [{ ...row, moduleId: 'other' }], total: 1 }),
    })
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])
    const result = await listWorkInbox(makeQuery(), makeContext(session))
    expect(result.rows).toEqual([])
    expect(result.degradedKinds).toEqual(['user_task'])
  })

  test('a provider timeout during hydration leaves healthy sources available', async () => {
    const failure = Object.assign(new Error('provider timeout'), { code: 'ETIMEDOUT' })
    const tasks = makeBoundedStubSource('user_task', 'workflows', [makeRow()], {
      hydrate: async () => { throw failure },
    })
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])
    const other = makeBoundedStubSource('other', 'other', [makeRow({ kind: 'other', moduleId: 'other', id: 'ok' })])
    registerWorkInboxSources([{ moduleId: 'other', sources: [other] }])
    const result = await listWorkInbox(makeQuery(), makeContext(session))
    expect(result.rows.map((row) => row.id)).toEqual(['ok'])
    expect(result.degradedKinds).toEqual(['user_task'])
  })

  test('a failure establishing the shared savepoint fails the request', async () => {
    const tasks = makeBoundedStubSource('user_task', 'workflows', [makeRow()])
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])
    const em = { transactional: async () => { throw new Error('connection unavailable') } }
    session.isolate = sqlWorkInboxReadSession.isolate
    await expect(listWorkInbox(makeQuery(), makeContext(session, em))).rejects.toThrow('read transaction failed')
  })

  test('a failed rollback cannot be mistaken for an isolated source error', async () => {
    const transaction = {}
    const execute = jest.fn(async () => { throw new Error('aborted transaction') })
    const em = {
      transactional: (work: (nested: unknown) => Promise<unknown>) => work({}),
      getConnection: () => ({ execute }),
      getTransactionContext: () => transaction,
    } as unknown as EntityManager
    await expect(sqlWorkInboxReadSession.isolate(em, async () => {
      throw new Error('provider failure')
    })).rejects.toThrow('read transaction failed')
    expect(execute).toHaveBeenCalledWith('select 1', [], 'get', transaction)
  })

  test('counts that exceed the exact integer range when combined fail the request', async () => {
    for (const name of ['alpha', 'beta']) {
      const source = makeBoundedStubSource(name, name, [makeRow({ kind: name, moduleId: name })])
      registerWorkInboxSources([{ moduleId: name, sources: [source] }])
    }
    session.countKeys = async () => ({ total: Number.MAX_SAFE_INTEGER, distinctIds: Number.MAX_SAFE_INTEGER })
    await expect(listWorkInbox(makeQuery(), makeContext(session))).rejects.toThrow('safe integer range')
  })

  test('a source that cannot match the query contributes zero and stays a healthy kind', async () => {
    const constant = makeBoundedStubSource('agent_disposition', 'agent_orchestrator', [])
    constant.bounded = { prepare: async () => null }
    registerWorkInboxSources([{ moduleId: 'agent_orchestrator', sources: [constant] }])

    const result = await listWorkInbox(makeQuery({ statuses: ['COMPLETED'] }), makeContext(session))

    expect(result).toMatchObject({ rows: [], total: 0, kinds: ['agent_disposition'], degradedKinds: [] })
  })

  test('claim-next walks the bounded page', async () => {
    const tasks = makeBoundedStubSource('user_task', 'workflows', [
      makeRow({ id: 'queued', assignedToRoles: ['approver'] }),
      makeRow({ id: 'mine', assignedTo: USER_ID, assignedToRoles: ['approver'] }),
    ])
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [tasks] }])

    const candidates = await listClaimableWorkInbox(makeQuery(), makeContext(session))

    expect(candidates.map((row) => row.id)).toEqual(['queued'])
  })
})

describe('user_task bounded source', () => {
  function task(id: string, overrides: Partial<UserTask> = {}): UserTask {
    const row = new UserTask()
    Object.assign(row, {
      id,
      workflowInstanceId: '11111111-2222-4333-8444-666666666666',
      stepInstanceId: '11111111-2222-4333-8444-777777777777',
      branchInstanceId: null,
      taskName: `Task ${id}`,
      description: null,
      status: 'PENDING',
      formSchema: null,
      formData: null,
      assignedTo: null,
      assignedToRoles: ['approver'],
      claimedBy: null,
      claimedAt: null,
      dueDate: null,
      entityBindings: null,
      priority: null,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: new Date('2026-07-28T09:00:00.000Z'),
      updatedAt: new Date('2026-07-28T09:30:00.000Z'),
      ...overrides,
    })
    return row
  }

  test('declares its candidates with the same WHERE the §6.4 rule builds, and no prefix', async () => {
    const em = { find: jest.fn(async () => []) }
    const context = makeContext(makeMemoryWorkInboxReadSession(), em)
    const query = makeQuery({ myWork: true, offset: 100000, limit: 100 })

    const preparation = await userTaskWorkInboxSource.bounded!.prepare(query, context)

    expect(preparation?.keys.entity).toBe(UserTask)
    expect(preparation?.keys.where).toEqual(buildUserTaskWorkInboxWhere(query, scope))
    expect(preparation?.keys.columns).toEqual({
      id: 'id',
      priority: 'priority',
      dueAt: 'dueDate',
      createdAt: 'createdAt',
    })
    expect(em.find).not.toHaveBeenCalled()
  })

  test('hydrates only the selected ids, inside the same scoped WHERE', async () => {
    const em = { find: jest.fn(async () => [task('t-2'), task('t-1')]) }
    const context = makeContext(makeMemoryWorkInboxReadSession(), em)
    const query = makeQuery()
    const preparation = await userTaskWorkInboxSource.bounded!.prepare(query, context)

    const result = await preparation!.hydrate(['t-1', 't-2'], context)

    const [entity, where, options] = em.find.mock.calls[0] as unknown as [unknown, Record<string, unknown>, unknown]
    expect(entity).toBe(UserTask)
    expect(where).toEqual({ $and: [buildUserTaskWorkInboxWhere(query, scope), { id: { $in: ['t-1', 't-2'] } }] })
    expect(options).toBeUndefined()
    expect(result.rows.map((row) => row.id).sort()).toEqual(['t-1', 't-2'])
  })

  test('the coordinator restores canonical order whatever order hydration returns', async () => {
    clearWorkInboxSources()
    const first = task('11111111-0000-4000-8000-000000000001', { priority: 'high' })
    const second = task('11111111-0000-4000-8000-000000000002', { priority: 'low' })
    const em = {
      findAndCount: jest.fn(async () => [[second, first], 2]),
      find: jest.fn(async () => [second, first]),
    }
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [userTaskWorkInboxSource] }])

    const result = await listWorkInbox(makeQuery(), makeContext(makeMemoryWorkInboxReadSession(), em as unknown as EntityManager))

    expect(result.rows.map((row) => row.id)).toEqual([first.id, second.id])
    expect(result.total).toBe(2)
  })
})
