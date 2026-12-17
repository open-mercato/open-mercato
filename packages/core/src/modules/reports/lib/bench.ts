import { sql, type RawBuilder } from 'kysely'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

/**
 * Benchmark tooling for the SQL aggregation engine (spec
 * 2026-12-02-reports-sql-aggregation-engine, Phase 3). Pure helpers only:
 * the CLI (`mercato reports bench:seed` / `bench:run`) executes them.
 *
 * Seeded rows are deterministic (hash-derived, no `random()`), marked with
 * the `BENCH-` order-number prefix, and confined to the given tenant so
 * `bench:seed --reset` removes exactly what it created.
 */

export const BENCH_ORDER_PREFIX = 'BENCH-'

export type BenchSeedOptions = {
  tenantId: string
  /** Organization the reference reports run against (the "1M orders" org). */
  organizationId: string
  orders: number
  /** Orders spread over the noise organizations (same tenant). */
  otherOrders: number
  otherOrgs: number
  /** Lines, all in the hot organization. */
  lines: number
  batchSize: number
}

export const DEFAULT_BENCH_SEED = {
  orders: 1_000_000,
  otherOrders: 9_000_000,
  otherOrgs: 9,
  lines: 5_000_000,
  batchSize: 100_000,
} as const

export type SeedBatch = { from: number; to: number }

/** Inclusive 1-based ranges of at most `batchSize` items. */
export function planSeedBatches(total: number, batchSize: number): SeedBatch[] {
  const size = Math.max(1, Math.floor(batchSize))
  const batches: SeedBatch[] = []
  for (let from = 1; from <= total; from += size) {
    batches.push({ from, to: Math.min(total, from + size - 1) })
  }
  return batches
}

/** Deterministic 0..1 fraction from a seed string (SQL). */
function fraction(seed: RawBuilder<unknown>): RawBuilder<number> {
  return sql<number>`((hashtext(${seed}) & 2147483647)::double precision / 2147483647)`
}

/**
 * Seeded order id. The tenant is part of the hash: without it a second
 * tenant's seed collided with the first one's ids and `on conflict (id) do
 * nothing` silently inserted nothing.
 */
function benchOrderId(tenantId: string, orgTag: RawBuilder<unknown>, seq: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`md5('bench-order-' || ${tenantId}::text || '-' || ${orgTag} || '-' || ${seq})::uuid`
}

/**
 * One batch of orders. `orgIndex` 0 is the hot organization; noise orders
 * land on `md5('bench-org-<k>')::uuid` organizations. Skew: 60 % completed,
 * recent dates weighted (squared fraction over two years), long-tail
 * amounts, 85 % EUR.
 */
export function buildOrderSeedStatement(input: {
  tenantId: string
  organizationId: string
  otherOrgs: number
  batch: SeedBatch
  hot: boolean
}): RawBuilder<unknown> {
  const seq = sql.ref('g')
  const orgExpr = input.hot
    ? sql`${input.organizationId}::uuid`
    : sql`md5('bench-org-' || (1 + (${seq} % ${Math.max(1, input.otherOrgs)})))::uuid`
  const orgTag = input.hot ? sql`'h'` : sql`'n'`
  const bucket = sql`(hashtext('s' || ${seq}) & 2147483647) % 100`
  const ccy = sql`(hashtext('c' || ${seq}) & 2147483647) % 100`
  const age = fraction(sql`'p' || ${seq}`)
  const amount = fraction(sql`'a' || ${seq}`)
  return sql`
    insert into sales_orders (
      id, organization_id, tenant_id, order_number, currency_code, status,
      placed_at, grand_total_net_amount, grand_total_gross_amount,
      subtotal_net_amount, subtotal_gross_amount, line_item_count, created_at, updated_at
    )
    select
      ${benchOrderId(input.tenantId, orgTag, seq)},
      ${orgExpr},
      ${input.tenantId}::uuid,
      ${BENCH_ORDER_PREFIX} || ${orgTag} || '-' || ${seq},
      case when ${ccy} < 85 then 'EUR' when ${ccy} < 95 then 'USD' else 'PLN' end,
      case when ${bucket} < 60 then 'completed' when ${bucket} < 80 then 'pending'
           when ${bucket} < 90 then 'shipped' when ${bucket} < 97 then 'cancelled' else 'draft' end,
      now() - (${age} * ${age} * interval '730 days'),
      round((10 + power(${amount}, 3) * 5000)::numeric, 2),
      round((10 + power(${amount}, 3) * 5000)::numeric * 1.23, 2),
      round((10 + power(${amount}, 3) * 5000)::numeric, 2),
      round((10 + power(${amount}, 3) * 5000)::numeric * 1.23, 2),
      1 + (hashtext('l' || ${seq}) & 2147483647) % 9,
      now(),
      now()
    from generate_series(${input.batch.from}::int, ${input.batch.to}::int) as g
    on conflict (id) do nothing
  `
}

/**
 * One batch of order lines, all in the hot organization, pointing at the
 * hot org's seeded orders. Products follow a squared skew over 500 ids, so
 * a "top products" report has a real head and a long tail.
 */
export function buildLineSeedStatement(input: {
  tenantId: string
  organizationId: string
  orders: number
  batch: SeedBatch
}): RawBuilder<unknown> {
  const seq = sql.ref('g')
  const product = fraction(sql`'r' || ${seq}`)
  const price = fraction(sql`'u' || ${seq}`)
  const qty = sql`(1 + (hashtext('q' || ${seq}) & 2147483647) % 5)`
  return sql`
    insert into sales_order_lines (
      id, order_id, organization_id, tenant_id, line_number, currency_code, product_id,
      quantity, unit_price_net, unit_price_gross, total_net_amount, total_gross_amount, created_at, updated_at
    )
    select
      md5('bench-line-' || ${input.tenantId}::text || '-' || ${seq})::uuid,
      ${benchOrderId(input.tenantId, sql`'h'`, sql`(1 + (${seq} % ${Math.max(1, input.orders)}))`)},
      ${input.organizationId}::uuid,
      ${input.tenantId}::uuid,
      1 + ${seq} / ${Math.max(1, input.orders)},
      'EUR',
      md5('bench-product-' || floor(${product} * ${product} * 500)::int)::uuid,
      ${qty},
      round((1 + ${price} * 200)::numeric, 2),
      round((1 + ${price} * 200)::numeric * 1.23, 2),
      round((1 + ${price} * 200)::numeric * ${qty}, 2),
      round((1 + ${price} * 200)::numeric * ${qty} * 1.23, 2),
      now(),
      now()
    from generate_series(${input.batch.from}::int, ${input.batch.to}::int) as g
    on conflict (id) do nothing
  `
}

/** Removes every seeded row of the tenant (lines first). */
export function buildBenchResetStatements(tenantId: string): RawBuilder<unknown>[] {
  return [
    sql`delete from sales_order_lines where tenant_id = ${tenantId}::uuid and order_id in (
      select id from sales_orders where tenant_id = ${tenantId}::uuid and order_number like ${`${BENCH_ORDER_PREFIX}%`}
    )`,
    sql`delete from sales_orders where tenant_id = ${tenantId}::uuid and order_number like ${`${BENCH_ORDER_PREFIX}%`}`,
  ]
}

export type BenchReport = {
  id: string
  datasetId: string
  /** Latency budget (p95, ms) from the roadmap's performance targets. */
  budgetMs: number
  definition: ReportDefinition
}

/**
 * The roadmap's reference reports (shared performance budgets table) plus
 * three supporting shapes. The seed has no owner column, so the 50-column
 * pivot uses status × week (≈104 weekly columns, capped to 50 + Other).
 */
export const BENCH_REFERENCE_REPORTS: readonly BenchReport[] = [
  {
    id: 'orders-month-x-status',
    datasetId: 'sales.orders',
    budgetMs: 3000,
    definition: {
      type: 'grouped',
      fields: ['placed_at', 'status'],
      groupBy: ['placed_at', 'status'],
      granularity: { placed_at: 'month' },
      measures: [
        { field: 'grand_total_gross_amount', aggregation: 'sum' },
        { field: 'id', aggregation: 'count' },
      ],
      filters: [],
      sort: [],
    },
  },
  {
    id: 'orders-pivot-50-cols',
    datasetId: 'sales.orders',
    budgetMs: 5000,
    definition: {
      type: 'pivot',
      rows: ['status'],
      cols: ['placed_at'],
      granularity: { placed_at: 'week' },
      value: { field: 'id', aggregation: 'count' },
      filters: [],
    },
  },
  {
    id: 'orders-by-month-last-year',
    datasetId: 'sales.orders',
    budgetMs: 3000,
    definition: {
      type: 'grouped',
      fields: ['placed_at'],
      groupBy: ['placed_at'],
      granularity: { placed_at: 'month' },
      measures: [{ field: 'grand_total_net_amount', aggregation: 'sum' }],
      filters: [{ kind: 'date_range', field: 'placed_at', token: 'last_year' }],
      sort: [],
    },
  },
  {
    id: 'top-products-with-other',
    datasetId: 'sales.order_lines',
    budgetMs: 3000,
    definition: {
      type: 'grouped',
      fields: ['product_id'],
      groupBy: ['product_id'],
      measures: [{ field: 'total_net_amount', aggregation: 'sum' }],
      filters: [],
      sort: [{ field: 'sum_total_net_amount', dir: 'desc' }],
      limit: 20,
      otherBucket: true,
    },
  },
  {
    id: 'revenue-summary',
    datasetId: 'sales.orders',
    budgetMs: 3000,
    definition: {
      type: 'summary',
      measures: [
        { field: 'grand_total_gross_amount', aggregation: 'sum' },
        { field: 'grand_total_gross_amount', aggregation: 'avg' },
      ],
      filters: [],
    },
  },
]

/** Nearest-rank percentile (p in 0..100) of the samples; `null` when empty. */
export function percentile(samples: readonly number[], p: number): number | null {
  if (samples.length === 0) return null
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length)
  return sorted[Math.max(0, rank - 1)]
}

export type BenchTiming = {
  id: string
  runs: number
  p50: number | null
  p95: number | null
  budgetMs: number
  withinBudget: boolean
}

export function summarizeTimings(report: Pick<BenchReport, 'id' | 'budgetMs'>, samples: readonly number[]): BenchTiming {
  const p95 = percentile(samples, 95)
  return {
    id: report.id,
    runs: samples.length,
    p50: percentile(samples, 50),
    p95,
    budgetMs: report.budgetMs,
    withinBudget: p95 !== null && p95 <= report.budgetMs,
  }
}

export type ExplainAnalyzeSummary = {
  executionMs: number | null
  planningMs: number | null
  /** Sequential scans with the rows they actually produced. */
  seqScans: { table: string; rows: number }[]
}

/** Extracts timings and seq scans from `EXPLAIN (ANALYZE, FORMAT JSON)` output. */
export function summarizeExplainAnalyze(raw: unknown): ExplainAnalyzeSummary {
  const first = Array.isArray(raw) ? raw[0] : raw
  const cell = first && typeof first === 'object' && 'QUERY PLAN' in first
    ? (first as Record<string, unknown>)['QUERY PLAN']
    : first
  const parsed = typeof cell === 'string' ? safeJson(cell) : cell
  const root = Array.isArray(parsed) ? parsed[0] : parsed
  const summary: ExplainAnalyzeSummary = { executionMs: null, planningMs: null, seqScans: [] }
  if (!root || typeof root !== 'object') return summary
  const record = root as Record<string, unknown>
  if (typeof record['Execution Time'] === 'number') summary.executionMs = record['Execution Time']
  if (typeof record['Planning Time'] === 'number') summary.planningMs = record['Planning Time']
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    const plan = node as Record<string, unknown>
    if (plan['Node Type'] === 'Seq Scan' && typeof plan['Relation Name'] === 'string') {
      const rows = typeof plan['Actual Rows'] === 'number' ? plan['Actual Rows'] : 0
      const loops = typeof plan['Actual Loops'] === 'number' ? plan['Actual Loops'] : 1
      summary.seqScans.push({ table: plan['Relation Name'], rows: rows * loops })
    }
    const children = plan.Plans
    if (Array.isArray(children)) children.forEach(visit)
  }
  visit(record.Plan)
  return summary
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
