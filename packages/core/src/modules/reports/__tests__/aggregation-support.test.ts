import { defineDataset, isFieldAggregatable, isFieldGroupable, fieldGranularities } from '@open-mercato/shared/modules/reports/dsl'
import { PIVOT_OTHER_COLUMN, pivotGroupRows } from '../lib/pivot'
import { migrateDefinition, normalizeGroupByEntries, type BuilderDefinition } from '../lib/definition-migrate'
import { reportDefinitionSchema } from '../data/validators'
import { buildAggregateShape, indexWarnings } from '../lib/execute'

describe('pivotGroupRows', () => {
  const groups = [
    { region: 'EU', month: '2026-01-01', total: 10 },
    { region: 'EU', month: '2026-02-01', total: 20 },
    { region: 'US', month: '2026-01-01', total: 5 },
    { region: 'US', month: '2026-03-01', total: 1 },
  ]

  test('one cell per group; missing combinations are null', () => {
    const out = pivotGroupRows({ groups, rowKeys: ['region'], colKeys: ['month'], valueAlias: 'total', aggregation: 'sum', maxCols: 50 })
    expect(out.columns).toEqual(['2026-01-01', '2026-02-01', '2026-03-01'])
    expect(out.rows).toEqual([
      { region: 'EU', '2026-01-01': 10, '2026-02-01': 20, '2026-03-01': null },
      { region: 'US', '2026-01-01': 5, '2026-02-01': null, '2026-03-01': 1 },
    ])
    expect(out.hasOtherColumn).toBe(false)
  })

  test('columns beyond the cap fold into Other (largest totals kept, additive only)', () => {
    const out = pivotGroupRows({ groups, rowKeys: ['region'], colKeys: ['month'], valueAlias: 'total', aggregation: 'sum', maxCols: 1 })
    expect(out.columns).toEqual(['2026-02-01', PIVOT_OTHER_COLUMN])
    expect(out.rows).toEqual([
      { region: 'EU', '2026-02-01': 20, [PIVOT_OTHER_COLUMN]: 10 },
      { region: 'US', '2026-02-01': null, [PIVOT_OTHER_COLUMN]: 6 },
    ])
    const avg = pivotGroupRows({ groups, rowKeys: ['region'], colKeys: ['month'], valueAlias: 'total', aggregation: 'avg', maxCols: 1 })
    expect(avg.rows[0][PIVOT_OTHER_COLUMN]).toBeNull()
  })

  test('decimal-string money cells are added exactly when folded', () => {
    const out = pivotGroupRows({
      groups: [
        { r: 'a', c: 'x', v: '1.10' },
        { r: 'a', c: 'y', v: '2.20' },
        { r: 'a', c: 'z', v: '9.00' },
      ],
      rowKeys: ['r'],
      colKeys: ['c'],
      valueAlias: 'v',
      aggregation: 'sum',
      maxCols: 1,
    })
    expect(out.rows[0][PIVOT_OTHER_COLUMN]).toBe('3.3')
  })
})

describe('normalizeGroupByEntries (stored-definition upgrade)', () => {
  test('{ field, granularity } entries become keys plus a granularity map', () => {
    expect(normalizeGroupByEntries({
      type: 'grouped',
      groupBy: [{ field: 'placed_at', granularity: 'month' }, 'status'],
    })).toEqual({ type: 'grouped', groupBy: ['placed_at', 'status'], granularity: { placed_at: 'month' } })
  })

  test('pivot rows / cols are normalised too; plain definitions pass through by reference', () => {
    const plain = { type: 'grouped', groupBy: ['status'] }
    expect(normalizeGroupByEntries(plain)).toBe(plain)
    expect(normalizeGroupByEntries({ type: 'pivot', rows: ['status'], cols: [{ field: 'placed_at', granularity: 'quarter' }] }))
      .toEqual({ type: 'pivot', rows: ['status'], cols: ['placed_at'], granularity: { placed_at: 'quarter' } })
  })

  test('the validator accepts object entries and rejects unknown granularities / keys', () => {
    const ok = reportDefinitionSchema.safeParse({
      type: 'grouped',
      fields: ['placed_at'],
      groupBy: [{ field: 'placed_at', granularity: 'week' }],
      measures: [{ field: 'id', aggregation: 'count' }],
      filters: [],
      sort: [],
      rollup: true,
      having: [{ kind: 'literal', field: 'count_id', op: 'gt', value: 1 }],
      otherBucket: true,
      limit: 10,
    })
    expect(ok.success).toBe(true)
    if (ok.success && ok.data.type === 'grouped') {
      expect(ok.data.groupBy).toEqual(['placed_at'])
      expect(ok.data.granularity).toEqual({ placed_at: 'week' })
    }
    expect(reportDefinitionSchema.safeParse({
      type: 'grouped', fields: ['a'], groupBy: [{ field: 'a', granularity: 'hour' }], measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [],
    }).success).toBe(false)
    expect(reportDefinitionSchema.safeParse({
      type: 'grouped', fields: ['a'], groupBy: ['a'], granularity: { b: 'day' }, measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [],
    }).success).toBe(false)
  })

  test('type switches carry granularity for surviving group keys only', () => {
    const grouped: BuilderDefinition = {
      type: 'grouped',
      fields: [],
      groupBy: ['placed_at', 'status'],
      granularity: { placed_at: 'month' },
      measures: [{ field: 'id', aggregation: 'count' }],
      filters: [],
      sort: [],
    }
    const chart = migrateDefinition(grouped, 'chart').definition
    expect(chart.granularity).toEqual({ placed_at: 'month' })
    const summary = migrateDefinition(grouped, 'summary').definition
    expect(summary.granularity).toBeUndefined()
  })
})

const largeDataset = defineDataset({
  id: 'sales.orders',
  moduleId: 'sales',
  labelKey: 'x',
  entityType: 'sales:sales_order',
  large: true,
  indexedFields: ['placed_at'],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'status', labelKey: 'x', kind: 'enum' },
    { key: 'placed_at', labelKey: 'x', kind: 'datetime' },
    { key: 'updated_at', labelKey: 'x', kind: 'datetime' },
    { key: 'secret', labelKey: 'x', kind: 'text', encrypted: true },
    { key: 'payload', labelKey: 'x', kind: 'json' },
  ],
})

describe('index guidance', () => {
  test('large datasets warn on non-indexed group keys and range filters', () => {
    const warnings = indexWarnings({
      type: 'grouped',
      fields: [],
      groupBy: ['status', 'placed_at'],
      measures: [{ field: 'id', aggregation: 'count' }],
      filters: [
        { kind: 'date_range', field: 'updated_at', token: 'last_30_days' },
        { kind: 'literal', field: 'placed_at', op: 'gte', value: '2026-01-01' },
      ],
      sort: [],
    }, largeDataset)
    expect(warnings).toEqual([
      { code: 'non_indexed_field', field: 'status' },
      { code: 'non_indexed_field', field: 'updated_at' },
    ])
  })

  test('small datasets never warn', () => {
    expect(indexWarnings({ type: 'summary', measures: [], filters: [] }, { ...largeDataset, large: false })).toEqual([])
  })
})

describe('dataset aggregation capabilities (DSL)', () => {
  test('defineDataset derives groupable / aggregatable false for encrypted fields', () => {
    const secret = largeDataset.fields.find((f) => f.key === 'secret')!
    expect(secret).toMatchObject({ groupable: false, aggregatable: false })
    expect(isFieldGroupable(secret)).toBe(false)
    expect(isFieldAggregatable(secret)).toBe(false)
  })

  test('json fields are not groupable; date kinds offer granularities', () => {
    const payload = largeDataset.fields.find((f) => f.key === 'payload')!
    expect(isFieldGroupable(payload)).toBe(false)
    expect(fieldGranularities({ kind: 'datetime' })).toEqual(['day', 'week', 'month', 'quarter', 'year'])
    expect(fieldGranularities({ kind: 'enum' })).toEqual([])
  })
})

describe('buildAggregateShape', () => {
  test('pivot aggregates over rows + cols with the value measure', () => {
    expect(buildAggregateShape({
      type: 'pivot',
      rows: ['status'],
      cols: ['placed_at'],
      granularity: { placed_at: 'quarter' },
      value: { field: 'id', aggregation: 'count' },
      filters: [],
    })).toEqual({
      dimensions: [{ field: 'status', alias: 'status' }, { field: 'placed_at', alias: 'placed_at', granularity: 'quarter' }],
      measures: [{ fn: 'count', field: 'id', alias: 'count_id' }],
    })
  })

  test('otherBucket requires a limit; duplicate measure aliases collapse', () => {
    const shape = buildAggregateShape({
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['count_id'] },
      measures: [{ field: 'id', aggregation: 'count' }, { field: 'id', aggregation: 'count' }],
      otherBucket: true,
      filters: [],
    })
    expect(shape.otherBucket).toBe(false)
    expect(shape.measures).toHaveLength(1)
  })
})
