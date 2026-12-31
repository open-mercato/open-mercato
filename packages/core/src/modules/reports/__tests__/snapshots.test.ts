import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import {
  buildSnapshotDataset,
  captureRowsFromResult,
  isSnapshotableDefinition,
  isSnapshotDatasetId,
  parseSnapshotDatasetId,
  snapshotColumns,
  snapshotDatasetId,
  snapshotFieldKey,
  snapshotRetentionCutoff,
} from '../lib/snapshots'
import { __setSnapshotRowSource, aggregateSnapshotRows, dateBucket, listSnapshotRows, rowMatchesFilters } from '../lib/snapshot-query'
import { executeReport } from '../lib/execute'
import { DatasetNotAggregatableError } from '../lib/sql/errors'
import { evaluateSnapshotPolicy } from '../commands/snapshot'
import { snapshotCreateSchema, snapshotUpdateSchema } from '../data/validators'
import type { AggregateRequest } from '../lib/sql/aggregate'
import { memoryDeps } from './support/memory-aggregate'

const SNAPSHOT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

const source: Dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'customers.reports.datasets.deals.label',
  entityType: 'customers:deal',
  requiredFeatures: ['customers.deals.view'],
  fields: [
    { key: 'id', labelKey: 'f.id', kind: 'id' },
    { key: 'stage', labelKey: 'f.stage', kind: 'enum' },
    { key: 'owner_id', labelKey: 'f.owner', kind: 'fk' },
    { key: 'value', labelKey: 'f.value', kind: 'money', aggregations: ['sum', 'avg', 'count'] },
    { key: 'margin', labelKey: 'f.margin', kind: 'float', aggregations: ['sum'] },
    { key: 'closed_at', labelKey: 'f.closed', kind: 'datetime' },
  ],
  fieldAcl: { margin: ['customers.deals.margin'] },
})

const grouped: ReportDefinition = {
  type: 'grouped',
  fields: ['stage', 'value'],
  groupBy: ['stage'],
  measures: [
    { field: 'value', aggregation: 'sum', alias: 'pipeline' },
    { field: 'value', aggregation: 'count', alias: 'deals' },
  ],
  filters: [],
  sort: [],
}

describe('snapshot dataset ids', () => {
  test('round-trip a uuid through the dataset id', () => {
    const id = snapshotDatasetId(SNAPSHOT_ID)
    expect(id).toBe('reports.snapshot_0f8fad5bd9cb469fa16570867728950e')
    expect(isSnapshotDatasetId(id)).toBe(true)
    expect(parseSnapshotDatasetId(id)).toBe(SNAPSHOT_ID)
  })

  test('rejects other ids', () => {
    expect(isSnapshotDatasetId('customers.deals')).toBe(false)
    expect(isSnapshotDatasetId('reports.snapshot_xyz')).toBe(false)
    expect(isSnapshotDatasetId(null)).toBe(false)
  })

  test('field keys are identifier-safe', () => {
    expect(snapshotFieldKey('customer.name')).toBe('customer_name')
    expect(snapshotFieldKey('1abc')).toBe('c_1abc')
  })

  test('retention cutoff counts whole days', () => {
    const now = new Date('2026-12-01T00:00:00Z')
    expect(snapshotRetentionCutoff(now, 730).toISOString()).toBe('2024-12-01T00:00:00.000Z')
  })

  test('only grouped, chart and summary reports are snapshotable', () => {
    expect(isSnapshotableDefinition(grouped)).toBe(true)
    expect(isSnapshotableDefinition({ type: 'flat_list', fields: ['id'], filters: [], sort: [] })).toBe(false)
  })
})

describe('snapshot columns and dataset', () => {
  test('stores group keys then measures, inheriting field ACL', () => {
    const definition: ReportDefinition = {
      ...grouped,
      measures: [...(grouped.type === 'grouped' ? grouped.measures : []), { field: 'margin', aggregation: 'sum', alias: 'margin_total' }],
    }
    const columns = snapshotColumns(definition, source)
    expect(columns.map((column) => [column.fieldKey, column.role])).toEqual([
      ['stage', 'dimension'],
      ['pipeline', 'measure'],
      ['deals', 'measure'],
      ['margin_total', 'measure'],
    ])
    expect(columns.find((column) => column.fieldKey === 'margin_total')?.acl).toEqual(['customers.deals.margin'])
    const dataset = buildSnapshotDataset({ snapshotId: SNAPSHOT_ID, name: 'Pipeline', definition, sourceDataset: source })
    expect(dataset.id).toBe(snapshotDatasetId(SNAPSHOT_ID))
    expect(dataset.requiredFeatures).toEqual(['customers.deals.view'])
    expect(dataset.rowScope).toBe('organization')
    expect(dataset.fields[0]).toMatchObject({ key: 'snapshot_at', kind: 'datetime' })
    expect(dataset.fieldAcl).toEqual({ margin_total: ['customers.deals.margin'] })
  })

  test('fk group keys become text fields', () => {
    const definition: ReportDefinition = { ...grouped, groupBy: ['owner_id'], fields: ['owner_id', 'value'] } as ReportDefinition
    const dataset = buildSnapshotDataset({ snapshotId: SNAPSHOT_ID, name: 'By owner', definition, sourceDataset: source })
    expect(dataset.fields.find((field) => field.key === 'owner_id')?.kind).toBe('text')
  })

  test('capture keeps innermost groups only, resolves fk labels and caps rows', () => {
    const definition: ReportDefinition = { ...grouped, groupBy: ['owner_id'], fields: ['owner_id', 'value'] } as ReportDefinition
    const columns = snapshotColumns(definition, source)
    const result = {
      rows: [
        { owner_id: 'u1', pipeline: 10, deals: 1, _level: 0 },
        { owner_id: 'u2', pipeline: 20, deals: 2, _level: 0 },
        { owner_id: null, pipeline: 5, deals: 1, _other: true },
        { owner_id: null, pipeline: 35, deals: 4, _level: -1 },
      ],
      meta: { duration_ms: 1, truncated: false, cap: 100, fields: [], columns: [], fkLabels: { u1: 'Alice' } },
    }
    expect(captureRowsFromResult(result, columns, 10)).toEqual({
      rows: [
        { owner_id: 'Alice', pipeline: 10, deals: 1 },
        { owner_id: 'u2', pipeline: 20, deals: 2 },
      ],
      truncated: false,
    })
    expect(captureRowsFromResult(result, columns, 1)).toEqual({ rows: [{ owner_id: 'Alice', pipeline: 10, deals: 1 }], truncated: true })
  })
})

describe('snapshot policy and validators', () => {
  test('refuses non-aggregated reports, snapshots of snapshots and the org cap', () => {
    expect(evaluateSnapshotPolicy({ datasetId: 'customers.deals', definitionJson: grouped }, 0, 50)).toBeNull()
    expect(evaluateSnapshotPolicy({ datasetId: 'customers.deals', definitionJson: { type: 'flat_list', fields: ['id'], filters: [], sort: [] } }, 0, 50)).toBe('report_not_snapshotable')
    expect(evaluateSnapshotPolicy({ datasetId: snapshotDatasetId(SNAPSHOT_ID), definitionJson: grouped }, 0, 50)).toBe('snapshot_of_snapshot')
    expect(evaluateSnapshotPolicy({ datasetId: 'customers.deals', definitionJson: grouped }, 50, 50)).toBe('snapshot_limit_reached')
  })

  test('validators bound retention and accept captureNow', () => {
    const base = { reportId: SNAPSHOT_ID, name: 'Weekly pipeline', cadence: 'weekly:mon@09:00', timezone: 'UTC' }
    expect(snapshotCreateSchema.safeParse(base).success).toBe(true)
    expect(snapshotCreateSchema.safeParse({ ...base, retentionDays: 0 }).success).toBe(false)
    expect(snapshotCreateSchema.safeParse({ ...base, retentionDays: 4000 }).success).toBe(false)
    expect(snapshotUpdateSchema.safeParse({ id: SNAPSHOT_ID, captureNow: true }).success).toBe(true)
  })
})

const snapshotDataset = buildSnapshotDataset({ snapshotId: SNAPSHOT_ID, name: 'Pipeline', definition: grouped, sourceDataset: source })

const STORED = [
  { snapshot_at: '2026-11-02T09:00:00.000Z', stage: 'open', pipeline: 100, deals: 2 },
  { snapshot_at: '2026-11-02T09:00:00.000Z', stage: 'won', pipeline: 50, deals: 1 },
  { snapshot_at: '2026-11-09T09:00:00.000Z', stage: 'open', pipeline: 140, deals: 3 },
  { snapshot_at: '2026-11-09T09:00:00.000Z', stage: 'won', pipeline: 80, deals: 2 },
  { snapshot_at: '2026-11-16T09:00:00.000Z', stage: 'open', pipeline: 90, deals: 2 },
]

function request(overrides: Partial<AggregateRequest> = {}): AggregateRequest {
  return {
    dataset: snapshotDataset,
    tenantId: 't1',
    organizationId: 'o1',
    userFeatures: ['*'],
    filters: [],
    dimensions: [{ field: 'snapshot_at', alias: 'snapshot_at', granularity: 'week' }],
    measures: [{ field: 'pipeline', fn: 'sum', alias: 'pipeline' }],
    timezone: 'UTC',
    timeoutMs: 1000,
    ...overrides,
  } as AggregateRequest
}

describe('in-memory snapshot engine', () => {
  test('date buckets start weeks on Monday', () => {
    expect(dateBucket('2026-11-04T10:00:00Z', 'week', 'UTC')).toBe('2026-11-02')
    expect(dateBucket('2026-11-04', 'month', 'UTC')).toBe('2026-11-01')
    expect(dateBucket('2026-11-04', 'quarter', 'UTC')).toBe('2026-10-01')
    expect(dateBucket('2026-11-04', 'year', 'UTC')).toBe('2026-01-01')
    expect(dateBucket(null, 'day', 'UTC')).toBeNull()
  })

  test('literal filters and OR groups', () => {
    const kindOf = () => 'text'
    const options = { now: new Date(), timezone: 'UTC', kindOf }
    expect(rowMatchesFilters(STORED[0], [{ kind: 'literal', field: 'stage', op: 'eq', value: 'open' }], options)).toBe(true)
    expect(rowMatchesFilters(STORED[1], [{ kind: 'literal', field: 'stage', op: 'eq', value: 'open' }], options)).toBe(false)
    expect(rowMatchesFilters(STORED[1], [{
      kind: 'group',
      op: 'or',
      children: [
        { kind: 'literal', field: 'stage', op: 'eq', value: 'open' },
        { kind: 'literal', field: 'stage', op: 'eq', value: 'won' },
      ],
    }], options)).toBe(true)
  })

  test('trend: sum per week with sort', () => {
    const out = aggregateSnapshotRows(STORED, request({ sort: [{ alias: 'snapshot_at', dir: 'asc' }] }))
    expect(out.rows).toEqual([
      { snapshot_at: '2026-11-02', pipeline: 150 },
      { snapshot_at: '2026-11-09', pipeline: 220 },
      { snapshot_at: '2026-11-16', pipeline: 90 },
    ])
    expect(out.groupCount).toBe(3)
  })

  test('filters, having, limit and rollup', () => {
    const out = aggregateSnapshotRows(STORED, request({
      filters: [{ kind: 'literal', field: 'stage', op: 'eq', value: 'open' }],
      having: [{ kind: 'literal', field: 'pipeline', op: 'gte', value: 100 }],
      sort: [{ alias: 'pipeline', dir: 'desc' }],
      limit: 1,
    }))
    expect(out.rows).toEqual([{ snapshot_at: '2026-11-09', pipeline: 140 }])
    expect(out.truncatedGroups).toBe(true)
    const rolled = aggregateSnapshotRows(STORED, request({
      dimensions: [{ field: 'stage', alias: 'stage' }, { field: 'snapshot_at', alias: 'snapshot_at', granularity: 'week' }],
      rollup: true,
    }))
    expect(rolled.rows.find((row) => row._level === -1)).toMatchObject({ pipeline: 460, stage: null })
    expect(rolled.rows.filter((row) => row._level === 1).map((row) => [row.stage, row.pipeline])).toEqual(expect.arrayContaining([['open', 330], ['won', 130]]))
  })

  describe('rollup matches the SQL engine', () => {
    const dims = [{ field: 'stage', alias: 'stage' }, { field: 'snapshot_at', alias: 'snapshot_at', granularity: 'week' as const }]
    const view = (rows: Array<Record<string, unknown>>) => rows.map((row) => [row._level, row.stage, row.snapshot_at, row.pipeline])

    test('totals cover every row when the limit cuts detail rows', () => {
      const out = aggregateSnapshotRows(STORED, request({ dimensions: dims, rollup: true, limit: 2 }))
      expect(view(out.rows)).toEqual([
        [0, 'open', '2026-11-02', 100],
        [0, 'open', '2026-11-09', 140],
        [1, 'open', null, 330],
        [-1, null, null, 460],
      ])
      expect(out.truncatedGroups).toBe(true)
      expect(out.groupCount).toBe(5)
    })

    test('a subtotal follows its groups and a sort sets the key direction', () => {
      const out = aggregateSnapshotRows(STORED, request({ dimensions: dims, rollup: true, sort: [{ alias: 'stage', dir: 'desc' }] }))
      expect(view(out.rows)).toEqual([
        [0, 'won', '2026-11-02', 50],
        [0, 'won', '2026-11-09', 80],
        [1, 'won', null, 130],
        [0, 'open', '2026-11-02', 100],
        [0, 'open', '2026-11-09', 140],
        [0, 'open', '2026-11-16', 90],
        [1, 'open', null, 330],
        [-1, null, null, 460],
      ])
      expect(out.truncatedGroups).toBe(false)
    })

    test('having filters rows but totals still aggregate every row', () => {
      const out = aggregateSnapshotRows(STORED, request({
        dimensions: dims,
        rollup: true,
        having: [{ kind: 'literal', field: 'pipeline', op: 'gte', value: 100 }],
      }))
      expect(view(out.rows)).toEqual([
        [0, 'open', '2026-11-02', 100],
        [0, 'open', '2026-11-09', 140],
        [1, 'open', null, 330],
        [-1, null, null, 460],
      ])
    })
  })

  test('summary without dimensions', () => {
    const out = aggregateSnapshotRows(STORED, request({ dimensions: [], measures: [{ field: 'deals', fn: 'max', alias: 'peak' }] }))
    expect(out.rows).toEqual([{ peak: 3 }])
  })

  test('refuses buckets, formulas, cross filters and the Other bucket', () => {
    expect(() => aggregateSnapshotRows(STORED, request({ otherBucket: true }))).toThrow(DatasetNotAggregatableError)
    expect(() => aggregateSnapshotRows(STORED, request({ crossFilters: [{} as never] }))).toThrow(DatasetNotAggregatableError)
    expect(() => aggregateSnapshotRows(STORED, request({ computed: { buckets: [{} as never] } as never }))).toThrow(DatasetNotAggregatableError)
  })

  test('flat list filters, sorts (default newest first) and pages', () => {
    const page = listSnapshotRows(STORED, {
      dataset: snapshotDataset,
      fields: ['snapshot_at', 'stage', 'pipeline'],
      filters: [{ kind: 'literal', field: 'stage', op: 'eq', value: 'open' }],
      sort: [],
      timezone: 'UTC',
      pageSize: 2,
      offset: 0,
    })
    expect(page.total).toBe(3)
    expect(page.rows).toEqual([
      { snapshot_at: '2026-11-16T09:00:00.000Z', stage: 'open', pipeline: 90 },
      { snapshot_at: '2026-11-09T09:00:00.000Z', stage: 'open', pipeline: 140 },
    ])
  })
})

describe('executeReport over a snapshot dataset', () => {
  const engine = { query: jest.fn() } as unknown as QueryEngine
  beforeEach(() => {
    __setSnapshotRowSource(async (snapshotId, scope) => {
      expect(snapshotId).toBe(SNAPSHOT_ID)
      expect(scope).toEqual({ tenantId: 't1', organizationId: 'o1' })
      return STORED.map((row) => ({ ...row }))
    })
  })
  afterEach(() => __setSnapshotRowSource(null))

  test('grouped trend report never hits the query engine', async () => {
    const definition: ReportDefinition = {
      type: 'grouped',
      fields: ['snapshot_at', 'pipeline'],
      groupBy: ['snapshot_at'],
      granularity: { snapshot_at: 'week' },
      measures: [{ field: 'pipeline', aggregation: 'sum', alias: 'total' }],
      filters: [],
      sort: [{ field: 'snapshot_at', dir: 'asc' }],
    }
    const out = await executeReport(engine, {
      dataset: snapshotDataset,
      definition,
      userFeatures: new Set(['*']),
      tenantId: 't1',
      organizationId: 'o1',
      aggregateDeps: memoryDeps([]),
    })
    expect(out.rows.map((row) => [row.snapshot_at, row.total])).toEqual([
      ['2026-11-02', 150],
      ['2026-11-09', 220],
      ['2026-11-16', 90],
    ])
    expect((engine.query as jest.Mock)).not.toHaveBeenCalled()
  })

  test('flat list reads stored rows', async () => {
    const out = await executeReport(engine, {
      dataset: snapshotDataset,
      definition: { type: 'flat_list', fields: ['stage', 'pipeline'], filters: [], sort: [{ field: 'pipeline', dir: 'desc' }] },
      userFeatures: new Set(['*']),
      tenantId: 't1',
      organizationId: 'o1',
      aggregateDeps: memoryDeps([]),
    })
    expect(out.total).toBe(5)
    expect(out.rows[0]).toEqual({ stage: 'open', pipeline: 140 })
  })
})
