import { defineDataset, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryOptions, QueryResult } from '@open-mercato/shared/lib/query/types'
import {
  coerceParameterFilterOp,
  compatibleParameterKinds,
  compatibleParameters,
  countParameterFilters,
  defaultParameterFilter,
  parameterFilterOps,
  parameterValueSource,
  removeParameterFilters,
  renameParameterFilters,
  undeclaredParameterKeys,
} from '../backend/reports/[id]/components/parameter-filters'
import { parameterChoices, parameterDisplayLabel, parameterKeysLabel } from '../lib/parameter-labels'
import { planRecordColumns, recordHrefFor } from '../lib/record-links'
import { completedExecutionResult, pollExecution, readExecutionResultPage } from '../widgets/run-result'
import { findFkLabelSource, pickSourceLabel, resolveFkLabels } from '../lib/fk-labels'
import { recordsDefinition } from '../lib/authoring'
import { __setDatasetSource } from '../lib/datasets-registry'

const known: Record<string, string> = { 'reports.params.minValue': 'Minimum value (translated)' }
const translate = (key: string, fallback: string) => known[key] ?? fallback

describe('parameter filters (builder)', () => {
  const params = [
    { key: 'min_value', kind: 'number' },
    { key: 'owner', kind: 'fk' },
    { key: 'period', kind: 'date_range' },
    { key: 'day', kind: 'date' },
  ]

  test('only parameters whose kind fits the field are offered', () => {
    expect(compatibleParameterKinds('money')).toEqual(['number'])
    expect(compatibleParameters('money', params).map((p) => p.key)).toEqual(['min_value'])
    expect(compatibleParameters('fk', params).map((p) => p.key)).toEqual(['owner'])
    expect(compatibleParameters('datetime', params).map((p) => p.key)).toEqual(['period', 'day'])
    expect(compatibleParameters('boolean', params)).toEqual([])
  })

  test('operators exclude value-less and list operators; a date range binds between', () => {
    expect(parameterFilterOps('money', 'number')).toEqual(['eq', 'ne', 'gt', 'gte', 'lt', 'lte'])
    expect(parameterFilterOps('datetime', 'date_range')).toEqual(['between'])
    expect(parameterFilterOps('text', 'string')).toEqual(['eq', 'ne', 'contains', 'starts_with', 'ends_with'])
    for (const kind of ['money', 'text', 'fk', 'date', 'boolean', 'enum']) {
      for (const op of parameterFilterOps(kind)) expect(['is_null', 'is_not_null', 'in', 'nin']).not.toContain(op)
    }
    expect(coerceParameterFilterOp('gte', 'money', 'number')).toBe('gte')
    expect(coerceParameterFilterOp('gte', 'datetime', 'date_range')).toBe('between')
  })

  test('a new parameter filter binds the first compatible parameter, or none', () => {
    expect(defaultParameterFilter({ key: 'value_amount', kind: 'money' }, params)).toEqual({
      kind: 'parameter', field: 'value_amount', op: 'eq', parameter: 'min_value',
    })
    expect(defaultParameterFilter({ key: 'is_active', kind: 'boolean' }, params)).toBeNull()
  })

  test('rename and removal keep filters consistent; undeclared bindings are reported', () => {
    const filters = [
      { kind: 'literal', field: 'source', op: 'eq', value: 'x' },
      { kind: 'parameter', field: 'value_amount', op: 'gte', parameter: 'min_value' },
      { kind: 'parameter', field: 'probability', op: 'gte', parameter: 'min_value' },
    ]
    expect(countParameterFilters(filters, 'min_value')).toBe(2)
    expect(removeParameterFilters(filters, 'min_value')).toEqual([filters[0]])
    expect(renameParameterFilters(filters, 'min_value', 'floor').filter((f) => f.kind === 'parameter').map((f) => f.parameter)).toEqual(['floor', 'floor'])
    expect(undeclaredParameterKeys(filters, [{ key: 'min_value' }])).toEqual([])
    expect(undeclaredParameterKeys(filters, [])).toEqual(['min_value'])
  })

  test('an fk parameter reads its choices from the base field it filters', () => {
    const filters = [
      { kind: 'parameter', field: 'join.owner_id', op: 'eq', parameter: 'owner' },
      { kind: 'parameter', field: 'owner_user_id', op: 'eq', parameter: 'owner' },
    ]
    expect(parameterValueSource('owner', filters, 'customers.deals')).toEqual({ datasetId: 'customers.deals', field: 'owner_user_id' })
    expect(parameterValueSource('other', filters, 'customers.deals')).toBeNull()
    expect(parameterValueSource('owner', filters, null)).toBeNull()
  })
})

describe('parameter labels', () => {
  test('a known key translates, a typed label shows as typed, no label shows the key', () => {
    expect(parameterDisplayLabel({ key: 'min_value', labelKey: 'reports.params.minValue' }, translate)).toBe('Minimum value (translated)')
    expect(parameterDisplayLabel({ key: 'min_value', labelKey: 'Minimum value' }, translate)).toBe('Minimum value')
    expect(parameterDisplayLabel({ key: 'min_value', labelKey: '  ' }, translate)).toBe('min_value')
    expect(parameterDisplayLabel({ key: 'min_value' }, translate)).toBe('min_value')
  })

  test('run error key lists become label lists', () => {
    const params = [{ key: 'min_value', labelKey: 'Minimum value' }, { key: 'owner' }]
    expect(parameterKeysLabel('min_value, owner, ghost', params, translate)).toBe('Minimum value, owner, ghost')
    expect(parameterKeysLabel(null, params, translate)).toBe('')
  })

  test('value choices carry labels and always include the current value', () => {
    const items = [{ value: 'u1', label: 'Ann Manager' }, { value: 'u2', label: null }, { value: null, label: '(empty)' }, { value: 'u1', label: 'dup' }]
    expect(parameterChoices(items, 'u1')).toEqual([{ value: 'u1', label: 'Ann Manager' }, { value: 'u2', label: 'u2' }])
    expect(parameterChoices(items, 'u9', 'Loading…').at(-1)).toEqual({ value: 'u9', label: 'Loading…' })
    expect(parameterChoices([], 'u9').at(-1)).toEqual({ value: 'u9', label: 'u9' })
    expect(parameterChoices([], undefined)).toEqual([])
  })
})

describe('record links', () => {
  test('a row links to its record when the dataset has a record page and the row an id', () => {
    expect(recordHrefFor('/backend/customers/deals/{id}', { id: 'a b' })).toBe('/backend/customers/deals/a%20b')
    expect(recordHrefFor('/backend/customers/deals/{id}', { title: 'x' })).toBeNull()
    expect(recordHrefFor(null, { id: '1' })).toBeNull()
  })

  test('the records list hides the raw id and links from the title column', () => {
    const kinds: Record<string, string> = { status: 'enum', value_amount: 'money', id: 'id', title: 'text' }
    const kindOf = (key: string) => kinds[key]
    const keys = ['status', 'value_amount', 'id', 'title']
    expect(planRecordColumns(keys, { recordHref: '/r/{id}', hideId: true, kindOf })).toEqual({ keys: ['status', 'value_amount', 'title'], linkKey: 'title' })
    // A flat list where the author selected the id keeps it.
    expect(planRecordColumns(keys, { recordHref: '/r/{id}', hideId: false, kindOf })).toEqual({ keys, linkKey: 'title' })
    // No text column: the first shown column links.
    expect(planRecordColumns(['status', 'id'], { recordHref: '/r/{id}', hideId: true, kindOf }).linkKey).toBe('status')
    // Rows without an id, or datasets without a record page, do not link.
    expect(planRecordColumns(['status', 'title'], { recordHref: '/r/{id}', hideId: true, kindOf }).linkKey).toBeNull()
    expect(planRecordColumns(keys, { recordHref: null, hideId: true, kindOf }).linkKey).toBeNull()
  })

  test('"Show records" carries the row id when the dataset has a record page', () => {
    const base = {
      id: 'customers.deals',
      moduleId: 'customers',
      labelKey: 'x',
      entityType: 'customers:customer_deal',
      fields: [
        { key: 'title', labelKey: 'x', kind: 'text' },
        { key: 'status', labelKey: 'x', kind: 'enum' },
        { key: 'value_amount', labelKey: 'x', kind: 'money' },
        { key: 'a', labelKey: 'x', kind: 'text' },
        { key: 'b', labelKey: 'x', kind: 'text' },
        { key: 'c', labelKey: 'x', kind: 'text' },
        { key: 'id', labelKey: 'x', kind: 'id' },
      ],
    } as Dataset
    const definition = { type: 'grouped', fields: [], groupBy: ['status'], measures: [{ field: 'value_amount', aggregation: 'sum' }], filters: [], sort: [] } as never
    expect(recordsDefinition(definition, { ...base, recordHref: '/backend/customers/deals/{id}' }).fields).toEqual(['status', 'value_amount', 'id', 'title', 'a', 'b'])
    expect(recordsDefinition(definition, base).fields).toEqual(['status', 'value_amount', 'title', 'a', 'b', 'c'])
  })
})

describe('background run keeps the result meta', () => {
  test('pollExecution returns the meta fetchResult read with the rows', async () => {
    const meta = { columns: [{ key: 'sum_value_amount', kind: 'money', currencyField: 'value_currency' }], fkLabels: { u1: 'Ann' } }
    const result = await pollExecution('e1', {
      fetchStatus: async () => ({ ok: true, body: { status: 'completed', rowCount: 1 } }),
      fetchResult: async () => readExecutionResultPage({ rows: [{ sum_value_amount: 1234.5 }], meta }),
      sleep: async () => undefined,
      isCancelled: () => false,
    })
    expect(result).toEqual({ status: 'completed', rows: [{ sum_value_amount: 1234.5 }], rowCount: 1, meta })
    if (result.status !== 'completed') throw new Error('expected completed')
    expect(completedExecutionResult(result)).toEqual({ mode: 'sync', rows: [{ sum_value_amount: 1234.5 }], total: 1, meta })
  })

  test('rows alone still work, and an unusable page is ignored', () => {
    expect(readExecutionResultPage({ rows: [{ a: 1 }] })).toEqual({ rows: [{ a: 1 }] })
    expect(readExecutionResultPage({})).toBeNull()
    expect(readExecutionResultPage(null)).toBeNull()
    expect(completedExecutionResult({ rows: [{ a: 1 }, { a: 2 }], rowCount: null })).toEqual({ mode: 'sync', rows: [{ a: 1 }, { a: 2 }], total: 2 })
  })
})

describe('fk label source (owner user ids)', () => {
  const deals: Dataset = defineDataset({
    id: 'customers.deals',
    moduleId: 'customers',
    labelKey: 'x',
    entityType: 'customers:customer_deal',
    fields: [
      { key: 'id', labelKey: 'x', kind: 'id' },
      { key: 'owner_user_id', labelKey: 'x', kind: 'fk', labelSource: { entityType: 'auth:user', valueField: 'id', labelField: 'name', fallbackLabelField: 'email' } } as never,
      { key: 'raw_fk', labelKey: 'x', kind: 'fk' },
    ],
  })

  beforeEach(() => {
    __setDatasetSource({ list: () => [deals], get: (id: string) => (id === deals.id ? deals : undefined), ids: () => [deals.id] })
  })
  afterEach(() => __setDatasetSource(null))

  test('finds the source only on fk fields that declare one', () => {
    expect(findFkLabelSource(deals, 'owner_user_id')?.entityType).toBe('auth:user')
    expect(findFkLabelSource(deals, 'raw_fk')).toBeNull()
    expect(findFkLabelSource(deals, 'id')).toBeNull()
  })

  test('the label falls back to the fallback field', () => {
    const source = { entityType: 'auth:user', valueField: 'id', labelField: 'name', fallbackLabelField: 'email' }
    expect(pickSourceLabel({ name: 'Ann', email: 'ann@x' }, source)).toBe('Ann')
    expect(pickSourceLabel({ name: ' ', email: 'ann@x' }, source)).toBe('ann@x')
    expect(pickSourceLabel({}, source)).toBeNull()
  })

  test('resolveFkLabels looks the ids up once per source, in the caller scope', async () => {
    const calls: Array<{ entity: string; opts?: QueryOptions }> = []
    const engine: QueryEngine = {
      async query(entity, opts) {
        calls.push({ entity, opts })
        return { items: [{ id: 'u1', name: null, email: 'ann@example.com' }, { id: 'u2', name: 'Bob', email: 'bob@example.com' }], page: 1, pageSize: 100, total: 2 } as QueryResult
      },
    } as QueryEngine
    const labels = await resolveFkLabels(engine, {
      dataset: deals,
      columns: [{ key: 'owner_user_id', kind: 'fk' }] as never,
      rows: [{ owner_user_id: 'u1' }, { owner_user_id: 'u2' }, { owner_user_id: 'u1' }],
      userFeatures: new Set(['customers.deals.view']),
      tenantId: 't1',
      organizationId: 'o1',
    })
    expect(labels).toEqual({ u1: 'ann@example.com', u2: 'Bob' })
    expect(calls).toHaveLength(1)
    expect(calls[0].entity).toBe('auth:user')
    expect(calls[0].opts).toMatchObject({ tenantId: 't1', organizationId: 'o1', filters: [{ field: 'id', op: 'in', value: ['u1', 'u2'] }] })
  })
})
