import type { AggregateRequest, AggregateResponse } from '../lib/sql/aggregate'

const runAggregateMock = jest.fn<Promise<AggregateResponse>, [unknown, AggregateRequest]>()
jest.mock('../lib/sql/aggregate', () => {
  const actual = jest.requireActual('../lib/sql/aggregate')
  return { ...actual, runAggregate: (deps: unknown, req: AggregateRequest) => runAggregateMock(deps, req) }
})

import { executeReport } from '../lib/execute'
import { groupOrderRankKey } from '../lib/sql/aggregate'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'

const orders: Dataset = defineDataset({
  id: 'sales.orders',
  moduleId: 'sales',
  labelKey: 'orders',
  entityType: 'sales:sales_order',
  fields: [
    { key: 'id', labelKey: 'id', kind: 'id' },
    { key: 'status', labelKey: 'status', kind: 'enum', options: ['draft', 'paid', 'shipped'] },
    { key: 'channel', labelKey: 'channel', kind: 'text' },
    { key: 'placed_at', labelKey: 'placed', kind: 'datetime' },
  ],
})

function run(definition: ReportDefinition) {
  return executeReport({} as QueryEngine, {
    dataset: orders,
    definition,
    userFeatures: new Set(['sales.orders.view']),
    tenantId: 't1',
    organizationId: 'o1',
    aggregateDeps: { em: {} as never, container: { resolve: () => undefined } as never },
    resolveFkLabels: false,
  })
}

const chart = (seriesField: string): ReportDefinition => ({
  type: 'chart',
  chart: { type: 'bar', xField: 'placed_at', yFields: ['n'], seriesField, stacked: true },
  groupBy: ['placed_at', seriesField],
  granularity: { placed_at: 'week' },
  measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
  filters: [],
})

beforeEach(() => runAggregateMock.mockReset())

describe('chart "Stack by": defined series order in the run meta', () => {
  test('an ordered enum series field carries its values in defined order', async () => {
    const rank = groupOrderRankKey('status')
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [
        { placed_at: '2026-11-30', status: 'shipped', n: 4, [rank]: 3 },
        { placed_at: '2026-12-07', status: 'paid', n: 2, [rank]: 2 },
        { placed_at: '2026-12-07', status: 'draft', n: 1, [rank]: 1 },
      ],
      groupCount: 3,
      truncatedGroups: false,
    })
    const out = await run(chart('status'))
    const column = out.meta.columns?.find((entry) => entry.key === 'status')
    expect(column?.definedOrder).toEqual(['draft', 'paid', 'shipped'])
    expect(out.rows.every((row) => !(rank in row))).toBe(true)
  })

  test('a series field without a defined order has none (series then sort by total)', async () => {
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [{ placed_at: '2026-11-30', channel: 'web', n: 4 }],
      groupCount: 1,
      truncatedGroups: false,
    })
    const out = await run(chart('channel'))
    expect(out.meta.columns?.find((entry) => entry.key === 'channel')?.definedOrder).toBeUndefined()
  })
})
