import { executeFlatList, executeReport } from '../lib/execute'
import { memoryDeps } from './support/memory-aggregate'

jest.mock('../lib/sql/aggregate', () => {
  const actual = jest.requireActual('../lib/sql/aggregate')
  const memory = jest.requireActual('./support/memory-aggregate')
  return { ...actual, runAggregate: memory.memoryRunAggregate }
})
import { FieldAclDeniedError, validateDefinitionAgainstAcl } from '../lib/field-redact'
import { AuthoringError, assertAuthoringValid } from '../lib/authoring'
import { classifyRunError } from '../lib/run-errors'
import { pruneConditionalFormats } from '../lib/conditional-format'
import { reportDefinitionSchema } from '../data/validators'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryResult } from '@open-mercato/shared/lib/query/types'

const dataset: Dataset = defineDataset({
  id: 'customers.people',
  moduleId: 'customers',
  labelKey: 'customers.reports.datasets.people.label',
  entityType: 'customers:person',
  fields: [
    { key: 'id', labelKey: 'customers.fields.id', kind: 'id' },
    { key: 'email', labelKey: 'customers.fields.email', kind: 'text' },
    { key: 'status', labelKey: 'customers.fields.status', kind: 'enum' },
    { key: 'amount', labelKey: 'customers.fields.amount', kind: 'float' },
  ],
  fieldAcl: { email: ['customers.view_pii'] },
})

const employee = new Set(['customers.view'])

function engineReturning(items: Record<string, unknown>[]): QueryEngine {
  return {
    async query() {
      return { items, page: 1, pageSize: 100, total: items.length } as QueryResult
    },
  }
}

const shadowing: ReportDefinition = {
  type: 'flat_list',
  fields: ['id', 'email'],
  filters: [],
  sort: [],
  formulas: [{ alias: 'email', expr: '1', kind: 'number' }],
}

describe('BUILDER-01: a computed alias never exposes a field hidden by field ACL', () => {
  test('the field ACL checks a computed alias as the dataset field it shadows', () => {
    expect(() => validateDefinitionAgainstAcl(shadowing, dataset, employee)).toThrow(FieldAclDeniedError)
    const bucket: ReportDefinition = {
      type: 'flat_list',
      fields: ['id', 'email'],
      filters: [],
      sort: [],
      buckets: [{ alias: 'email', field: 'status', kind: 'values', groups: [{ label: 'A', values: ['a'] }] }],
    }
    expect(() => validateDefinitionAgainstAcl(bucket, dataset, employee)).toThrow(FieldAclDeniedError)
  })

  test('a plain alias (not a dataset field) stays allowed', () => {
    const def: ReportDefinition = { ...shadowing, fields: ['id', 'one'], formulas: [{ alias: 'one', expr: '1', kind: 'number' }] }
    expect(() => validateDefinitionAgainstAcl(def, dataset, employee)).not.toThrow()
  })

  test('the executor runs the authoring checks: alias conflict answers 400, the hidden value is never read', async () => {
    const engine = engineReturning([{ id: 'p1', email: 'secret@example.com' }])
    const run = executeReport(engine, {
      dataset,
      definition: shadowing,
      userFeatures: employee,
      tenantId: 't1',
      organizationId: 'o1',
      aggregateDeps: memoryDeps([]),
    })
    await expect(run).rejects.toBeInstanceOf(AuthoringError)
    await expect(run).rejects.toMatchObject({ reason: 'alias_conflict' })
  })
})

describe('BUILDER-14: save, preview and run validate authoring the same way', () => {
  test('the executor rejects an unknown identifier in a summary formula (preview no longer shows null)', async () => {
    const def: ReportDefinition = {
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [],
      summaryFormulas: [{ alias: 'x', expr: 'nope * 2', kind: 'number' }],
    }
    await expect(
      executeReport(engineReturning([]), {
        dataset,
        definition: def,
        userFeatures: employee,
        tenantId: 't1',
        organizationId: 'o1',
        aggregateDeps: memoryDeps([{ id: 'a' }]),
      }),
    ).rejects.toMatchObject({ reason: 'unknown_identifier' })
  })

  test('the flat-list executor runs the same checks', async () => {
    const def: ReportDefinition = { type: 'flat_list', fields: ['id'], filters: [], sort: [], formulas: [{ alias: 'x', expr: 'nope + 1', kind: 'number' }] }
    await expect(
      executeFlatList(engineReturning([]), { dataset, definition: def, userFeatures: employee, tenantId: 't1', organizationId: 'o1' }),
    ).rejects.toBeInstanceOf(AuthoringError)
  })

  test('save rejects a NOT over an operator that cannot be inverted', () => {
    const parsed = reportDefinitionSchema.safeParse({
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [
        { kind: 'literal', field: 'status', op: 'eq', value: 'a' },
        { kind: 'literal', field: 'email', op: 'contains', value: 'U' },
      ],
      filterLogic: '1 AND NOT 2',
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) expect(parsed.error.issues[0].message).toMatch(/NOT cannot be applied/)
  })

  test('a NOT over an invertible operator still saves', () => {
    const parsed = reportDefinitionSchema.safeParse({
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [
        { kind: 'literal', field: 'status', op: 'eq', value: 'a' },
        { kind: 'literal', field: 'amount', op: 'gt', value: 1 },
      ],
      filterLogic: '1 AND NOT 2',
    })
    expect(parsed.success).toBe(true)
  })
})

describe('BUILDER-07: aggregation and filter value types are checked before SQL runs', () => {
  const deals: Dataset = defineDataset({
    id: 'customers.deals',
    moduleId: 'customers',
    labelKey: 'customers.reports.datasets.deals.label',
    entityType: 'customers:deal',
    fields: [
      { key: 'id', labelKey: 'id', kind: 'id' },
      { key: 'status', labelKey: 'status', kind: 'enum' },
      { key: 'probability', labelKey: 'probability', kind: 'integer' },
      { key: 'value_amount', labelKey: 'value', kind: 'money' },
      { key: 'expected_close_at', labelKey: 'close', kind: 'datetime', aggregations: ['min', 'max', 'count'] },
      { key: 'title', labelKey: 'title', kind: 'text', aggregations: ['count', 'count_distinct'] },
    ],
  })
  const grouped = (over: Partial<Extract<ReportDefinition, { type: 'grouped' }>>): ReportDefinition => ({
    type: 'grouped',
    fields: [],
    groupBy: ['status'],
    measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
    filters: [],
    sort: [],
    ...over,
  })
  const reasonOf = (definition: ReportDefinition): string | null => {
    try {
      assertAuthoringValid(definition, deals)
      return null
    } catch (err) {
      return err instanceof AuthoringError ? err.reason : 'other'
    }
  }

  test.each<[string, ReportDefinition, string | null]>([
    ['sum over an enum', grouped({ measures: [{ field: 'status', aggregation: 'sum', alias: 'v' }] }), 'field_not_aggregatable'],
    ['avg over a datetime', grouped({ measures: [{ field: 'expected_close_at', aggregation: 'avg', alias: 'v' }] }), 'field_not_aggregatable'],
    ['sum over an id', grouped({ measures: [{ field: 'id', aggregation: 'sum', alias: 'v' }] }), 'field_not_aggregatable'],
    ['undeclared aggregation', grouped({ measures: [{ field: 'title', aggregation: 'max', alias: 'v' }] }), 'field_not_aggregatable'],
    ['sum over money', grouped({ measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }] }), null],
    ['declared max over a datetime', grouped({ measures: [{ field: 'expected_close_at', aggregation: 'max', alias: 'v' }] }), null],
    ['count over anything', grouped({ measures: [{ field: 'status', aggregation: 'count', alias: 'v' }] }), null],
    ['sum over a number formula', grouped({ formulas: [{ alias: 'f', expr: 'probability * 2', kind: 'number' }], measures: [{ field: 'f', aggregation: 'sum', alias: 'v' }] }), null],
    ['sum over a text formula', grouped({ formulas: [{ alias: 'f', expr: 'status', kind: 'text' }], measures: [{ field: 'f', aggregation: 'sum', alias: 'v' }] }), 'field_not_aggregatable'],
    ['text compared to an integer', grouped({ filters: [{ kind: 'literal', field: 'probability', op: 'gt', value: 'abc' }] }), 'invalid_filter_value'],
    ['numeric string on an integer', grouped({ filters: [{ kind: 'literal', field: 'probability', op: 'gt', value: '50' }] }), null],
    ['bad date', grouped({ filters: [{ kind: 'literal', field: 'expected_close_at', op: 'gt', value: 'not-a-date' }] }), 'invalid_filter_value'],
    ['ISO date', grouped({ filters: [{ kind: 'literal', field: 'expected_close_at', op: 'gt', value: '2026-01-01' }] }), null],
    ['in list with a bad entry', grouped({ filters: [{ kind: 'literal', field: 'probability', op: 'in', value: [1, 'x'] }] }), 'invalid_filter_value'],
    ['between without bounds', grouped({ filters: [{ kind: 'literal', field: 'probability', op: 'between', value: 5 }] }), 'invalid_filter_value'],
    ['nested group', grouped({ filters: [{ kind: 'group', op: 'or', children: [{ kind: 'literal', field: 'probability', op: 'eq', value: 'x' }] }] }), 'invalid_filter_value'],
    ['custom date range with garbage', grouped({ filters: [{ kind: 'date_range', field: 'expected_close_at', token: 'custom', from: 'garbage', to: 'x' }] }), 'invalid_filter_value'],
    ['ne null', grouped({ filters: [{ kind: 'literal', field: 'probability', op: 'ne', value: null }] }), null],
    ['having text on a count', grouped({ having: [{ kind: 'literal', field: 'n', op: 'gt', value: 'abc' }] }), 'invalid_filter_value'],
  ])('%s', (_label, definition, reason) => {
    expect(reasonOf(definition)).toBe(reason)
  })

  test('a Postgres data error at run time answers 400 definition_invalid, not 500', () => {
    expect(classifyRunError(Object.assign(new Error('invalid input syntax for type integer'), { code: '22P02' }))).toMatchObject({ error: { code: 'definition_invalid' } })
    expect(classifyRunError(Object.assign(new Error('wrapped'), { cause: { code: '42883' } }))).toMatchObject({ error: { code: 'definition_invalid' } })
    expect(classifyRunError(Object.assign(new Error('deadlock'), { code: '40P01' }))).toBeNull()
  })
})

describe('BUILDER-15: conditional formats are validated', () => {
  const flatWith = (conditionalFormats: unknown) =>
    reportDefinitionSchema.safeParse({ type: 'flat_list', fields: ['id', 'amount'], filters: [], sort: [], conditionalFormats })

  test.each<[string, unknown, boolean]>([
    ['unknown column', [{ column: 'nope', rules: [{ op: 'gt', value: 1, tone: 'success' }] }], false],
    ['between with a scalar', [{ column: 'amount', rules: [{ op: 'between', value: 5, tone: 'success' }] }], false],
    ['between without bounds', [{ column: 'amount', rules: [{ op: 'between', value: {}, tone: 'success' }] }], false],
    ['gt with an object', [{ column: 'amount', rules: [{ op: 'gt', value: { a: 1 }, tone: 'success' }] }], false],
    ['gt without a value', [{ column: 'amount', rules: [{ op: 'gt', tone: 'success' }] }], false],
    ['is_null with a value', [{ column: 'amount', rules: [{ op: 'is_null', value: 3, tone: 'success' }] }], false],
    ['valid comparison', [{ column: 'amount', rules: [{ op: 'gt', value: 1, tone: 'success' }] }], true],
    ['valid open-ended between', [{ column: 'amount', rules: [{ op: 'between', value: { from: 1 }, tone: 'warning' }] }], true],
    ['valid is_null', [{ column: 'amount', rules: [{ op: 'is_null', tone: 'error' }] }], true],
  ])('%s', (_label, formats, ok) => {
    expect(flatWith(formats).success).toBe(ok)
  })

  test('aggregated reports accept group keys, measure and summary aliases; pivots are not column-checked', () => {
    const grouped = reportDefinitionSchema.safeParse({
      type: 'grouped',
      fields: [],
      groupBy: ['status'],
      measures: [{ field: 'amount', aggregation: 'sum', alias: 'v' }, { field: 'id', aggregation: 'count' }],
      summaryFormulas: [{ alias: 'avg_v', expr: 'v / count_id', kind: 'number' }],
      filters: [],
      sort: [],
      conditionalFormats: ['status', 'v', 'count_id', 'avg_v'].map((column) => ({ column, rules: [{ op: 'is_not_null', tone: 'info' }] })),
    })
    expect(grouped.success).toBe(true)
    const pivot = reportDefinitionSchema.safeParse({
      type: 'pivot',
      rows: ['status'],
      cols: ['kind'],
      value: { field: 'id', aggregation: 'count', alias: 'n' },
      filters: [],
      conditionalFormats: [{ column: 'won', rules: [{ op: 'gt', value: 1, tone: 'success' }] }],
    })
    expect(pivot.success).toBe(true)
  })

  test('the builder drops formats of removed columns before preview and save', () => {
    const def = { type: 'flat_list', fields: ['id'], conditionalFormats: [{ column: 'amount', rules: [] }, { column: 'id', rules: [] }] }
    expect(pruneConditionalFormats(def).conditionalFormats).toEqual([{ column: 'id', rules: [] }])
    expect(pruneConditionalFormats({ type: 'flat_list', fields: ['id'], conditionalFormats: [{ column: 'x', rules: [] }] })).not.toHaveProperty('conditionalFormats')
  })
})
