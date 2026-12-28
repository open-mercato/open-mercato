import type { EntityManager } from '@mikro-orm/postgresql'
import { KPI_WINDOW_DAYS, type KpiWindow } from '../processes/kpis/indicators'
import type { CostStatsGroupBy } from '../../data/validators'

/**
 * Exact AI cost statistics over agent runs: totals, average and the p50/p95/p99
 * per run, per agent, process, model or day. Every value is in micro-units of
 * the run currency (USD for every built-in price). Runs without a price are
 * counted, never guessed. All SQL is parameterized; the group expression comes
 * from a fixed whitelist.
 */

export const MIN_PERCENTILE_SAMPLE = 5

export function isLowSample(count: number | null | undefined): boolean {
  return count != null && count > 0 && count < MIN_PERCENTILE_SAMPLE
}

export type CostStatsRow = {
  key: string
  label: string | null
  runs: number
  pricedRuns: number
  unpricedRuns: number
  totalMicros: number
  avgMicros: number | null
  p50Micros: number | null
  p95Micros: number | null
  p99Micros: number | null
  inputTokens: number
  outputTokens: number
  proposals: number
  costPerProposalMicros: number | null
  cases: number
  costPerCaseMicros: number | null
}

export type CostStats = {
  window: KpiWindow
  from: string
  to: string
  groupBy: CostStatsGroupBy
  currency: string
  totals: CostStatsRow
  previousTotals: CostStatsRow
  groups: CostStatsRow[]
}

export type CostStatsScope = { tenantId: string; organizationId: string }

const GROUP_EXPRESSIONS: Record<CostStatsGroupBy, string> = {
  agent: 'ar.agent_id',
  process: `coalesce(pi.process_definition_id::text, '')`,
  model: `coalesce(ar.model, '')`,
  day: `to_char(date_trunc('day', ar.created_at), 'YYYY-MM-DD')`,
}

const DAY = 24 * 60 * 60 * 1000

type RawRow = Record<string, string | number | null>

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

export function mapCostRow(row: RawRow, key: string, label: string | null = null): CostStatsRow {
  const runs = toNumber(row.runs) ?? 0
  const pricedRuns = toNumber(row.priced_runs) ?? 0
  const totalMicros = toNumber(row.total_micros) ?? 0
  const proposals = toNumber(row.proposals) ?? 0
  const cases = toNumber(row.cases) ?? 0
  return {
    key,
    label,
    runs,
    pricedRuns,
    unpricedRuns: runs - pricedRuns,
    totalMicros,
    avgMicros: toNumber(row.avg_micros),
    p50Micros: toNumber(row.p50_micros),
    p95Micros: toNumber(row.p95_micros),
    p99Micros: toNumber(row.p99_micros),
    inputTokens: toNumber(row.input_tokens) ?? 0,
    outputTokens: toNumber(row.output_tokens) ?? 0,
    proposals,
    costPerProposalMicros: proposals > 0 && pricedRuns > 0 ? totalMicros / proposals : null,
    cases,
    costPerCaseMicros: cases > 0 && pricedRuns > 0 ? totalMicros / cases : null,
  }
}

async function queryCostRows(
  em: EntityManager,
  scope: CostStatsScope,
  range: { from: Date; to: Date },
  filters: { agentId?: string; processDefinitionId?: string },
  groupBy: CostStatsGroupBy | null,
): Promise<RawRow[]> {
  const params: unknown[] = [scope.tenantId, scope.organizationId, range.from, range.to]
  let where = `ar.tenant_id = ? and ar.organization_id = ? and ar.deleted_at is null and ar.source = 'runtime'
          and ar.created_at >= ? and ar.created_at < ?`
  if (filters.agentId) {
    where += ' and ar.agent_id = ?'
    params.push(filters.agentId)
  }
  if (filters.processDefinitionId) {
    where += ' and pi.process_definition_id = ?'
    params.push(filters.processDefinitionId)
  }
  const groupExpression = groupBy ? GROUP_EXPRESSIONS[groupBy] : null
  const sql = `select ${groupExpression ? `${groupExpression} as group_key,` : ''}
          count(*)::int as runs,
          count(round(ar.cost_amount * 1000000))::int as priced_runs,
          coalesce(sum(round(ar.cost_amount * 1000000)), 0)::float8 as total_micros,
          avg(round(ar.cost_amount * 1000000))::float8 as avg_micros,
          percentile_cont(0.5) within group (order by round(ar.cost_amount * 1000000)) as p50_micros,
          percentile_cont(0.95) within group (order by round(ar.cost_amount * 1000000)) as p95_micros,
          percentile_cont(0.99) within group (order by round(ar.cost_amount * 1000000)) as p99_micros,
          coalesce(sum(ar.input_tokens), 0)::float8 as input_tokens,
          coalesce(sum(ar.output_tokens), 0)::float8 as output_tokens,
          coalesce(sum(prop.proposals), 0)::int as proposals,
          count(distinct ar.workflow_instance_id)::int as cases
     from agent_runs ar
     left join process_instances pi
       on pi.workflow_instance_id = ar.workflow_instance_id and pi.tenant_id = ar.tenant_id
      and pi.organization_id = ar.organization_id and pi.deleted_at is null
     left join lateral (
       select count(*) as proposals from agent_proposals ap
        where ap.run_id = ar.id and ap.tenant_id = ar.tenant_id
          and ap.organization_id = ar.organization_id and ap.deleted_at is null
     ) prop on true
    where ${where}
    ${groupExpression ? `group by ${groupExpression} order by total_micros desc, runs desc limit 500` : ''}`
  return (await em.getConnection().execute(sql, params)) as RawRow[]
}

async function loadGroupLabels(em: EntityManager, scope: CostStatsScope, groupBy: CostStatsGroupBy, keys: string[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>()
  const ids = keys.filter((key) => key.length > 0)
  if (!ids.length) return labels
  if (groupBy === 'process') {
    const rows = (await em.getConnection().execute(
      `select id::text as id, name from process_definitions where tenant_id = ? and organization_id = ? and id::text in (${ids.map(() => '?').join(', ')})`,
      [scope.tenantId, scope.organizationId, ...ids],
    )) as Array<{ id: string; name: string }>
    for (const row of rows) labels.set(row.id, row.name)
  }
  return labels
}

export async function computeCostStats(
  em: EntityManager,
  scope: CostStatsScope,
  query: { window: KpiWindow; groupBy: CostStatsGroupBy; agentId?: string; processDefinitionId?: string },
  now = new Date(),
): Promise<CostStats> {
  const span = KPI_WINDOW_DAYS[query.window] * DAY
  const to = now
  const from = new Date(now.getTime() - span)
  const previousFrom = new Date(from.getTime() - span)
  const filters = { agentId: query.agentId, processDefinitionId: query.processDefinitionId }
  const [totalRows, previousRows, groupRows] = await Promise.all([
    queryCostRows(em, scope, { from, to }, filters, null),
    queryCostRows(em, scope, { from: previousFrom, to: from }, filters, null),
    queryCostRows(em, scope, { from, to }, filters, query.groupBy),
  ])
  const keys = groupRows.map((row) => String(row.group_key ?? ''))
  const labels = await loadGroupLabels(em, scope, query.groupBy, keys)
  const groups = groupRows.map((row) => {
    const key = String(row.group_key ?? '')
    return mapCostRow(row, key, labels.get(key) ?? null)
  })
  if (query.groupBy === 'day') groups.sort((left, right) => left.key.localeCompare(right.key))
  return {
    window: query.window,
    from: from.toISOString(),
    to: to.toISOString(),
    groupBy: query.groupBy,
    currency: 'USD',
    totals: mapCostRow(totalRows[0] ?? {}, 'total'),
    previousTotals: mapCostRow(previousRows[0] ?? {}, 'previous'),
    groups,
  }
}
