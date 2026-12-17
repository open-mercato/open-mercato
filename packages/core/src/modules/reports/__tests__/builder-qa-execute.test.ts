import type { AggregateRequest, AggregateResponse } from '../lib/sql/aggregate'

const runAggregateMock = jest.fn<Promise<AggregateResponse>, [unknown, AggregateRequest]>()
jest.mock('../lib/sql/aggregate', () => {
  const actual = jest.requireActual('../lib/sql/aggregate')
  return { ...actual, runAggregate: (deps: unknown, req: AggregateRequest) => runAggregateMock(deps, req) }
})

import { buildAggregateShape, executeReport } from '../lib/execute'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'

const deals: Dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'deals',
  entityType: 'customers:deal',
  fields: [
    { key: 'id', labelKey: 'id', kind: 'id' },
    { key: 'status', labelKey: 'status', kind: 'text' },
    { key: 'probability', labelKey: 'probability', kind: 'integer' },
    { key: 'value_currency', labelKey: 'currency', kind: 'text' },
    { key: 'value_amount', labelKey: 'value', kind: 'money', currencyField: 'value_currency' },
    { key: 'expected_close_at', labelKey: 'close', kind: 'datetime', aggregations: ['min', 'max', 'count'] },
  ],
})

const engine = {} as QueryEngine
const deps = { em: {} as never, container: { resolve: () => undefined } as never }

function run(definition: ReportDefinition) {
  return executeReport(engine, {
    dataset: deals,
    definition,
    userFeatures: new Set(['customers.view']),
    tenantId: 't1',
    organizationId: 'o1',
    aggregateDeps: deps,
    resolveFkLabels: false,
  })
}

beforeEach(() => runAggregateMock.mockReset())

describe('BUILDER-04: chart top N ranks groups by the plotted measure', () => {
  const chart = (over: Partial<Extract<ReportDefinition, { type: 'chart' }>> = {}): Extract<ReportDefinition, { type: 'chart' }> => ({
    type: 'chart',
    chart: { type: 'bar', xField: 'probability', yFields: ['v'] },
    measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
    filters: [],
    ...over,
  })

  test('a limit ranks by the first Y measure, descending', () => {
    expect(buildAggregateShape(chart({ limit: 3, otherBucket: true })).sort).toEqual([{ alias: 'v', dir: 'desc' }])
  })

  test('without a limit the chart keeps the dimension order', () => {
    expect(buildAggregateShape(chart()).sort).toBeUndefined()
  })

  test('the kept groups are drawn in axis order, Other last', async () => {
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [{ probability: 100, v: '50' }, { probability: 75, v: '40' }, { probability: 90, v: '30' }],
      otherRow: { probability: null, v: '5', _other: true },
      groupCount: 3,
      truncatedGroups: false,
    })
    const out = await run(chart({ limit: 3, otherBucket: true }))
    expect(runAggregateMock.mock.calls[0][1].sort).toEqual([{ alias: 'v', dir: 'desc' }])
    expect(out.rows.map((row) => row.probability)).toEqual([75, 90, 100, null])
    expect(out.rows[3]._other).toBe(true)
  })
})

describe('BUILDER-06: pivot columns are sorted, NULL last', () => {
  test('date bucket columns come out in chronological order', async () => {
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [
        { status: 'open', expected_close_at: '2026-04-01', v: 1 },
        { status: 'open', expected_close_at: null, v: 1 },
        { status: 'open', expected_close_at: '2026-01-01', v: 1 },
        { status: 'won', expected_close_at: '2027-01-01', v: 1 },
        { status: 'won', expected_close_at: '2026-10-01', v: 1 },
      ],
      groupCount: 5,
      truncatedGroups: false,
    })
    const out = await run({
      type: 'pivot',
      rows: ['status'],
      cols: ['expected_close_at'],
      granularity: { expected_close_at: 'quarter' },
      value: { field: 'id', aggregation: 'count', alias: 'v' },
      filters: [],
    })
    const columns = (out.meta.fields ?? []).slice(1)
    expect(columns.slice(0, 4)).toEqual(['2026-01-01', '2026-04-01', '2026-10-01', '2027-01-01'])
    expect(columns).toHaveLength(5)
  })

  test('numeric columns sort by value, not as text', async () => {
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [
        { status: 'open', probability: '10', v: 1 },
        { status: 'open', probability: '9', v: 1 },
        { status: 'won', probability: '100', v: 1 },
      ],
      groupCount: 3,
      truncatedGroups: false,
    })
    const out = await run({ type: 'pivot', rows: ['status'], cols: ['probability'], value: { field: 'id', aggregation: 'count', alias: 'v' }, filters: [] })
    expect((out.meta.fields ?? []).slice(1)).toEqual(['9', '10', '100'])
  })
})

describe('BUILDER-09: ROLLUP totals over a currency group key are flagged as mixed', () => {
  test('meta.mixedCurrencyColumns lists the money measure when a total adds currencies', async () => {
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [
        { status: 'won', value_currency: 'EUR', v: '400.40', _level: 0 },
        { status: 'won', value_currency: 'USD', v: '10.00', _level: 0 },
        { status: 'won', value_currency: null, v: '410.40', _level: 1 },
        { status: null, value_currency: null, v: '410.40', _level: -1 },
      ],
      groupCount: 4,
      truncatedGroups: false,
      currencies: { v: { codes: ['EUR', 'USD'], mixed: true } },
    })
    const out = await run({
      type: 'grouped',
      fields: [],
      groupBy: ['status', 'value_currency'],
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [],
      sort: [],
      showSubtotals: true,
      showGrandTotal: true,
    })
    expect(runAggregateMock.mock.calls[0][1].rollup).toBe(true)
    expect(out.meta.mixedCurrencyColumns).toEqual(['v'])
    const column = out.meta.columns?.find((entry) => entry.key === 'v')
    expect(column?.currencyField).toBe('value_currency')
  })
})

describe('truncated flags only the max-groups cap', () => {
  const grouped = (over: Partial<Extract<ReportDefinition, { type: 'grouped' }>> = {}): Extract<ReportDefinition, { type: 'grouped' }> => ({
    type: 'grouped',
    fields: [],
    groupBy: ['status'],
    measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
    filters: [],
    sort: [],
    ...over,
  })
  const moreGroupsThanAsked = () =>
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [{ status: 'open', n: 3 }, { status: 'won', n: 2 }],
      groupCount: 2,
      truncatedGroups: true,
    })

  test('a top-N limit (or the preview limit) is not a truncation', async () => {
    moreGroupsThanAsked()
    const out = await run(grouped({ limit: 2 }))
    expect(out.meta.truncated).toBe(false)
  })

  test('without a limit, hitting the cap is a truncation', async () => {
    moreGroupsThanAsked()
    const out = await run(grouped())
    expect(out.meta.truncated).toBe(true)
  })
})
