import type { EntityManager } from '@mikro-orm/postgresql'
import {
  computeAgentMetrics,
  readFreshRollupsByAgent,
  writeRollupsForOrg,
  ROLLUP_WINDOW_KEYS,
  ROLLUP_WINDOW_MS,
  percentileOf,
} from '../lib/metrics/metricRollupService'
import { AgentRun, AgentCorrection, AgentProposal, AgentMetricRollup } from '../data/entities'
import type { AgentMetricRollupMetrics } from '../data/validators'

/**
 * In-memory SQL-capable EntityManager fake covering the exact SQL queries
 * executed by `metricRollupService`:
 * - `SELECT DISTINCT agent_id FROM agent_runs ...`
 * - SQL run aggregates (`COUNT`, `AVG`, `percentile_cont`)
 * - SQL per-currency cost grouping (`GROUP BY currency`)
 * - SQL JOIN overrides (`agent_corrections INNER JOIN agent_runs`)
 * - SQL JOIN proposals (`agent_proposals INNER JOIN agent_runs`)
 * - `INSERT INTO agent_metric_rollups ... ON CONFLICT (organization_id, agent_id, window_key, window_start) DO UPDATE`
 *
 * `em.find(AgentRun, ...)` throws so any regression back to loading historical
 * run rows into Node RAM fails immediately.
 */
function createFakeEm() {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const executedSql: Array<{ sql: string; params: unknown[] }> = []
  let idSeq = 0

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }

  function filterRuns(
    tenantId: unknown,
    organizationId: unknown,
    agentId: unknown,
    source: unknown,
    since: unknown,
    until?: unknown,
  ) {
    const sinceMs = since instanceof Date ? since.getTime() : Number(since)
    const untilMs = until instanceof Date ? until.getTime() : until != null ? Number(until) : null
    return storeFor(AgentRun).filter((row) => {
      if (row.tenantId !== tenantId || row.organizationId !== organizationId) return false
      if (agentId !== undefined && row.agentId !== agentId) return false
      if (row.source !== source || (row.deletedAt ?? null) !== null) return false
      const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : Number(row.createdAt)
      if (createdMs < sinceMs) return false
      if (untilMs !== null && createdMs >= untilMs) return false
      return true
    })
  }

  function matchValue(rowValue: unknown, condition: unknown): boolean {
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const cond = condition as Record<string, unknown>
      if ('$in' in cond) return (cond.$in as unknown[]).includes(rowValue)
      if ('$gte' in cond) {
        const time = rowValue instanceof Date ? rowValue.getTime() : Number(rowValue)
        return time >= (cond.$gte as Date).getTime()
      }
    }
    return rowValue === condition
  }

  const em = {
    async find(entity: unknown, where: Record<string, unknown>, opts?: { orderBy?: Record<string, 'asc' | 'desc'> }) {
      if (entity === AgentRun) {
        throw new Error('metricRollupService must never call em.find(AgentRun, ...) — use SQL aggregation')
      }
      const matched = storeFor(entity).filter((row) =>
        Object.entries(where).every(([key, value]) => matchValue(row[key], value)),
      )
      if (opts?.orderBy?.computedAt) {
        const dir = opts.orderBy.computedAt
        return [...matched].sort((a, b) => {
          const left = (a.computedAt as Date).getTime()
          const right = (b.computedAt as Date).getTime()
          return dir === 'asc' ? left - right : right - left
        })
      }
      return matched
    },
    getConnection() {
      return {
        async execute(sql: string, params: unknown[] = []) {
          executedSql.push({ sql, params })
          const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()

          if (normalized.startsWith('select distinct agent_id from agent_runs')) {
            const [tenantId, organizationId, source] = params
            const ids = Array.from(
              new Set(
                storeFor(AgentRun)
                  .filter(
                    (row) =>
                      row.tenantId === tenantId &&
                      row.organizationId === organizationId &&
                      row.source === source &&
                      (row.deletedAt ?? null) === null,
                  )
                  .map((row) => String(row.agentId)),
              ),
            ).sort((a, b) => a.localeCompare(b))
            return ids.map((agent_id) => ({ agent_id }))
          }

          if (normalized.includes('as total_runs') && normalized.includes('from agent_runs')) {
            const [tenantId, organizationId, agentId, source, since, until] = params
            const runs = filterRuns(tenantId, organizationId, agentId, source, since, until)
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
                avg_latency_ms: latencies.length
                  ? latencies.reduce((sum, n) => sum + n, 0) / latencies.length
                  : null,
                p95_latency_ms: percentileOf(latencies, 0.95),
              },
            ]
          }

          if (normalized.includes('as cost_minor_total') && normalized.includes('group by')) {
            const [tenantId, organizationId, agentId, source, since, until] = params
            const runs = filterRuns(tenantId, organizationId, agentId, source, since, until).filter(
              (r) => typeof r.costMinor === 'number',
            )
            const buckets = new Map<string | null, number>()
            for (const run of runs) {
              const raw = typeof run.currency === 'string' && run.currency.trim().length > 0
                ? run.currency.trim().toUpperCase()
                : null
              buckets.set(raw, (buckets.get(raw) ?? 0) + Number(run.costMinor))
            }
            return Array.from(buckets.entries()).map(([currency, cost_minor_total]) => ({
              currency,
              cost_minor_total: String(cost_minor_total),
            }))
          }

          if (normalized.includes('from agent_corrections c')) {
            const [tenantId, organizationId, agentId, source, since, until] = params
            const runIds = new Set(filterRuns(tenantId, organizationId, agentId, source, since, until).map((r) => r.id))
            const overrides = storeFor(AgentCorrection).filter(
              (c) => c.tenantId === tenantId && c.organizationId === organizationId && runIds.has(c.agentRunId),
            ).length
            return [{ overrides }]
          }

          if (normalized.includes('from agent_proposals p')) {
            const hasUpper = normalized.includes('p.created_at < ?')
            const tenantId = params[0]
            const organizationId = params[1]
            const agentId = params[2]
            const since = params[3]
            const until = hasUpper ? params[4] : undefined
            const runSource = hasUpper ? params[6] : params[5]
            const runIds = new Set(
              filterRuns(tenantId, organizationId, agentId, runSource, since, until).map((r) => r.id),
            )
            const sinceMs = (since as Date).getTime()
            const untilMs = until instanceof Date ? until.getTime() : null
            const proposals = storeFor(AgentProposal).filter((p) => {
              if (p.tenantId !== tenantId || p.organizationId !== organizationId) return false
              if (p.agentId !== agentId || (p.deletedAt ?? null) !== null) return false
              if (!runIds.has(p.runId)) return false
              const createdMs = (p.createdAt as Date).getTime()
              if (createdMs < sinceMs) return false
              if (untilMs !== null && createdMs >= untilMs) return false
              return true
            })
            const unchanged = proposals.filter((p) => p.disposition === 'approved' || p.disposition === 'auto_approved').length
            const changed = proposals.filter((p) => p.disposition === 'edited' || p.disposition === 'rejected').length
            return [{ unchanged, changed }]
          }

          if (normalized.startsWith('insert into agent_metric_rollups')) {
            const [tenantId, organizationId, agentId, windowKey, windowStart, windowEnd, computedAt, metricsJson, createdAt, updatedAt] = params
            const metrics = JSON.parse(String(metricsJson))
            const rollups = storeFor(AgentMetricRollup)
            const existing = rollups.find(
              (row) =>
                row.organizationId === organizationId &&
                row.agentId === agentId &&
                row.windowKey === windowKey &&
                (row.windowStart as Date).getTime() === (windowStart as Date).getTime(),
            )
            if (existing) {
              existing.windowEnd = windowEnd
              existing.computedAt = computedAt
              existing.metrics = metrics
              existing.updatedAt = updatedAt
            } else {
              rollups.push({
                id: `rollup-${++idSeq}`,
                tenantId,
                organizationId,
                agentId,
                windowKey,
                windowStart,
                windowEnd,
                computedAt,
                metrics,
                createdAt,
                updatedAt,
              })
            }
            return []
          }

          throw new Error(`Unexpected SQL in fake EM: ${sql}`)
        },
      }
    },
  }
  return { em: em as unknown as EntityManager, stores, storeFor, executedSql }
}

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const AGENT = 'deals.health_check'

function seed(storeFor: (entity: unknown) => Array<Record<string, unknown>>) {
  const now = Date.now()
  const recent = new Date(now - 60 * 60 * 1000)
  // 4 runs in the last hour: 3 evaluated (2 pass, 1 fail), latencies + USD cost.
  const runs = [
    { id: 'run-1', status: 'ok', evalPassed: true, latencyMs: 100, costMinor: 10, currency: 'USD' },
    { id: 'run-2', status: 'ok', evalPassed: true, latencyMs: 200, costMinor: 20, currency: 'USD' },
    { id: 'run-3', status: 'error', evalPassed: false, latencyMs: 300, costMinor: 30, currency: 'USD' },
    { id: 'run-4', status: 'ok', evalPassed: null, latencyMs: null, costMinor: null, currency: null },
  ]
  for (const run of runs) {
    storeFor(AgentRun).push({
      __entity: AgentRun,
      ...SCOPE,
      agentId: AGENT,
      source: 'runtime',
      createdAt: recent,
      deletedAt: null,
      ...run,
    })
  }
  // 1 correction against run-3 → overrides = 1.
  storeFor(AgentCorrection).push({
    __entity: AgentCorrection,
    ...SCOPE,
    agentRunId: 'run-3',
    createdAt: recent,
  })
  // 3 proposals: 2 approved (unchanged), 1 edited (changed).
  const proposalRunIds = ['run-1', 'run-2', 'run-3']
  ;['approved', 'auto_approved', 'edited'].forEach((disposition, index) => {
    storeFor(AgentProposal).push({
      __entity: AgentProposal,
      ...SCOPE,
      agentId: AGENT,
      runId: proposalRunIds[index],
      createdAt: recent,
      deletedAt: null,
      disposition,
    })
  })
}

describe('writeRollupsForOrg & computeAgentMetrics (SQL-aggregated)', () => {
  it('writes a rollup per canonical window with SQL aggregates, windowKey, updatedAt, and single-currency total', async () => {
    const { em, storeFor, executedSql } = createFakeEm()
    seed(storeFor)

    const result = await writeRollupsForOrg(em, SCOPE)

    expect(result.written).toBe(ROLLUP_WINDOW_KEYS.length)
    const rollups = storeFor(AgentMetricRollup)
    expect(rollups).toHaveLength(ROLLUP_WINDOW_KEYS.length)
    expect(rollups.map((r) => r.windowKey)).toEqual([...ROLLUP_WINDOW_KEYS])

    const row = rollups.find((r) => r.agentId === AGENT && r.windowKey === '24h')!
    expect(row.tenantId).toBe(SCOPE.tenantId)
    expect(row.organizationId).toBe(SCOPE.organizationId)
    expect(row.updatedAt).toBeInstanceOf(Date)
    const metrics = row.metrics as AgentMetricRollupMetrics
    expect(metrics.totalRuns).toBe(4)
    expect(metrics.evaluatedRuns).toBe(3)
    expect(metrics.evalPassRate).toBeCloseTo(2 / 3)
    expect(metrics.overrides).toBe(1)
    expect(metrics.overrideRate).toBeCloseTo(1 / 4)
    expect(metrics.avgLatencyMs).toBeCloseTo((100 + 200 + 300) / 3)
    expect(metrics.costMinorTotal).toBe(60)
    expect(metrics.costMinorByCurrency).toEqual({ USD: 60 })
    expect(metrics.currency).toBe('USD')
    expect(metrics.disposedProposals).toBe(3)
    expect(metrics.approveUnchangedRate).toBeCloseTo(2 / 3)
    expect(metrics.errorRuns).toBe(1)
    expect(metrics.errorRate).toBeCloseTo(1 / 4)
    expect(metrics.evalPassedRuns).toBe(2)
    expect(metrics.p95LatencyMs).toBe(300)

    // Confirmed SQL SELECT DISTINCT agent_id and ON CONFLICT upsert were executed.
    expect(executedSql.some((q) => /select distinct agent_id/i.test(q.sql))).toBe(true)
    expect(
      executedSql.some((q) => /on conflict \(organization_id, agent_id, window_key, window_start\)/i.test(q.sql)),
    ).toBe(true)
  })

  it('aggregates mixed-currency runs per currency without summing across currencies', async () => {
    const { em, storeFor } = createFakeEm()
    const recent = new Date(Date.now() - 30 * 60 * 1000)
    storeFor(AgentRun).push(
      { __entity: AgentRun, ...SCOPE, agentId: AGENT, source: 'runtime', createdAt: recent, deletedAt: null, id: 'r-usd', status: 'ok', costMinor: 120, currency: 'USD' },
      { __entity: AgentRun, ...SCOPE, agentId: AGENT, source: 'runtime', createdAt: recent, deletedAt: null, id: 'r-eur', status: 'ok', costMinor: 85, currency: 'EUR' },
      { __entity: AgentRun, ...SCOPE, agentId: AGENT, source: 'runtime', createdAt: recent, deletedAt: null, id: 'r-usd-2', status: 'ok', costMinor: 30, currency: 'usd' },
    )

    const metrics = await computeAgentMetrics(em, SCOPE, {
      agentId: AGENT,
      since: new Date(Date.now() - ROLLUP_WINDOW_MS['24h']),
    })

    expect(metrics.costMinorByCurrency).toEqual({ EUR: 85, USD: 150 })
    expect(metrics.costMinorTotal).toBeNull()
    expect(metrics.currency).toBeNull()
  })

  it('excludes proposals raised by non-runtime runs from approveUnchangedRate', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor)

    const recent = new Date(Date.now() - 60 * 60 * 1000)
    storeFor(AgentRun).push({
      __entity: AgentRun,
      ...SCOPE,
      agentId: AGENT,
      source: 'eval',
      createdAt: recent,
      deletedAt: null,
      id: 'run-eval-1',
      status: 'ok',
      evalPassed: true,
      latencyMs: 1,
      costMinor: 1,
      currency: 'USD',
    })
    for (const disposition of ['edited', 'edited', 'rejected', 'rejected']) {
      storeFor(AgentProposal).push({
        __entity: AgentProposal,
        ...SCOPE,
        agentId: AGENT,
        runId: 'run-eval-1',
        createdAt: recent,
        deletedAt: null,
        disposition,
      })
    }

    await writeRollupsForOrg(em, SCOPE)

    const row = storeFor(AgentMetricRollup).find((r) => r.agentId === AGENT)!
    const metrics = row.metrics as AgentMetricRollupMetrics
    expect(metrics.approveUnchangedRate).toBeCloseTo(2 / 3)
    expect(metrics.totalRuns).toBe(4)
  })

  it('is idempotent: re-running the same interval upserts on (org, agent, windowKey, windowStart)', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor)

    await writeRollupsForOrg(em, SCOPE)
    const afterFirst = storeFor(AgentMetricRollup).length
    await writeRollupsForOrg(em, SCOPE)
    const afterSecond = storeFor(AgentMetricRollup).length

    expect(afterFirst).toBe(ROLLUP_WINDOW_KEYS.length)
    expect(afterSecond).toBe(afterFirst)

    const keys = storeFor(AgentMetricRollup).map(
      (r) => `${r.organizationId}|${r.agentId}|${r.windowKey}|${(r.windowStart as Date).getTime()}`,
    )
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('readFreshRollupsByAgent filters directly by windowKey and computedAt', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor)
    await writeRollupsForOrg(em, SCOPE)

    const fresh7d = await readFreshRollupsByAgent(em, SCOPE, '7d', [AGENT])
    expect(fresh7d.size).toBe(1)
    expect(fresh7d.get(AGENT)?.windowKey).toBe('7d')
  })
})
