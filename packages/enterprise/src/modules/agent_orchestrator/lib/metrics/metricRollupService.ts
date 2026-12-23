import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentMetricRollup, type RollupWindowKey } from '../../data/entities'
import type { AgentMetricRollupMetrics } from '../../data/validators'

export type MetricScope = { tenantId: string; organizationId: string }

export const ROLLUP_WINDOW_KEYS: readonly RollupWindowKey[] = ['24h', '7d', '30d', '90d'] as const

/** The relative windows the /agents/:id/metrics endpoint can serve. */
export const ROLLUP_WINDOW_MS: Record<RollupWindowKey, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
}

/**
 * Rollups are bucketed to this boundary so a re-run within the same bucket
 * recomputes the SAME `(windowKey, windowStart)` row instead of inserting a new
 * one — that boundary is what makes the upsert idempotent. Defaults to the
 * scheduler's 300s interval; align them if the interval changes.
 */
export const ROLLUP_BUCKET_MS = 5 * 60 * 1000

const PRODUCTION_RUN_SOURCE = 'runtime' as const
const PRODUCTION_RUN_FILTER = { source: PRODUCTION_RUN_SOURCE, deletedAt: null } as const
const ROLLUP_FRESHNESS_MS = 2 * ROLLUP_BUCKET_MS

export function productionRunWindow(scope: MetricScope, since: Date) {
  return { ...scope, ...PRODUCTION_RUN_FILTER, createdAt: { $gte: since } }
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function toNonNegativeInt(value: unknown): number {
  const parsed = toFiniteNumber(value)
  return parsed != null && parsed >= 0 ? Math.trunc(parsed) : 0
}

export async function readProductionP95LatencyMs(
  em: EntityManager,
  runWindow: ReturnType<typeof productionRunWindow>,
): Promise<number | null> {
  try {
    const rows = (await em.getConnection().execute(
      `select percentile_cont(0.95) within group (order by latency_ms) as p95
         from agent_runs
        where tenant_id = ? and organization_id = ? and created_at >= ?
          and source = ? and deleted_at is null and latency_ms is not null`,
      [runWindow.tenantId, runWindow.organizationId, runWindow.createdAt.$gte, runWindow.source],
    )) as Array<{ p95: unknown }>
    return toFiniteNumber(rows?.[0]?.p95)
  } catch {
    return null
  }
}

export async function readFreshRollupsByAgent(
  em: EntityManager,
  scope: MetricScope,
  windowKey: RollupWindowKey,
  agentIds?: string[],
): Promise<Map<string, AgentMetricRollup>> {
  const rollups = await em.find(
    AgentMetricRollup,
    {
      ...scope,
      windowKey,
      ...(agentIds ? { agentId: { $in: agentIds } } : {}),
      computedAt: { $gte: new Date(Date.now() - ROLLUP_FRESHNESS_MS) },
    },
    { orderBy: { computedAt: 'desc' } },
  )
  const freshByAgent = new Map<string, AgentMetricRollup>()
  for (const rollup of rollups) {
    if (!freshByAgent.has(rollup.agentId)) {
      freshByAgent.set(rollup.agentId, rollup)
    }
  }
  return freshByAgent
}

/** Floor a timestamp to the rollup bucket boundary. */
function floorToBucket(ms: number): number {
  return Math.floor(ms / ROLLUP_BUCKET_MS) * ROLLUP_BUCKET_MS
}

type RunAggregateRow = {
  total_runs?: unknown
  evaluated_runs?: unknown
  eval_passed_runs?: unknown
  error_runs?: unknown
  avg_latency_ms?: unknown
  p95_latency_ms?: unknown
}

type CostByCurrencyRow = {
  currency?: unknown
  cost_minor_total?: unknown
}

type OverridesRow = {
  overrides?: unknown
}

type ProposalAggregateRow = {
  unchanged?: unknown
  changed?: unknown
}

function summarizeCostRows(rows: ReadonlyArray<CostByCurrencyRow>): {
  costMinorTotal: number | null
  costMinorByCurrency: Record<string, number>
  currency: string | null
} {
  const costMinorByCurrency: Record<string, number> = {}
  let untaggedCostMinor = 0
  let hasUntagged = false

  for (const row of rows) {
    const amount = toFiniteNumber(row.cost_minor_total)
    if (amount == null || amount < 0) continue
    const code = typeof row.currency === 'string' && row.currency.trim().length > 0
      ? row.currency.trim().toUpperCase()
      : null
    if (code) {
      costMinorByCurrency[code] = (costMinorByCurrency[code] ?? 0) + amount
    } else {
      untaggedCostMinor += amount
      hasUntagged = true
    }
  }

  const currencies = Object.keys(costMinorByCurrency).sort((left, right) => left.localeCompare(right))
  if (currencies.length === 0 && !hasUntagged) {
    return { costMinorTotal: 0, costMinorByCurrency: {}, currency: null }
  }
  if (currencies.length === 1 && !hasUntagged) {
    const [single] = currencies
    return {
      costMinorTotal: costMinorByCurrency[single],
      costMinorByCurrency,
      currency: single.length === 3 ? single : null,
    }
  }
  if (currencies.length === 0 && hasUntagged) {
    return { costMinorTotal: untaggedCostMinor, costMinorByCurrency: {}, currency: null }
  }
  // Multiple currencies (or known currency mixed with untagged rows): never sum across currencies.
  return { costMinorTotal: null, costMinorByCurrency, currency: null }
}

/**
 * Compute per-agent KPIs over `[since, until)` using SQL-level aggregation so
 * historical encrypted `input`/`output` JSONB blobs are never loaded into Node RAM
 * and no unbounded `IN ($1..$N)` ID arrays are built. Shared by the rollup worker
 * and live-fallback API routes.
 */
export async function computeAgentMetrics(
  em: EntityManager,
  scope: MetricScope,
  options: { agentId: string; since: Date; until?: Date },
): Promise<AgentMetricRollupMetrics> {
  const { agentId, since, until } = options
  const connection = em.getConnection()

  const upperBoundClause = until ? ' and created_at < ?' : ''
  const runUpperBoundClause = until ? ' and r.created_at < ?' : ''
  const proposalUpperBoundClause = until ? ' and p.created_at < ?' : ''

  const runParams: unknown[] = [
    scope.tenantId,
    scope.organizationId,
    agentId,
    PRODUCTION_RUN_SOURCE,
    since,
    ...(until ? [until] : []),
  ]
  const overrideParams: unknown[] = [
    scope.tenantId,
    scope.organizationId,
    agentId,
    PRODUCTION_RUN_SOURCE,
    since,
    ...(until ? [until] : []),
  ]
  const proposalParams: unknown[] = [
    scope.tenantId,
    scope.organizationId,
    agentId,
    since,
    ...(until ? [until] : []),
    agentId,
    PRODUCTION_RUN_SOURCE,
    since,
    ...(until ? [until] : []),
  ]

  // Eval replays write real AgentRun rows with real latency and cost. Counting
  // them here would let a 500-case suite skew production dashboards, so every
  // SQL aggregate filters to `source = 'runtime' and deleted_at is null`.
  const [runRows, costRows, overrideRows, proposalRows] = (await Promise.all([
    connection.execute(
      `select
         count(*)::int as total_runs,
         count(*) filter (where eval_passed is not null)::int as evaluated_runs,
         count(*) filter (where eval_passed = true)::int as eval_passed_runs,
         count(*) filter (where status = 'error')::int as error_runs,
         avg(latency_ms)::double precision as avg_latency_ms,
         percentile_cont(0.95) within group (order by latency_ms) as p95_latency_ms
       from agent_runs
       where tenant_id = ? and organization_id = ? and agent_id = ?
         and source = ? and deleted_at is null
         and created_at >= ?${upperBoundClause}`,
      runParams,
    ),
    connection.execute(
      `select
         nullif(trim(upper(currency)), '') as currency,
         coalesce(sum(cost_minor), 0)::bigint as cost_minor_total
       from agent_runs
       where tenant_id = ? and organization_id = ? and agent_id = ?
         and source = ? and deleted_at is null
         and created_at >= ?${upperBoundClause}
         and cost_minor is not null
       group by nullif(trim(upper(currency)), '')
       order by currency asc nulls last`,
      runParams,
    ),
    connection.execute(
      `select count(*)::int as overrides
       from agent_corrections c
       inner join agent_runs r
         on r.id = c.agent_run_id
        and r.tenant_id = c.tenant_id
        and r.organization_id = c.organization_id
       where c.tenant_id = ? and c.organization_id = ?
         and r.agent_id = ? and r.source = ? and r.deleted_at is null
         and r.created_at >= ?${runUpperBoundClause}`,
      overrideParams,
    ),
    connection.execute(
      `select
         count(*) filter (where p.disposition in ('approved', 'auto_approved'))::int as unchanged,
         count(*) filter (where p.disposition in ('edited', 'rejected'))::int as changed
       from agent_proposals p
       inner join agent_runs r
         on r.id = p.run_id
        and r.tenant_id = p.tenant_id
        and r.organization_id = p.organization_id
       where p.tenant_id = ? and p.organization_id = ?
         and p.agent_id = ? and p.deleted_at is null
         and p.created_at >= ?${proposalUpperBoundClause}
         and r.agent_id = ? and r.source = ? and r.deleted_at is null
         and r.created_at >= ?${runUpperBoundClause}`,
      proposalParams,
    ),
  ])) as [RunAggregateRow[], CostByCurrencyRow[], OverridesRow[], ProposalAggregateRow[]]

  const stats = runRows?.[0] ?? {}
  const totalRuns = toNonNegativeInt(stats.total_runs)
  const evaluatedRuns = toNonNegativeInt(stats.evaluated_runs)
  const evalPassedRuns = toNonNegativeInt(stats.eval_passed_runs)
  const errorRuns = toNonNegativeInt(stats.error_runs)
  const avgLatencyMs = toFiniteNumber(stats.avg_latency_ms)
  const p95LatencyMs = toFiniteNumber(stats.p95_latency_ms)

  const evalPassRate = evaluatedRuns > 0 ? evalPassedRuns / evaluatedRuns : null
  const errorRate = totalRuns > 0 ? errorRuns / totalRuns : null

  const overrides = toNonNegativeInt(overrideRows?.[0]?.overrides)
  const overrideRate = totalRuns > 0 ? overrides / totalRuns : null

  const unchanged = toNonNegativeInt(proposalRows?.[0]?.unchanged)
  const changed = toNonNegativeInt(proposalRows?.[0]?.changed)
  const disposedProposals = unchanged + changed
  const approveUnchangedRate = disposedProposals > 0 ? unchanged / disposedProposals : null

  const { costMinorTotal, costMinorByCurrency, currency } = summarizeCostRows(costRows ?? [])

  return {
    totalRuns,
    evaluatedRuns,
    evalPassRate,
    overrides,
    overrideRate,
    avgLatencyMs,
    costMinorTotal,
    costMinorByCurrency,
    currency,
    disposedProposals,
    approveUnchangedRate,
    errorRuns,
    errorRate,
    p95LatencyMs,
    evalPassedRuns,
  }
}

/** Nearest-rank percentile over an unsorted sample; null when empty. */
export function percentileOf(values: number[], fraction: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[rank]
}

/**
 * Recompute rollups for every agent with production runs in the org, across each
 * canonical window, using SQL `SELECT DISTINCT agent_id` and atomic `ON CONFLICT`
 * upsert per `(organization_id, agent_id, window_key, window_start)`.
 */
export async function writeRollupsForOrg(em: EntityManager, scope: MetricScope): Promise<{ written: number }> {
  const windowEndMs = floorToBucket(Date.now())
  const windowEnd = new Date(windowEndMs)
  const connection = em.getConnection()

  const agentRows = (await connection.execute(
    `select distinct agent_id
       from agent_runs
      where tenant_id = ? and organization_id = ? and source = ? and deleted_at is null
      order by agent_id asc`,
    [scope.tenantId, scope.organizationId, PRODUCTION_RUN_SOURCE],
  )) as Array<{ agent_id?: unknown }>

  const agentIds = (agentRows ?? [])
    .map((row) => (typeof row.agent_id === 'string' ? row.agent_id : null))
    .filter((id): id is string => id !== null && id.length > 0)

  let written = 0
  for (const agentId of agentIds) {
    for (const windowKey of ROLLUP_WINDOW_KEYS) {
      const windowStart = new Date(windowEndMs - ROLLUP_WINDOW_MS[windowKey])
      const metrics = await computeAgentMetrics(em, scope, { agentId, since: windowStart, until: windowEnd })
      const now = new Date()

      await connection.execute(
        `insert into agent_metric_rollups (
           id, tenant_id, organization_id, agent_id, window_key,
           window_start, window_end, computed_at, metrics, created_at, updated_at
         ) values (
           gen_random_uuid(), ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?
         )
         on conflict (organization_id, agent_id, window_key, window_start)
         do update set
           window_end = excluded.window_end,
           computed_at = excluded.computed_at,
           metrics = excluded.metrics,
           updated_at = excluded.updated_at
         where agent_metric_rollups.tenant_id = excluded.tenant_id`,
        [
          scope.tenantId,
          scope.organizationId,
          agentId,
          windowKey,
          windowStart,
          windowEnd,
          now,
          JSON.stringify(metrics),
          now,
          now,
        ],
      )
      written += 1
    }
  }

  return { written }
}
