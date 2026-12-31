import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { buildKeysetFilters, cursorAfterRow, decodeCursor, encodeCursor, keysetSort } from '../lib/keyset'
import { queryShapeHash } from '../lib/query-shape'
import { datasetRowScope, visibilityFingerprint } from '../lib/visibility'
import { decodeOffsetCursor, encodeOffsetCursor } from '../lib/result-paging'
import { SortDir } from '@open-mercato/shared/lib/query/types'

describe('keyset cursor', () => {
  it('round-trips sort values, id and offset', () => {
    const cursor = { v: ['2026-01-01T00:00:00.000Z', 42], id: 'abc', o: 200 }
    const encoded = encodeCursor(cursor)
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeCursor(encoded)).toEqual(cursor)
  })

  it('rejects malformed cursors without throwing', () => {
    expect(decodeCursor(undefined)).toBeNull()
    expect(decodeCursor('not base64!')).toBeNull()
    expect(decodeCursor(encodeCursor({ v: [], id: '', o: 0 }))).toBeNull()
    expect(decodeCursor(Buffer.from('{"v":[{"x":1}],"id":"a","o":0}').toString('base64url'))).toBeNull()
    expect(decodeCursor('a'.repeat(5000))).toBeNull()
  })

  it('always appends id as the final tiebreaker', () => {
    expect(keysetSort(undefined)).toEqual([{ field: 'id', dir: 'asc' }])
    expect(keysetSort([{ field: 'placed_at', dir: SortDir.Desc }])).toEqual([
      { field: 'placed_at', dir: 'desc' },
      { field: 'id', dir: 'asc' },
    ])
    expect(keysetSort([{ field: 'id', dir: SortDir.Desc }, { field: 'name' }])).toEqual([
      { field: 'name', dir: 'asc' },
      { field: 'id', dir: 'desc' },
    ])
  })

  it('builds a single predicate for id-only order', () => {
    expect(buildKeysetFilters([{ field: 'id', dir: 'asc' }], { v: [], id: 'x', o: 20 })).toEqual([{ field: 'id', op: 'gt', value: 'x' }])
  })

  it('builds OR groups (s > v) OR (s = v AND id > id0) behind an index bound on the leading key', () => {
    const filters = buildKeysetFilters(
      [
        { field: 'placed_at', dir: 'desc' },
        { field: 'id', dir: 'asc' },
      ],
      { v: ['2026-01-01'], id: 'x', o: 20 },
    )
    expect(filters).toEqual([
      { field: 'placed_at', op: 'lte', value: '2026-01-01' },
      { field: 'placed_at', op: 'lt', value: '2026-01-01', orGroup: 'keyset_0' },
      { field: 'placed_at', op: 'eq', value: '2026-01-01', orGroup: 'keyset_1' },
      { field: 'id', op: 'gt', value: 'x', orGroup: 'keyset_1' },
    ])
  })

  it('bounds an ascending leading key with gte', () => {
    const filters = buildKeysetFilters(
      [
        { field: 'order_number', dir: 'asc' },
        { field: 'id', dir: 'asc' },
      ],
      { v: ['SO-100'], id: 'x', o: 20 },
    )
    expect(filters?.[0]).toEqual({ field: 'order_number', op: 'gte', value: 'SO-100' })
    expect(filters?.filter((filter) => !('orGroup' in filter) || !filter.orGroup)).toHaveLength(1)
  })

  it('falls back (null) for null sort values, custom fields or mismatched cursors', () => {
    const order = [
      { field: 'placed_at', dir: 'asc' as const },
      { field: 'id', dir: 'asc' as const },
    ]
    expect(buildKeysetFilters(order, { v: [null], id: 'x', o: 0 })).toBeNull()
    expect(buildKeysetFilters(order, { v: [], id: 'x', o: 0 })).toBeNull()
    expect(buildKeysetFilters([{ field: 'cf:vip', dir: 'asc' }, { field: 'id', dir: 'asc' }], { v: [1], id: 'x', o: 0 })).toBeNull()
  })

  it('cursorAfterRow captures the last row', () => {
    const order = [
      { field: 'total', dir: 'asc' as const },
      { field: 'id', dir: 'asc' as const },
    ]
    const encoded = cursorAfterRow(order, { id: 'r9', total: 10 }, 40)
    expect(decodeCursor(encoded)).toEqual({ v: [10], id: 'r9', o: 40 })
    expect(cursorAfterRow(order, { total: 1 }, 1)).toBeNull()
  })

  it('offset cursors for stored results round-trip and default to 0', () => {
    expect(decodeOffsetCursor(encodeOffsetCursor(300))).toBe(300)
    expect(decodeOffsetCursor('garbage')).toBe(0)
    expect(decodeOffsetCursor(null)).toBe(0)
  })
})

describe('queryShapeHash', () => {
  const base: ReportDefinition = {
    type: 'chart',
    chart: { type: 'bar', xField: 'status', yFields: ['count'] },
    groupBy: ['status'],
    measures: [{ field: 'id', aggregation: 'count', alias: 'count' }],
    filters: [],
  }
  const hash = (definition: ReportDefinition, params?: Record<string, unknown>) => queryShapeHash({ datasetId: 'sales.orders', definition, params })

  it('ignores display-only edits (chart type, colours, labels, column formats)', () => {
    const display = {
      ...base,
      chart: { ...base.chart, type: 'line' as const, palette: ['#000'], showLegend: false, xAxisLabel: 'Status' },
      columnFormats: { count: { precision: 2 } },
    } as ReportDefinition
    expect(hash(display)).toBe(hash(base))
  })

  it('changes on query-shaping edits (filters, measures, grouping, limit, params)', () => {
    expect(hash({ ...base, limit: 5 } as ReportDefinition)).not.toBe(hash(base))
    expect(hash({ ...base, groupBy: ['channel'] } as ReportDefinition)).not.toBe(hash(base))
    expect(hash({ ...base, filters: [{ kind: 'condition', field: 'status', op: 'eq', value: 'open' }] } as ReportDefinition)).not.toBe(hash(base))
    expect(hash(base, { from: '2026-01-01' })).not.toBe(hash(base))
  })

  it('ignores column order in flat lists but not the sort', () => {
    const flat: ReportDefinition = { type: 'flat_list', fields: ['a', 'b'], filters: [], sort: [] }
    expect(hash({ ...flat, fields: ['b', 'a'] } as ReportDefinition)).toBe(hash(flat))
    expect(hash({ ...flat, sort: [{ field: 'a', dir: 'desc' }] } as ReportDefinition)).not.toBe(hash(flat))
  })

  it('is stable regardless of object key order', () => {
    const reordered = { filters: [], measures: base.measures, groupBy: base.groupBy, chart: base.chart, type: 'chart' } as ReportDefinition
    expect(hash(reordered)).toBe(hash(base))
  })
})

describe('visibilityFingerprint', () => {
  const dataset = {
    id: 'sales.orders',
    moduleId: 'sales',
    labelKey: 'x',
    entityType: 'sales:sales_order',
    requiredFeatures: ['sales.orders.view'],
    fieldAcl: { margin: ['sales.margin.view'] },
    fields: [],
  } as unknown as Dataset

  it('defaults to user row scope (fail-safe)', () => {
    expect(datasetRowScope(dataset)).toBe('user')
    expect(datasetRowScope({ rowScope: 'organization' })).toBe('organization')
  })

  it('rowScope organization: same relevant features → same key, regardless of user and unrelated features', () => {
    const orgDataset = { ...dataset, rowScope: 'organization' as const }
    const a = visibilityFingerprint({ dataset: orgDataset, userFeatures: new Set(['sales.orders.view', 'sales.margin.view']), userId: 'u1' })
    const b = visibilityFingerprint({ dataset: orgDataset, userFeatures: ['sales.orders.view', 'sales.margin.view', 'catalog.view'], userId: 'u2' })
    expect(a).toBe(b)
    expect(a.startsWith('o_')).toBe(true)
  })

  it('rowScope organization: different field visibility → different key', () => {
    const orgDataset = { ...dataset, rowScope: 'organization' as const }
    const a = visibilityFingerprint({ dataset: orgDataset, userFeatures: ['sales.orders.view', 'sales.margin.view'], userId: 'u1' })
    const b = visibilityFingerprint({ dataset: orgDataset, userFeatures: ['sales.orders.view'], userId: 'u1' })
    expect(a).not.toBe(b)
  })

  it('wildcards count as holding the relevant features', () => {
    const orgDataset = { ...dataset, rowScope: 'organization' as const }
    const a = visibilityFingerprint({ dataset: orgDataset, userFeatures: ['sales.*'], userId: 'u1' })
    const b = visibilityFingerprint({ dataset: orgDataset, userFeatures: ['sales.orders.view', 'sales.margin.view'], userId: 'u1' })
    expect(a).toBe(b)
  })

  it('rowScope user: different users never share a key', () => {
    const userDataset = { ...dataset, rowScope: 'user' as const }
    const a = visibilityFingerprint({ dataset: userDataset, userFeatures: ['*'], userId: 'u1' })
    const b = visibilityFingerprint({ dataset: userDataset, userFeatures: ['*'], userId: 'u2' })
    expect(a).not.toBe(b)
    expect(a.startsWith('u_')).toBe(true)
  })

  it('a user-scoped joined dataset makes the whole result user-scoped', () => {
    const orgDataset = { ...dataset, rowScope: 'organization' as const }
    const joined = { ...dataset, id: 'customers.companies', rowScope: 'user' as const }
    const a = visibilityFingerprint({ dataset: orgDataset, joinedDatasets: [joined], userFeatures: ['*'], userId: 'u1' })
    const b = visibilityFingerprint({ dataset: orgDataset, joinedDatasets: [joined], userFeatures: ['*'], userId: 'u2' })
    expect(a).not.toBe(b)
  })
})
