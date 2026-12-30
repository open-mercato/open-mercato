/** @jest-environment node */
import { runListQuerySchema } from '../data/validators'
import { loadChildRunCountMap, loadRunHierarchy, toRunHierarchySummary } from '../lib/trace/runHierarchy'
import { mapRun, mapRunDetail } from '../components/types'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({ GET: jest.fn() })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../lib/trace/otel/traceLink', () => ({
  resolveRunOtelLink: jest.fn(async () => null),
}))

jest.mock('../lib/identity/userDisplayNames', () => ({
  displayNameOf: () => null,
  loadUserDisplayNames: jest.fn(async () => ({})),
  resolveUserDisplayNameAccess: jest.fn(async () => ({ includeUsers: false, includeApiKeys: false })),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '22222222-2222-4222-8222-222222222299'
const PARENT_ID = '33333333-3333-4333-8333-333333333331'
const RUN_ID = '33333333-3333-4333-8333-333333333332'
const CHILD_1_ID = '33333333-3333-4333-8333-333333333333'
const CHILD_2_ID = '33333333-3333-4333-8333-333333333334'
const WORKFLOW_ID = '44444444-4444-4444-8444-444444444441'
const SIBLING_ID = '44444444-4444-4444-8444-444444444442'

type RunListConfig = {
  list: {
    fields: string[]
    buildFilters: (query: Record<string, unknown>, ctx?: unknown) => Promise<Record<string, unknown>>
  }
  hooks: {
    afterList: (
      payload: { items?: Array<Record<string, unknown>> },
      ctx: {
        auth?: { tenantId?: string | null }
        organizationIds?: string[] | null
        container: { resolve: (token: string) => unknown }
      },
    ) => Promise<void>
  }
}

let cachedRunListConfig: RunListConfig | null = null

async function loadRunListConfig(): Promise<RunListConfig> {
  if (cachedRunListConfig) return cachedRunListConfig
  const { makeCrudRoute } = await import('@open-mercato/shared/lib/crud/factory')
  await import('../api/runs/route')
  cachedRunListConfig = (makeCrudRoute as jest.Mock).mock.calls[0][0] as RunListConfig
  return cachedRunListConfig
}

function makeKyselyMock(tableResponses: Record<string, unknown[]>) {
  const calls: Array<{ table: string; wheres: Array<[unknown, unknown, unknown]>; groupBy: unknown[] }> = []

  const getKysely = jest.fn(() => ({
    selectFrom(table: string) {
      const record = { table, wheres: [] as Array<[unknown, unknown, unknown]>, groupBy: [] as unknown[] }
      calls.push(record)
      const builder = {
        select(arg: unknown) {
          if (typeof arg === 'function') {
            arg({
              fn: {
                countAll: () => ({ as: (alias: string) => alias }),
              },
            })
          }
          return builder
        },
        where(col: unknown, op: unknown, val: unknown) {
          record.wheres.push([col, op, val])
          return builder
        },
        groupBy(col: unknown) {
          record.groupBy.push(col)
          return builder
        },
        async execute() {
          return tableResponses[table] ?? []
        },
      }
      return builder
    },
  }))

  return { getKysely, calls }
}

describe('GET /api/agent_orchestrator/runs — parent-child filters and batched childRunCount', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('projects parent_run_id in list fields', async () => {
    const config = await loadRunListConfig()
    expect(config.list.fields).toContain('parent_run_id')
  })

  it('supports parentRunId and topLevelOnly filters while preserving default behavior', async () => {
    const config = await loadRunListConfig()

    await expect(config.list.buildFilters(runListQuerySchema.parse({}))).resolves.toEqual({})

    await expect(
      config.list.buildFilters(runListQuerySchema.parse({ parentRunId: PARENT_ID })),
    ).resolves.toEqual({
      parent_run_id: { $eq: PARENT_ID },
    })

    await expect(
      config.list.buildFilters(runListQuerySchema.parse({ topLevelOnly: 'true' })),
    ).resolves.toEqual({
      parent_run_id: { $eq: null },
    })

    await expect(
      config.list.buildFilters(runListQuerySchema.parse({ topLevelOnly: 'false' })),
    ).resolves.toEqual({})

    await expect(
      config.list.buildFilters(
        runListQuerySchema.parse({
          parentRunId: PARENT_ID,
          topLevelOnly: 'true',
          filter: 'not-applicable',
          includeReviewed: 'true',
        }),
      ),
    ).resolves.toEqual({
      $and: [
        { parent_run_id: { $eq: PARENT_ID } },
        { parent_run_id: { $eq: null } },
        { integrity_outcome: { $eq: 'not_applicable' } },
      ],
    })
  })

  it('rejects invalid parentRunId query params', () => {
    expect(runListQuerySchema.safeParse({ parentRunId: 'not-a-uuid' }).success).toBe(false)
    expect(runListQuerySchema.safeParse({ topLevelOnly: 'not-a-bool' }).success).toBe(false)
  })

  it('enriches list items with parentRunId and batched childRunCount in a single tenant+org-scoped aggregate query', async () => {
    const config = await loadRunListConfig()
    const { getKysely, calls } = makeKyselyMock({
      agent_run_reviews: [],
      agent_runs: [
        { parent_run_id: PARENT_ID, child_count: '2' },
      ],
    })

    const payload = {
      items: [
        { id: PARENT_ID, agent_id: 'lead.agent', parent_run_id: null },
        { id: CHILD_1_ID, agent_id: 'worker.agent', parent_run_id: PARENT_ID },
      ],
    }

    await config.hooks.afterList(payload, {
      auth: { tenantId: TENANT_A },
      organizationIds: [ORG_A],
      container: { resolve: () => ({ fork: () => ({ getKysely }) }) },
    })

    expect(payload.items[0]).toMatchObject({ parentRunId: null, childRunCount: 2 })
    expect(payload.items[1]).toMatchObject({ parentRunId: PARENT_ID, childRunCount: 0 })

    const countCall = calls.find((entry) => entry.table === 'agent_runs')
    expect(countCall).toBeDefined()
    expect(countCall!.wheres).toEqual(
      expect.arrayContaining([
        ['tenant_id', '=', TENANT_A],
        ['deleted_at', 'is', null],
        ['parent_run_id', 'in', [PARENT_ID, CHILD_1_ID]],
        ['organization_id', 'in', [ORG_A]],
      ]),
    )
    expect(countCall!.groupBy).toEqual(['parent_run_id'])
    // Zero N+1: exactly one query on agent_runs for the entire page.
    expect(calls.filter((entry) => entry.table === 'agent_runs')).toHaveLength(1)
  })

  it('fails closed in loadChildRunCountMap when organizationIds is empty or tenantId is missing', async () => {
    const { getKysely } = makeKyselyMock({ agent_runs: [{ parent_run_id: PARENT_ID, child_count: '5' }] })
    const em = { getKysely } as never

    expect(await loadChildRunCountMap(em, { tenantId: TENANT_A, organizationIds: [] }, [PARENT_ID])).toEqual(new Map())
    expect(await loadChildRunCountMap(em, { tenantId: null, organizationIds: [ORG_A] }, [PARENT_ID])).toEqual(new Map())
    expect(getKysely).not.toHaveBeenCalled()
  })

  it('supports superadmin all-org scope (organizationIds: null) while still enforcing tenant_id and deleted_at is null', async () => {
    const { getKysely, calls } = makeKyselyMock({
      agent_runs: [{ parent_run_id: PARENT_ID, child_count: 4 }],
    })
    const counts = await loadChildRunCountMap({ getKysely } as never, { tenantId: TENANT_A, organizationIds: null }, [PARENT_ID])
    expect(counts.get(PARENT_ID)).toBe(4)
    expect(calls[0].wheres).toEqual([
      ['tenant_id', '=', TENANT_A],
      ['deleted_at', 'is', null],
      ['parent_run_id', 'in', [PARENT_ID]],
    ])
  })
})

describe('GET /api/agent_orchestrator/runs/:id — parentRun, childRuns, workflowRuns, and tenant/org isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns parentRun, childRuns (ordered asc), and workflowRuns (ordered asc) strictly scoped by tenantId and organizationId', async () => {
    const { GET } = await import('../api/runs/[id]/route')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')

    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A })
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'AgentRun') {
        return {
          id: RUN_ID,
          agentId: 'triage.coordinator',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          parentRunId: PARENT_ID,
          workflowInstanceId: WORKFLOW_ID,
          stepId: 'step_triage',
          status: 'ok',
          createdAt: new Date('2026-12-20T10:01:00.000Z'),
          completedAt: new Date('2026-12-20T10:01:05.000Z'),
          latencyMs: 5000,
          rawOutputKey: null,
          goldenCaseId: null,
        }
      }
      return null
    })

    const parentRow = {
      id: PARENT_ID,
      agentId: 'intake.router',
      status: 'ok',
      createdAt: new Date('2026-12-20T10:00:00.000Z'),
      completedAt: new Date('2026-12-20T10:00:30.000Z'),
      latencyMs: 30000,
      parentRunId: null,
      workflowInstanceId: WORKFLOW_ID,
      stepId: 'step_intake',
      costMinor: 12,
      cost: { amount: '0.1234', currencyCode: 'USD', currencyDecimalPlaces: 4 },
      currency: 'USD',
      // Must never leak onto hierarchy summaries even if present in mock
      input: { secret: 'should-not-leak' },
    }
    const childRow1 = {
      id: CHILD_1_ID,
      agentId: 'research.policy',
      status: 'ok',
      createdAt: new Date('2026-12-20T10:01:01.000Z'),
      completedAt: new Date('2026-12-20T10:01:02.500Z'),
      latencyMs: 1500,
      parentRunId: RUN_ID,
      workflowInstanceId: WORKFLOW_ID,
      evalPassed: true,
      costMinor: 3,
      currency: 'USD',
    }
    const childRow2 = {
      id: CHILD_2_ID,
      agentId: 'research.history',
      status: 'error',
      createdAt: new Date('2026-12-20T10:01:03.000Z'),
      completedAt: new Date('2026-12-20T10:01:04.000Z'),
      latencyMs: 1000,
      parentRunId: RUN_ID,
      workflowInstanceId: WORKFLOW_ID,
      evalPassed: false,
      costMinor: 2,
      currency: 'USD',
    }
    const siblingRow = {
      id: SIBLING_ID,
      agentId: 'decision.adjudicator',
      status: 'ok',
      createdAt: new Date('2026-12-20T10:02:00.000Z'),
      completedAt: new Date('2026-12-20T10:02:04.000Z'),
      latencyMs: 4000,
      parentRunId: null,
      workflowInstanceId: WORKFLOW_ID,
      stepId: 'step_decide',
      costMinor: 8,
      currency: 'USD',
    }

    const find = jest.fn(async (entity: { name?: string }, where: Record<string, unknown>) => {
      if (entity?.name !== 'AgentRun') return []
      // Enforce org isolation in mock to prove cross-org rows never match
      if (where.tenantId !== TENANT_A || where.organizationId !== ORG_A || where.deletedAt !== null) {
        return []
      }
      if (where.id === PARENT_ID) return [parentRow]
      if (where.parentRunId === RUN_ID) return [childRow1, childRow2]
      if (where.workflowInstanceId === WORKFLOW_ID) return [parentRow, childRow1, siblingRow]
      return []
    })

    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') {
          return {
            find: jest.fn(async () => [{ id: ORG_A, parentId: null, isActive: true }]),
            fork: () => ({ find }),
          }
        }
        return null
      },
    })

    const res = await GET(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
      params: Promise.resolve({ id: RUN_ID }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.parentRun).toEqual({
      id: PARENT_ID,
      agentId: 'intake.router',
      status: 'ok',
      startedAt: '2026-12-20T10:00:00.000Z',
      completedAt: '2026-12-20T10:00:30.000Z',
      durationMs: 30000,
      parentRunId: null,
      workflowInstanceId: WORKFLOW_ID,
      stepId: 'step_intake',
      externalRunId: null,
      source: null,
      evalPassed: null,
      costMinor: 12,
      costAmount: '0.1234',
      costCurrencyCode: 'USD',
      currency: 'USD',
    })
    expect(body.parentRun).not.toHaveProperty('input')

    expect(body.childRuns.map((row: { id: string }) => row.id)).toEqual([CHILD_1_ID, CHILD_2_ID])
    expect(body.workflowRuns.map((row: { id: string }) => row.id)).toEqual([PARENT_ID, CHILD_1_ID, SIBLING_ID])

    const agentRunCalls = find.mock.calls.filter((call) => (call[0] as { name?: string })?.name === 'AgentRun')
    expect(agentRunCalls).toHaveLength(3)
    for (const [, where, options] of agentRunCalls) {
      expect(where).toMatchObject({ tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null })
      expect((options as { fields?: string[] })?.fields).not.toContain('input')
      expect((options as { fields?: string[] })?.fields).not.toContain('output')
      expect((options as { fields?: string[] })?.fields).not.toContain('errorMessage')
      expect((options as { fields?: string[] })?.fields).not.toContain('inputAttachments')
    }
    const childCall = agentRunCalls.find(([, where]) => (where as Record<string, unknown>).parentRunId === RUN_ID)
    expect(childCall![2]).toMatchObject({ orderBy: { createdAt: 'asc', id: 'asc' } })
    const workflowCall = agentRunCalls.find(([, where]) => (where as Record<string, unknown>).workflowInstanceId === WORKFLOW_ID)
    expect(workflowCall![2]).toMatchObject({ orderBy: { createdAt: 'asc', id: 'asc' } })

    // Verify client mapper preserves all hierarchy fields cleanly
    const detail = mapRunDetail(body)
    expect(detail?.parentRun?.id).toBe(PARENT_ID)
    expect(detail?.parentRun?.costMicros).toBe(123400)
    expect(detail?.childRuns).toHaveLength(2)
    expect(detail?.workflowRuns).toHaveLength(3)
  })

  it('skips parentRun and workflowRuns queries when parentRunId and workflowInstanceId are null, and isolates cross-org rows', async () => {
    const find = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      // Cross-org parent/child should never be queried under ORG_B
      expect(where.organizationId).toBe(ORG_A)
      expect(where.organizationId).not.toBe(ORG_B)
      return []
    })
    const result = await loadRunHierarchy({ find } as never, {
      id: RUN_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      parentRunId: null,
      workflowInstanceId: null,
    })

    expect(result).toEqual({ parentRun: null, childRuns: [], workflowRuns: [] })
    // Only childRuns lookup ran (parent + workflow were skipped).
    expect(find).toHaveBeenCalledTimes(1)
    expect(find.mock.calls[0][1]).toEqual({
      parentRunId: RUN_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      deletedAt: null,
    })
  })

  it('maps parentRunId and childRunCount in mapRun and normalizes summaries in toRunHierarchySummary', () => {
    const mapped = mapRun({
      id: PARENT_ID,
      agent_id: 'lead.agent',
      parent_run_id: null,
      childRunCount: 3,
    })
    expect(mapped?.parentRunId).toBeNull()
    expect(mapped?.childRunCount).toBe(3)

    const mappedChild = mapRun({
      id: CHILD_1_ID,
      agent_id: 'worker.agent',
      parent_run_id: PARENT_ID,
    })
    expect(mappedChild?.parentRunId).toBe(PARENT_ID)
    expect(mappedChild?.childRunCount).toBe(0)

    const summary = toRunHierarchySummary({
      id: CHILD_1_ID,
      agentId: 'worker.agent',
      status: 'ok',
      createdAt: new Date('2026-12-20T10:00:00.000Z'),
      latencyMs: 420,
    })
    expect(summary.startedAt).toBe('2026-12-20T10:00:00.000Z')
    expect(summary.durationMs).toBe(420)
  })
})
