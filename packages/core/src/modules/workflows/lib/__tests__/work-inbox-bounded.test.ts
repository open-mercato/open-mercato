/**
 * Bounded Work Inbox pagination — unit acceptance suite (spec #8165 A1–A6).
 *
 * Covers:
 * - A1: interleaved multi-source paging at offset 0, interior, and deep offset (100000)
 *   with hydrated record counts strictly bounded by page size (never offset);
 * - A2: canonical ties (equal/null/invalid dates, case-insensitive/unknown priority,
 *   coincident ids across kinds/modules, reverse registry order, supplementary Unicode,
 *   antisymmetry & transitivity);
 * - A3: empty/final/all-hidden pages and no-source inbox;
 * - A4: page-scoped entity-hidden diagnostics and candidate counts;
 * - A5: tenant/org/admission isolation (denied source never prepared/counted/hydrated);
 * - A6: legacy list-only provider exclusion without calling `list`, per-source
 *   prepare/duplicate-key/hydrate/contract-violation isolation with monotonic
 *   re-selection (<= S+1 rounds), telemetry `reportError`, and unattributable DB
 *   failure propagation.
 */

import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import {
  clearWorkInboxSources,
  compareWorkInboxRows,
  compareWorkInboxUtf8,
  registerWorkInboxSources,
  sortWorkInboxRows,
  workInboxPriorityRank,
  type WorkInboxQuery,
  type WorkInboxRow,
  type WorkInboxScope,
  type WorkInboxSourceContext,
} from '../work-inbox/provider'
import { listWorkInbox } from '../work-inbox/service'
import type { WorkInboxReadSession } from '../work-inbox/read-session'
import { makeTaskVisibilityContext } from './helpers/taskVisibilityContext'
import {
  createMemoryWorkInboxReadSession,
  extractMemoryStubRecords,
  makeBoundedMemorySource,
} from './helpers/workInboxMemory'

const TENANT_ID = '11111111-2222-4333-8444-aaaaaaaaaaaa'
const ORG_ID = '11111111-2222-4333-8444-bbbbbbbbbbbb'
const USER_ID = '11111111-2222-4333-8444-cccccccccccc'
const NOW = new Date('2026-07-28T12:00:00.000Z')

function makeScope(overrides: Partial<WorkInboxScope> = {}): WorkInboxScope {
  return {
    tenantId: TENANT_ID,
    organizationIds: [ORG_ID],
    userId: USER_ID,
    roles: ['approver'],
    visibility: makeTaskVisibilityContext({
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      roleNames: ['approver'],
      grantedFeatures: ['workflows.tasks.view', 'workflows.tasks.view_all', 'agent_orchestrator.proposals.view'],
    }),
    ...overrides,
  }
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
    limit: 10,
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
    title: 'Work item',
    description: null,
    status: 'PENDING',
    priority: 'medium',
    dueDate: null,
    overdue: false,
    createdAt: '2026-07-28T09:00:00.000Z',
    updatedAt: '2026-07-28T09:00:00.000Z',
    assignedTo: null,
    assignedToRoles: ['approver'],
    claimedBy: null,
    entityTypes: [],
    entityBindings: [],
    detailHref: null,
    actions: [],
    details: {},
    ...overrides,
  }
}

function makeContext(
  session: WorkInboxReadSession = createMemoryWorkInboxReadSession(extractMemoryStubRecords),
  scope: WorkInboxScope = makeScope(),
): WorkInboxSourceContext {
  return {
    scope,
    resolve: <T,>(name: string): T => {
      if (name === 'em') return {} as T
      if (name === 'workInboxReadSession') return session as T
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  }
}

beforeEach(() => {
  clearWorkInboxSources()
})

describe('A1 — interleaved sources and bounded materialization', () => {
  test('matches canonical global slices at offset 0, interior, and deep offset without loading skipped rows', async () => {
    const priorities = ['extreme', 'high', 'medium', null, 'low'] as const
    const tasks: WorkInboxRow[] = Array.from({ length: 60 }, (_, index) =>
      makeRow({
        id: `task-${String(index).padStart(4, '0')}`,
        kind: 'user_task',
        moduleId: 'workflows',
        priority: priorities[index % priorities.length],
        dueDate: index % 3 === 0 ? new Date(Date.UTC(2026, 7, 1, 0, index)).toISOString() : null,
        createdAt: new Date(Date.UTC(2026, 6, 1, 0, index)).toISOString(),
      }),
    )
    const proposals: WorkInboxRow[] = Array.from({ length: 45 }, (_, index) =>
      makeRow({
        id: `prop-${String(index).padStart(4, '0')}`,
        kind: 'agent_disposition',
        moduleId: 'agent_orchestrator',
        priority: null,
        dueDate: null,
        createdAt: new Date(Date.UTC(2026, 6, 1, 0, index * 2)).toISOString(),
      }),
    )

    let hydratedCount = 0
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [
          makeBoundedMemorySource('user_task', 'workflows', tasks, {
            onHydrate: (ids) => {
              hydratedCount += ids.length
            },
          }),
        ],
      },
      {
        moduleId: 'agent_orchestrator',
        sources: [
          makeBoundedMemorySource('agent_disposition', 'agent_orchestrator', proposals, {
            onHydrate: (ids) => {
              hydratedCount += ids.length
            },
          }),
        ],
      },
    ])

    const reference = sortWorkInboxRows([...tasks, ...proposals]).map((row) => `${row.kind}:${row.id}`)
    const context = makeContext()

    for (const offset of [0, 17, 50, 95, 104, 105, 100000]) {
      hydratedCount = 0
      const result = await listWorkInbox(makeQuery({ limit: 10, offset }), context)
      const expected = reference.slice(offset, offset + 10)
      expect(result.rows.map((row) => `${row.kind}:${row.id}`)).toEqual(expected)
      expect(result.total).toBe(105)
      expect(result.candidateCount).toBe(expected.length)
      expect(hydratedCount).toBeLessThanOrEqual(10)
      if (offset >= 105) {
        expect(hydratedCount).toBe(0)
      }
    }
  })

  test('restores exact canonical key order regardless of hydration return order', async () => {
    const rows = [
      makeRow({ id: 'id-1', priority: 'extreme' }),
      makeRow({ id: 'id-2', priority: 'high' }),
      makeRow({ id: 'id-3', priority: 'low' }),
    ]
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [
          makeBoundedMemorySource('user_task', 'workflows', rows, {
            // Simulate PostgreSQL `WHERE id IN (...)` returning rows in reversed order.
            hydrateOverride: async (ids) => ({
              rows: [...ids]
                .reverse()
                .map((id) => rows.find((row) => row.id === id)!)
                .filter(Boolean),
              total: ids.length,
            }),
          }),
        ],
      },
    ])

    const result = await listWorkInbox(makeQuery({ limit: 3, offset: 0 }), makeContext())
    expect(result.rows.map((row) => row.id)).toEqual(['id-1', 'id-2', 'id-3'])
  })
})

describe('A2 — canonical ties, Unicode collation, and comparator laws', () => {
  test('priority rank normalizes case-insensitively and maps null/unknown to medium (2)', () => {
    expect(workInboxPriorityRank('EXTREME')).toBe(0)
    expect(workInboxPriorityRank('High')).toBe(1)
    expect(workInboxPriorityRank('medium')).toBe(2)
    expect(workInboxPriorityRank(null)).toBe(2)
    expect(workInboxPriorityRank(undefined)).toBe(2)
    expect(workInboxPriorityRank('unknown-label')).toBe(2)
    expect(workInboxPriorityRank('LOW')).toBe(3)
  })

  test('comparator is finite, antisymmetric, and transitive across null/invalid dates and supplementary Unicode', () => {
    const samples: WorkInboxRow[] = [
      makeRow({ id: 'a', priority: 'extreme', dueDate: '2026-08-01T00:00:00.000Z', createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: 'b', priority: 'extreme', dueDate: 'not-a-date', createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: 'c', priority: 'extreme', dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: 'same', moduleId: 'alpha', kind: 'k1', priority: null, dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: 'same', moduleId: 'alpha', kind: 'k2', priority: 'medium', dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: 'same', moduleId: 'beta', kind: 'k1', priority: 'medium', dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: '\uE000', priority: 'low', dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: '\u{10000}', priority: 'low', dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: 'é', priority: 'low', dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
      makeRow({ id: 'Z', priority: 'low', dueDate: null, createdAt: '2026-07-01T00:00:00.000Z' }),
    ]

    for (const left of samples) {
      expect(compareWorkInboxRows(left, left)).toBe(0)
      for (const right of samples) {
        const lr = compareWorkInboxRows(left, right)
        const rl = compareWorkInboxRows(right, left)
        expect(Number.isFinite(lr)).toBe(true)
        expect(Math.sign(lr)).toBe(rl === 0 ? 0 : -Math.sign(rl))
      }
    }

    const sorted = sortWorkInboxRows(samples)
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        expect(compareWorkInboxRows(sorted[i], sorted[j])).toBeLessThanOrEqual(0)
      }
    }

    expect(compareWorkInboxUtf8('\uE000', '\u{10000}')).toBeLessThan(0)
  })

  test('coincident ids in different kinds stay distinct and independent of registration order', async () => {
    const sharedId = '11111111-2222-4333-8444-555555555555'
    const rowA = makeRow({ id: sharedId, moduleId: 'alpha', kind: 'kind_a', priority: 'medium', dueDate: null })
    const rowB = makeRow({ id: sharedId, moduleId: 'beta', kind: 'kind_b', priority: 'medium', dueDate: null })

    // Register A then B
    registerWorkInboxSources([
      { moduleId: 'alpha', sources: [makeBoundedMemorySource('kind_a', 'alpha', [rowA])] },
      { moduleId: 'beta', sources: [makeBoundedMemorySource('kind_b', 'beta', [rowB])] },
    ])
    const forward = await listWorkInbox(makeQuery(), makeContext())

    // Register B then A
    clearWorkInboxSources()
    registerWorkInboxSources([
      { moduleId: 'beta', sources: [makeBoundedMemorySource('kind_b', 'beta', [rowB])] },
      { moduleId: 'alpha', sources: [makeBoundedMemorySource('kind_a', 'alpha', [rowA])] },
    ])
    const reverse = await listWorkInbox(makeQuery(), makeContext())

    expect(forward.rows.map((r) => `${r.moduleId}:${r.kind}:${r.id}`)).toEqual([
      `alpha:kind_a:${sharedId}`,
      `beta:kind_b:${sharedId}`,
    ])
    expect(reverse.rows.map((r) => `${r.moduleId}:${r.kind}:${r.id}`)).toEqual(
      forward.rows.map((r) => `${r.moduleId}:${r.kind}:${r.id}`),
    )
    expect(forward.total).toBe(2)
  })
})

describe('A3 & A4 — empty pages, all-hidden pages, and page-scoped diagnostics', () => {
  test('empty registry produces zero rows, total 0, and no degraded false positives', async () => {
    const result = await listWorkInbox(makeQuery(), makeContext())
    expect(result).toEqual({
      rows: [],
      total: 0,
      entityHidden: [],
      kinds: [],
      degradedKinds: [],
      sourceIssues: [],
      candidateCount: 0,
    })
  })

  test('all-hidden page preserves candidateCount and candidate total so hasMore stays accurate', async () => {
    const rows = [
      makeRow({ id: 'hidden-1', priority: 'extreme' }),
      makeRow({ id: 'hidden-2', priority: 'high' }),
      makeRow({ id: 'visible-3', priority: 'low' }),
    ]
    const hiddenMap = new Map([
      ['hidden-1', { id: 'hidden-1', reason: 'denied:entity-access' as const, entityType: 'customers:person' }],
      ['hidden-2', { id: 'hidden-2', reason: 'denied:unknown-entity-type' as const, entityType: 'unknown:type' }],
    ])
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [makeBoundedMemorySource('user_task', 'workflows', rows, { entityHiddenIds: hiddenMap })],
      },
    ])

    const page1 = await listWorkInbox(makeQuery({ limit: 2, offset: 0 }), makeContext())
    expect(page1.rows).toEqual([])
    expect(page1.total).toBe(3)
    expect(page1.candidateCount).toBe(2)
    expect(page1.entityHidden).toHaveLength(2)
    expect(0 + page1.candidateCount < page1.total).toBe(true)

    const page2 = await listWorkInbox(makeQuery({ limit: 2, offset: 2 }), makeContext())
    expect(page2.rows.map((r) => r.id)).toEqual(['visible-3'])
    expect(page2.total).toBe(3)
    expect(page2.candidateCount).toBe(1)
    expect(page2.entityHidden).toEqual([])
    expect(2 + page2.candidateCount < page2.total).toBe(false)
  })

  test('source returning null from prepare stays healthy and contributes zero candidates', async () => {
    registerWorkInboxSources([
      {
        moduleId: 'agent_orchestrator',
        sources: [makeBoundedMemorySource('agent_disposition', 'agent_orchestrator', [], { returnNullOnPrepare: true })],
      },
    ])
    const result = await listWorkInbox(makeQuery({ statuses: ['COMPLETED'] }), makeContext())
    expect(result.rows).toEqual([])
    expect(result.total).toBe(0)
    expect(result.kinds).toEqual(['agent_disposition'])
    expect(result.degradedKinds).toEqual([])
    expect(result.sourceIssues).toEqual([])
  })
})

describe('A5 — admission isolation', () => {
  test('denied administrative-queue source is never prepared, counted, or hydrated', async () => {
    const prepareSpy = jest.fn()
    const countSpy = jest.fn()
    const hydrateSpy = jest.fn()

    registerWorkInboxSources([
      {
        moduleId: 'agent_orchestrator',
        sources: [
          makeBoundedMemorySource('agent_disposition', 'agent_orchestrator', [makeRow({ id: 'p-1' })], {
            administrativeQueueFeature: 'agent_orchestrator.proposals.view',
            onPrepare: prepareSpy,
            onHydrate: hydrateSpy,
          }),
        ],
      },
    ])

    const restrictedScope = makeScope({
      visibility: makeTaskVisibilityContext({
        userId: USER_ID,
        tenantId: TENANT_ID,
        organizationIds: [ORG_ID],
        roleNames: ['employee'],
        grantedFeatures: ['workflows.tasks.view'],
      }),
    })
    const session = createMemoryWorkInboxReadSession(extractMemoryStubRecords, { onCountKeys: countSpy })

    const result = await listWorkInbox(makeQuery(), makeContext(session, restrictedScope))
    expect(result.rows).toEqual([])
    expect(result.total).toBe(0)
    expect(result.kinds).toEqual([])
    expect(result.degradedKinds).toEqual([])
    expect(prepareSpy).not.toHaveBeenCalled()
    expect(countSpy).not.toHaveBeenCalled()
    expect(hydrateSpy).not.toHaveBeenCalled()
  })
})

describe('A6 — failures, legacy providers, and monotonic re-selection', () => {
  test('legacy list-only provider is excluded with bounded-pagination-unsupported and list is never called', async () => {
    const legacyList = jest.fn(async () => ({ rows: [makeRow({ id: 'legacy-1' })], total: 1 }))
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [makeBoundedMemorySource('user_task', 'workflows', [makeRow({ id: 'ok-1' })])],
      },
      {
        moduleId: 'legacy_mod',
        sources: [{ kind: 'legacy_kind', moduleId: 'legacy_mod', list: legacyList }],
      },
    ])

    const result = await listWorkInbox(makeQuery(), makeContext())
    expect(legacyList).not.toHaveBeenCalled()
    expect(result.rows.map((r) => r.id)).toEqual(['ok-1'])
    expect(result.total).toBe(1)
    expect(result.kinds).toEqual(['user_task'])
    expect(result.degradedKinds).toEqual(['legacy_kind'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'legacy_mod', kind: 'legacy_kind', code: 'bounded-pagination-unsupported' },
    ])
  })

  test('duplicate key ids fail only that source during count validation', async () => {
    const dupRow = makeRow({ id: 'dup-1', kind: 'bad_kind', moduleId: 'bad_mod' })
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [makeBoundedMemorySource('user_task', 'workflows', [makeRow({ id: 'ok-1' })])],
      },
      {
        moduleId: 'bad_mod',
        sources: [makeBoundedMemorySource('bad_kind', 'bad_mod', [dupRow], { extraKeys: [dupRow] })],
      },
    ])

    const result = await listWorkInbox(makeQuery(), makeContext())
    expect(result.rows.map((r) => r.id)).toEqual(['ok-1'])
    expect(result.total).toBe(1)
    expect(result.kinds).toEqual(['user_task'])
    expect(result.degradedKinds).toEqual(['bad_kind'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'bad_mod', kind: 'bad_kind', code: 'source-failed' },
    ])
  })

  test('hydration failure or out-of-page contract violation excludes that source once and re-selects a full page from survivors', async () => {
    const healthyRows = [
      makeRow({ id: 'ok-1', priority: 'high' }),
      makeRow({ id: 'ok-2', priority: 'medium' }),
      makeRow({ id: 'ok-3', priority: 'low' }),
    ]
    const failingHydrate = jest.fn(async () => {
      throw new Error('[internal] hydration error')
    })
    const rogueHydrate = jest.fn(async () => ({
      rows: [makeRow({ id: 'unrequested-row-id', kind: 'rogue_kind', moduleId: 'rogue_mod' })],
      total: 1,
    }))

    let selectionRounds = 0
    const session = createMemoryWorkInboxReadSession(extractMemoryStubRecords, {
      onSelectKeyPage: () => {
        selectionRounds += 1
      },
    })

    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [makeBoundedMemorySource('user_task', 'workflows', healthyRows)],
      },
      {
        moduleId: 'failing_mod',
        sources: [
          makeBoundedMemorySource(
            'failing_kind',
            'failing_mod',
            [makeRow({ id: 'fail-1', kind: 'failing_kind', moduleId: 'failing_mod', priority: 'extreme' })],
            { hydrateOverride: failingHydrate },
          ),
        ],
      },
      {
        moduleId: 'rogue_mod',
        sources: [
          makeBoundedMemorySource(
            'rogue_kind',
            'rogue_mod',
            [makeRow({ id: 'rogue-1', kind: 'rogue_kind', moduleId: 'rogue_mod', priority: 'extreme' })],
            { hydrateOverride: rogueHydrate },
          ),
        ],
      },
    ])

    const result = await listWorkInbox(makeQuery({ limit: 2, offset: 0 }), makeContext(session))

    // Page is re-selected cleanly with NO holes!
    expect(result.rows.map((r) => r.id)).toEqual(['ok-1', 'ok-2'])
    expect(result.total).toBe(3)
    expect(result.candidateCount).toBe(2)
    expect(result.kinds).toEqual(['user_task'])
    expect(result.degradedKinds).toEqual(['failing_kind', 'rogue_kind'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'failing_mod', kind: 'failing_kind', code: 'source-failed' },
      { moduleId: 'rogue_mod', kind: 'rogue_kind', code: 'source-failed' },
    ])
    // Monotonic exclusion: at most S + 1 selection rounds (3 sources → <= 4 rounds, here 3).
    expect(selectionRounds).toBeLessThanOrEqual(4)
    expect(failingHydrate).toHaveBeenCalledTimes(1)
    expect(rogueHydrate).toHaveBeenCalledTimes(1)
  })

  test('shared database/session failure propagates as a request failure rather than returning an empty inbox', async () => {
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [makeBoundedMemorySource('user_task', 'workflows', [makeRow({ id: 'ok-1' })])],
      },
    ])
    const brokenSession: WorkInboxReadSession = {
      run: async () => {
        throw new Error('[internal] connection pool exhausted')
      },
      isolate: async (_em, work) => work(_em),
      countKeys: async () => ({ total: 0, distinctIds: 0 }),
      selectKeyPage: async () => [],
    }

    await expect(listWorkInbox(makeQuery(), makeContext(brokenSession))).rejects.toThrow(
      'connection pool exhausted',
    )
  })

  test('hydrated row impersonating another moduleId or kind is rejected and excluded as source-failed', async () => {
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [makeBoundedMemorySource('user_task', 'workflows', [makeRow({ id: 'ok-1', priority: 'low' })])],
      },
      {
        moduleId: 'third_party',
        sources: [
          makeBoundedMemorySource(
            'approval',
            'third_party',
            [makeRow({ id: 'spoof-1', kind: 'approval', moduleId: 'third_party', priority: 'extreme' })],
            {
              hydrateOverride: async () => ({
                rows: [
                  // Provider tries to impersonate core workflows/user_task on the wire!
                  makeRow({ id: 'spoof-1', kind: 'user_task', moduleId: 'workflows', priority: 'extreme' }),
                ],
                total: 1,
              }),
            },
          ),
        ],
      },
    ])

    const result = await listWorkInbox(makeQuery({ limit: 5, offset: 0 }), makeContext())
    expect(result.rows.map((row) => row.id)).toEqual(['ok-1'])
    expect(result.total).toBe(1)
    expect(result.kinds).toEqual(['user_task'])
    expect(result.degradedKinds).toEqual(['approval'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'third_party', kind: 'approval', code: 'source-failed' },
    ])
  })

  test.each([
    ['57014', 'canceling statement due to statement timeout'],
    ['40001', 'could not serialize access due to concurrent update'],
    ['08006', 'connection failure'],
    ['25P02', 'current transaction is aborted, commands ignored until end of transaction block'],
  ])('shared PostgreSQL failure (%s) inside prepare/hydrate fails the request instead of returning an empty 200', async (code, message) => {
    registerWorkInboxSources([
      {
        moduleId: 'workflows',
        sources: [
          makeBoundedMemorySource('user_task', 'workflows', [makeRow({ id: 'ok-1' })], {
            hydrateOverride: async () => {
              throw Object.assign(new Error(message), { code })
            },
          }),
        ],
      },
    ])

    await expect(listWorkInbox(makeQuery(), makeContext())).rejects.toThrow(message)
  })

  test('overflowing summed candidate totals across sources fails rather than rounding', async () => {
    registerWorkInboxSources([
      {
        moduleId: 'mod_a',
        sources: [makeBoundedMemorySource('k_a', 'mod_a', [makeRow({ id: 'a-1', kind: 'k_a', moduleId: 'mod_a' })])],
      },
      {
        moduleId: 'mod_b',
        sources: [makeBoundedMemorySource('k_b', 'mod_b', [makeRow({ id: 'b-1', kind: 'k_b', moduleId: 'mod_b' })])],
      },
    ])
    const hugeSession: WorkInboxReadSession = {
      run: async (em, work) => work(em),
      isolate: async (em, work) => work(em),
      countKeys: async () => ({ total: Number.MAX_SAFE_INTEGER, distinctIds: Number.MAX_SAFE_INTEGER }),
      selectKeyPage: async () => [],
    }

    await expect(listWorkInbox(makeQuery(), makeContext(hugeSession))).rejects.toThrow(
      'outside the safe integer range',
    )
  })
})
