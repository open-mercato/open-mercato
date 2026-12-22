import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import {
  BENCH_ORDER_PREFIX,
  BENCH_REFERENCE_REPORTS,
  buildBenchResetStatements,
  buildLineSeedStatement,
  buildOrderSeedStatement,
  percentile,
  planSeedBatches,
  summarizeExplainAnalyze,
  summarizeTimings,
} from '../lib/bench'
import { reportDefinitionSchema } from '../data/validators'
import { buildAggregateShape } from '../lib/execute'

const db = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

describe('bench seed planning', () => {
  test('batches cover the range inclusively without overlap', () => {
    expect(planSeedBatches(250, 100)).toEqual([
      { from: 1, to: 100 },
      { from: 101, to: 200 },
      { from: 201, to: 250 },
    ])
    expect(planSeedBatches(0, 100)).toEqual([])
    expect(planSeedBatches(3, 0)).toHaveLength(3)
  })

  test('order seed is tenant-scoped, deterministic and idempotent', () => {
    const hot = buildOrderSeedStatement({ tenantId: TENANT, organizationId: ORG, otherOrgs: 9, batch: { from: 1, to: 10 }, hot: true }).compile(db)
    expect(hot.sql).toContain('insert into sales_orders')
    expect(hot.sql).toContain('generate_series')
    expect(hot.sql).toContain('on conflict (id) do nothing')
    expect(hot.sql).not.toContain('random()')
    expect(hot.parameters).toEqual(expect.arrayContaining([TENANT, ORG, BENCH_ORDER_PREFIX, 1, 10]))
    const noise = buildOrderSeedStatement({ tenantId: TENANT, organizationId: ORG, otherOrgs: 9, batch: { from: 1, to: 10 }, hot: false }).compile(db)
    expect(noise.parameters).not.toContain(ORG)
    expect(noise.sql).toContain("md5('bench-org-'")
  })

  test('line seed points at the hot org orders only', () => {
    const lines = buildLineSeedStatement({ tenantId: TENANT, organizationId: ORG, orders: 1000, batch: { from: 1, to: 5 } }).compile(db)
    expect(lines.sql).toContain('insert into sales_order_lines')
    expect(lines.parameters).toEqual(expect.arrayContaining([TENANT, ORG, 1000]))
  })

  test('seeded ids hash the tenant, and lines reference the hot orders by the same id', () => {
    const orderId = /md5\('bench-order-' \|\| \$(\d+)::text \|\| '-' \|\| 'h' \|\| '-' \|\| /
    const lineId = /md5\('bench-line-' \|\| \$(\d+)::text/
    const hot = buildOrderSeedStatement({ tenantId: TENANT, organizationId: ORG, otherOrgs: 9, batch: { from: 1, to: 10 }, hot: true }).compile(db)
    const lines = buildLineSeedStatement({ tenantId: TENANT, organizationId: ORG, orders: 1000, batch: { from: 1, to: 5 } }).compile(db)
    const param = (compiled: { sql: string; parameters: readonly unknown[] }, pattern: RegExp) => {
      const match = pattern.exec(compiled.sql)
      return match ? compiled.parameters[Number(match[1]) - 1] : undefined
    }
    expect(param(hot, orderId)).toBe(TENANT)
    expect(param(lines, orderId)).toBe(TENANT)
    expect(param(lines, lineId)).toBe(TENANT)
  })

  test('reset deletes only seeded rows of the tenant, lines first', () => {
    const [lines, orders] = buildBenchResetStatements(TENANT).map((s) => s.compile(db))
    expect(lines.sql).toMatch(/^delete from sales_order_lines/)
    expect(orders.sql).toMatch(/^delete from sales_orders/)
    for (const statement of [lines, orders]) {
      expect(statement.parameters).toContain(TENANT)
      expect(statement.parameters).toContain(`${BENCH_ORDER_PREFIX}%`)
    }
  })
})

describe('bench reference reports', () => {
  test.each(BENCH_REFERENCE_REPORTS.map((r) => [r.id, r]))('%s is a valid report definition', (_id, report) => {
    expect(reportDefinitionSchema.safeParse(report.definition).success).toBe(true)
  })

  test('sorts reference real measure aliases', () => {
    for (const report of BENCH_REFERENCE_REPORTS) {
      if (report.definition.type !== 'grouped') continue
      const aliases = buildAggregateShape(report.definition).measures.map((m) => m.alias)
      for (const entry of report.definition.sort) {
        expect([...aliases, ...report.definition.groupBy]).toContain(entry.field)
      }
    }
  })
})

describe('bench timings', () => {
  test('nearest-rank percentiles', () => {
    const samples = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6]
    expect(percentile(samples, 50)).toBe(5)
    expect(percentile(samples, 95)).toBe(10)
    expect(percentile([], 50)).toBeNull()
  })

  test('budget verdict uses p95', () => {
    expect(summarizeTimings({ id: 'r', budgetMs: 100 }, [10, 20, 90])).toMatchObject({ runs: 3, p50: 20, p95: 90, withinBudget: true })
    expect(summarizeTimings({ id: 'r', budgetMs: 50 }, [10, 20, 90]).withinBudget).toBe(false)
    expect(summarizeTimings({ id: 'r', budgetMs: 50 }, []).withinBudget).toBe(false)
  })

  test('EXPLAIN ANALYZE summary reads timings and nested seq scans', () => {
    const plan = [{
      Plan: {
        'Node Type': 'Aggregate',
        Plans: [
          { 'Node Type': 'Seq Scan', 'Relation Name': 'sales_orders', 'Actual Rows': 1000, 'Actual Loops': 2 },
          { 'Node Type': 'Index Scan', 'Relation Name': 'sales_order_lines', 'Actual Rows': 5 },
        ],
      },
      'Planning Time': 0.5,
      'Execution Time': 12.25,
    }]
    expect(summarizeExplainAnalyze([{ 'QUERY PLAN': plan }])).toEqual({
      executionMs: 12.25,
      planningMs: 0.5,
      seqScans: [{ table: 'sales_orders', rows: 2000 }],
    })
    expect(summarizeExplainAnalyze([{ 'QUERY PLAN': JSON.stringify(plan) }]).executionMs).toBe(12.25)
    expect(summarizeExplainAnalyze(null)).toEqual({ executionMs: null, planningMs: null, seqScans: [] })
  })
})
