/** @jest-environment node */
import { GET, metadata } from '../api/metrics/agents/route'
import { GET as getAgentMetrics } from '../api/agents/[id]/metrics/route'
import { AgentRun, AgentMetricRollup, type RollupWindowKey } from '../data/entities'
import { ROLLUP_BUCKET_MS, ROLLUP_WINDOW_MS, percentileOf } from '../lib/metrics/metricRollupService'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '55555555-5555-4555-8555-555555555555'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'

/**
 * In-memory EM fake covering the batch route's surface: find with $in +
 * computedAt orderBy (rollups) and the computeAgentMetrics live path (find,
 * count with $in/$gte). Selection logic (rollup-vs-live, key drift, unknown
 * ids) is the route's property; the DB path lives in integration.
 */
function createFakeEm(rows: Map<unknown, Array<Record<string, unknown>>>) {
  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!rows.has(entity)) rows.set(entity, [])
    return rows.get(entity)!
  }
  function matchValue(rowValue: unknown, condition: unknown): boolean {
    if (condition === null) return rowValue === null || rowValue === undefined
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const cond = condition as Record<string, unknown>
      if ('$in' in cond) return (cond.$in as unknown[]).includes(rowValue)
      if ('$gte' in cond) {
        const time = rowValue instanceof Date ? rowValue.getTime() : Number.NaN
        return !Number.isNaN(time) && time >= (cond.$gte as Date).getTime()
      }
      if ('$lt' in cond) {
        const time = rowValue instanceof Date ? rowValue.getTime() : Number.NaN
        return !Number.isNaN(time) && time < (cond.$lt as Date).getTime()
      }
    }
    return rowValue === condition
  }
  function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => matchValue(row[key], value))
  }
  function sortRows(
    matched: Array<Record<string, unknown>>,
    orderBy?: Record<string, 'asc' | 'desc'>,
  ): Array<Record<string, unknown>> {
    if (!orderBy) return matched
    const [field, dir] = Object.entries(orderBy)[0]
    return [...matched].sort((left, right) => {
      const a = left[field] instanceof Date ? (left[field] as Date).getTime() : String(left[field]).charCodeAt(0)
      const b = right[field] instanceof Date ? (right[field] as Date).getTime() : String(right[field]).charCodeAt(0)
      return dir === 'asc' ? a - b : b - a
    })
  }
  return {
    fork() {
      return this
    },
    async count(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).filter((row) => matches(row, where)).length
    },
    async find(entity: unknown, where: Record<string, unknown>, opts?: { orderBy?: Record<string, 'asc' | 'desc'> }) {
      return sortRows(storeFor(entity).filter((row) => matches(row, where)), opts?.orderBy)
    },
    async findOne(entity: unknown, where: Record<string, unknown>, opts?: { orderBy?: Record<string, 'asc' | 'desc'> }) {
      return sortRows(storeFor(entity).filter((row) => matches(row, where)), opts?.orderBy)[0] ?? null
    },
    getConnection() {
      return {
        async execute(sql: string, params: unknown[] = []) {
          const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()
          if (normalized.includes('as total_runs') && normalized.includes('from agent_runs')) {
            const [tenantId, organizationId, agentId, source, since, until] = params
            const runs = storeFor(AgentRun).filter((r) => {
              if (r.tenantId !== tenantId || r.organizationId !== organizationId) return false
              if (r.agentId !== agentId || r.source !== source || (r.deletedAt ?? null) !== null) return false
              const t = (r.createdAt as Date).getTime()
              if (t < (since as Date).getTime()) return false
              if (until instanceof Date && t >= until.getTime()) return false
              return true
            })
            const evaluated = runs.filter((r) => r.evalPassed !== null && r.evalPassed !== undefined)
            const evalPassed = evaluated.filter((r) => r.evalPassed === true)
            const errors = runs.filter((r) => r.status === 'error')
            const latencies = runs.map((r) => r.latencyMs).filter((n): n is number => typeof n === 'number')
            return [
              {
                total_runs: runs.length,
                evaluated_runs: evaluated.length,
                eval_passed_runs: evalPassed.length,
                error_runs: errors.length,
                avg_latency_ms: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null,
                p95_latency_ms: percentileOf(latencies, 0.95),
              },
            ]
          }
          if (normalized.includes('as cost_minor_total') && normalized.includes('group by')) {
            const [tenantId, organizationId, agentId, source, since, until] = params
            const runs = storeFor(AgentRun).filter((r) => {
              if (r.tenantId !== tenantId || r.organizationId !== organizationId) return false
              if (r.agentId !== agentId || r.source !== source || (r.deletedAt ?? null) !== null) return false
              if (typeof r.costMinor !== 'number') return false
              const t = (r.createdAt as Date).getTime()
              if (t < (since as Date).getTime()) return false
              if (until instanceof Date && t >= until.getTime()) return false
              return true
            })
            const buckets = new Map<string | null, number>()
            for (const run of runs) {
              const code = typeof run.currency === 'string' && run.currency.trim().length > 0
                ? run.currency.trim().toUpperCase()
                : null
              buckets.set(code, (buckets.get(code) ?? 0) + Number(run.costMinor))
            }
            return Array.from(buckets.entries()).map(([currency, cost_minor_total]) => ({
              currency,
              cost_minor_total: String(cost_minor_total),
            }))
          }
          if (normalized.includes('from agent_corrections c')) return [{ overrides: 0 }]
          if (normalized.includes('from agent_proposals p')) return [{ unchanged: 0, changed: 0 }]
          return []
        },
      }
    },
  }
}

async function setup(rows: Map<unknown, Array<Record<string, unknown>>>) {
  const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: USER, tenantId: TENANT_A, orgId: ORG_A })
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    resolve: (token: string) => (token === 'em' ? createFakeEm(rows) : null),
  })
}

function makeRequest(query: string) {
  return new Request(`http://localhost/api/agent_orchestrator/metrics/agents${query}`, { method: 'GET' })
}

function freshRollup(agentId: string, metrics: Record<string, unknown>, window: RollupWindowKey = '7d'): Record<string, unknown> {
  const spanMs = ROLLUP_WINDOW_MS[window]
  const windowEnd = new Date()
  return {
    tenantId: TENANT_A,
    organizationId: ORG_A,
    agentId,
    windowKey: window,
    windowStart: new Date(windowEnd.getTime() - spanMs),
    windowEnd,
    computedAt: new Date(),
    updatedAt: new Date(),
    metrics: {
      totalRuns: 0,
      evaluatedRuns: 0,
      evalPassRate: null,
      overrides: 0,
      overrideRate: null,
      avgLatencyMs: null,
      costMinorTotal: 0,
      costMinorByCurrency: {},
      currency: null,
      disposedProposals: 0,
      approveUnchangedRate: null,
      errorRuns: 0,
      errorRate: null,
      p95LatencyMs: null,
      evalPassedRuns: 0,
      ...metrics,
    },
  }
}

describe('GET /api/agent_orchestrator/metrics/agents', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('gates on agents.view (route metadata)', () => {
    expect(metadata.GET.requireFeatures).toEqual(['agent_orchestrator.agents.view'])
  })

  it('serves rollup-preferred items and computes avgCostMinor from the total', async () => {
    const rows = new Map<unknown, Array<Record<string, unknown>>>()
    rows.set(AgentMetricRollup, [
      freshRollup('agent-a', { totalRuns: 10, errorRate: 0.1, overrideRate: 0.2, evalPassRate: 0.9, avgLatencyMs: 800, costMinorTotal: 500, costMinorByCurrency: { EUR: 500 }, currency: 'EUR', disposedProposals: 5 }),
    ])
    await setup(rows)

    const res = await GET(makeRequest('?window=7d&ids=agent-a'))
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.items).toHaveLength(1)
    const item = body.items[0]
    expect(item.agentId).toBe('agent-a')
    expect(item.source).toBe('rollup')
    expect(item.runsTotal).toBe(10)
    expect(item.errorRate).toBeCloseTo(0.1)
    expect(item.overrideRate).toBeCloseTo(0.2)
    expect(item.evalPassRate).toBeCloseTo(0.9)
    expect(item.avgCostMinor).toBeCloseTo(50)
    expect(item.costMinorTotal).toBe(500)
    expect(item.disposedProposals).toBe(5)
  })

  it('returns the freshest scoped seven-day rollup from both readers', async () => {
    const now = Date.now()
    const rows = new Map<unknown, Array<Record<string, unknown>>>()
    rows.set(AgentMetricRollup, [
      { ...freshRollup('agent-a', { totalRuns: 14 }), computedAt: new Date(now - 60_000) },
      { ...freshRollup('agent-a', { totalRuns: 7 }), computedAt: new Date(now - 120_000) },
      freshRollup('agent-a', { totalRuns: 1 }, '24h'),
      freshRollup('other-agent', { totalRuns: 50 }),
      { ...freshRollup('agent-a', { totalRuns: 51 }), organizationId: ORG_B },
      { ...freshRollup('agent-a', { totalRuns: 52 }), tenantId: TENANT_B },
    ])
    await setup(rows)

    const batch = await GET(makeRequest('?window=7d&ids=agent-a'))
    const detail = await getAgentMetrics(
      new Request('http://localhost/api/agent_orchestrator/agents/agent-a/metrics?window=7d'),
      { params: Promise.resolve({ id: 'agent-a' }) },
    )
    expect(await batch.json()).toMatchObject({ items: [{ agentId: 'agent-a', runsTotal: 14, source: 'rollup' }] })
    expect(await detail.json()).toMatchObject({ agentId: 'agent-a', totalRuns: 14, source: 'rollup' })
  })

  it.each(['stale match', 'other window', 'legacy cost total', 'no rollups'])('both readers compute live with %s', async (scenario) => {
    const rows = new Map<unknown, Array<Record<string, unknown>>>()
    if (scenario === 'stale match') {
      rows.set(AgentMetricRollup, [
        { ...freshRollup('agent-a', { totalRuns: 7 }), computedAt: new Date(Date.now() - 3 * ROLLUP_BUCKET_MS) },
      ])
    } else if (scenario === 'legacy cost total') {
      rows.set(AgentMetricRollup, [
        freshRollup('agent-a', { totalRuns: 2, costMinorTotal: 500, costMinorByCurrency: undefined }),
      ])
    } else if (scenario === 'other window') {
      rows.set(AgentMetricRollup, [freshRollup('agent-a', { totalRuns: 1 }, '24h')])
    }
    const run = {
      id: 'run-a',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      agentId: 'agent-a',
      source: 'runtime',
      status: 'ok',
      latencyMs: 100,
      createdAt: new Date(),
      deletedAt: null,
    }
    rows.set(AgentRun, [
      run,
      { ...run, id: 'run-b', tenantId: TENANT_B },
      { ...run, id: 'run-c', organizationId: ORG_B },
      { ...run, id: 'run-d', agentId: 'other-agent' },
    ])
    await setup(rows)

    const batch = await GET(makeRequest('?window=7d&ids=agent-a'))
    const detail = await getAgentMetrics(
      new Request('http://localhost/api/agent_orchestrator/agents/agent-a/metrics?window=7d'),
      { params: Promise.resolve({ id: 'agent-a' }) },
    )
    expect(await batch.json()).toMatchObject({ items: [{ runsTotal: 1, avgLatencyMs: 100, source: 'live' }] })
    expect(await detail.json()).toMatchObject({ totalRuns: 1, avgLatencyMs: 100, source: 'live' })
  })

  it('falls back to live per agent: unknown ids return zero-run live items, drifted rollups recompute', async () => {
    const rows = new Map<unknown, Array<Record<string, unknown>>>()
    // Pre-upgrade rollup (no errorRate key) → the whole item live-computes.
    const drifted = freshRollup('agent-drift', { totalRuns: 99 }) as { metrics: Record<string, unknown> }
    delete drifted.metrics.errorRuns
    delete drifted.metrics.errorRate
    delete drifted.metrics.p95LatencyMs
    delete drifted.metrics.evalPassedRuns
    rows.set(AgentMetricRollup, [drifted as unknown as Record<string, unknown>])
    rows.set(AgentRun, [
      {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        agentId: 'agent-drift',
        // NOT NULL DEFAULT 'runtime' in the DB; the fake EM applies no defaults.
        source: 'runtime',
        status: 'ok',
        evalPassed: null,
        latencyMs: 100,
        costMinor: 10,
        createdAt: new Date(Date.now() - 60 * 60 * 1000),
        deletedAt: null,
        id: 'run-1',
      },
    ])
    await setup(rows)

    const res = await GET(makeRequest('?window=7d&ids=agent-drift,agent-unknown'))
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.items).toHaveLength(2)
    const driftedItem = body.items.find((row: { agentId: string }) => row.agentId === 'agent-drift')
    expect(driftedItem.source).toBe('live')
    expect(driftedItem.runsTotal).toBe(1)
    const unknownItem = body.items.find((row: { agentId: string }) => row.agentId === 'agent-unknown')
    expect(unknownItem.source).toBe('live')
    expect(unknownItem.runsTotal).toBe(0)
  })

  it('is org-scoped: another org rollup never serves this org', async () => {
    const rows = new Map<unknown, Array<Record<string, unknown>>>()
    rows.set(AgentMetricRollup, [
      { ...freshRollup('agent-a', { totalRuns: 50 }), organizationId: ORG_B },
    ])
    await setup(rows)

    const res = await GET(makeRequest('?window=7d&ids=agent-a'))
    const body = await res.json()
    expect(body.items[0].source).toBe('live')
    expect(body.items[0].runsTotal).toBe(0)
  })

  it('rejects an empty or oversized ids list', async () => {
    await setup(new Map())
    expect((await GET(makeRequest('?window=7d&ids='))).status).toBe(400)
    const many = Array.from({ length: 51 }, (_, i) => `agent-${i}`).join(',')
    expect((await GET(makeRequest(`?window=7d&ids=${many}`))).status).toBe(400)
  })

  it('returns 401 when unauthenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
    expect((await GET(makeRequest('?ids=agent-a'))).status).toBe(401)
  })
})
