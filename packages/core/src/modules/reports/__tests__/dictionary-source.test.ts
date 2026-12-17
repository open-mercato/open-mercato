/**
 * Spec 2026-12-12 #3 (D-2, D-3): enum labels and defined order from the
 * `dictionaries` module, the humanized fallback, and cache invalidation on
 * dictionary entry edits.
 */
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryOptions } from '@open-mercato/shared/lib/query/types'
import { createDictionarySourceReader } from '../lib/dictionary-source'
import { enumLabelKey, resolveEnumLabels } from '../lib/fk-labels'
import { resolveEnumOrders } from '../lib/enum-order'
import { datasetsAffectedByEvent } from '../lib/data-invalidation'
import { formatReportValue, humanizeEnumValue } from '../lib/format'
import { datasets as salesDatasets } from '../../sales/reports'

type Entry = { value: string; label: string; position: number }

const scope = { tenantId: 'tenant_1', organizationId: 'org_1', userId: 'user_1', userFeatures: new Set(['sales.orders.view']) }

const dataset = {
  id: 'sales.orders',
  entityType: 'sales:sales_order',
  fields: [
    {
      key: 'status',
      labelKey: 'status',
      kind: 'enum',
      labelSource: { kind: 'dictionary', dictionaryKey: 'sales.order_status' },
      orderSource: { kind: 'dictionary', dictionaryKey: 'sales.order_status' },
    },
    { key: 'order_number', labelKey: 'order_number', kind: 'text' },
  ],
} as unknown as Dataset

function engine(dictionaries: Record<string, { id: string; entries: Entry[] }>) {
  const query = jest.fn(async (entity: string, options: QueryOptions) => {
    const filters = (options.filters ?? []) as Array<{ field: string; op: string; value: unknown }>
    if (entity === 'dictionaries:dictionary') {
      const key = filters.find((filter) => filter.field === 'key')?.value
      const found = typeof key === 'string' ? dictionaries[key] : undefined
      return { items: found ? [{ id: found.id }] : [], total: found ? 1 : 0 }
    }
    const id = filters.find((filter) => filter.field === 'dictionary_id')?.value
    const values = filters.find((filter) => filter.field === 'value')?.value
    const dictionary = Object.values(dictionaries).find((entry) => entry.id === id)
    const items = (dictionary?.entries ?? []).filter((entry) => !Array.isArray(values) || values.includes(entry.value))
    return { items, total: items.length }
  })
  return { query, queryEngine: { query } as unknown as QueryEngine }
}

const orderStatus = {
  id: 'dict_1',
  entries: [
    { value: 'confirmed', label: 'Confirmed', position: 2 },
    { value: 'draft', label: 'Draft', position: 0 },
    { value: 'in_fulfillment', label: 'Being fulfilled', position: 2 },
    { value: 'approved', label: 'Approved', position: 1 },
  ],
}

describe('humanizeEnumValue', () => {
  test('lower snake case reads as a sentence', () => {
    expect(humanizeEnumValue('in_fulfillment')).toBe('In fulfillment')
    expect(humanizeEnumValue('draft')).toBe('Draft')
    expect(humanizeEnumValue('step_2_done')).toBe('Step 2 done')
  })

  test('other values pass through unchanged', () => {
    for (const raw of ['USD', 'PL-01', 'InProgress', 'in-progress', '_draft', 'draft_', 'a__b', '2nd_place', '', 'In fulfillment']) {
      expect(humanizeEnumValue(raw)).toBe(raw)
    }
  })

  test('enum formatting falls back to the humanized value, labels still win', () => {
    const column = { key: 'status', kind: 'enum' as const }
    expect(formatReportValue('in_fulfillment', column, { locale: 'en' })).toBe('In fulfillment')
    expect(formatReportValue('USD', column, { locale: 'en' })).toBe('USD')
    expect(formatReportValue('in_fulfillment', column, { locale: 'en', fkLabels: { [enumLabelKey('status', 'in_fulfillment')]: 'Packing' } })).toBe('Packing')
  })
})

describe('dictionary label source', () => {
  test('resolves the dictionary by key, then the returned values, in the run scope', async () => {
    const { query, queryEngine } = engine({ 'sales.order_status': orderStatus })
    const labels = await resolveEnumLabels(queryEngine, {
      dataset,
      columns: [{ key: 'status', kind: 'enum' }, { key: 'order_number', kind: 'text' }],
      rows: [{ status: 'draft' }, { status: 'in_fulfillment' }, { status: 'gone' }, { status: null }],
      ...scope,
    })
    expect(labels).toEqual({
      [enumLabelKey('status', 'draft')]: 'Draft',
      [enumLabelKey('status', 'in_fulfillment')]: 'Being fulfilled',
    })
    expect(query).toHaveBeenCalledTimes(2)
    expect(query).toHaveBeenNthCalledWith(1, 'dictionaries:dictionary', expect.objectContaining({
      filters: [{ field: 'key', op: 'eq', value: 'sales.order_status' }],
      tenantId: 'tenant_1',
      organizationId: 'org_1',
      extensions: { userId: 'user_1', userFeatures: ['sales.orders.view'] },
    }))
    expect(query).toHaveBeenNthCalledWith(2, 'dictionaries:dictionary_entry', expect.objectContaining({
      filters: [
        { field: 'dictionary_id', op: 'eq', value: 'dict_1' },
        { field: 'value', op: 'in', value: ['draft', 'in_fulfillment', 'gone'] },
      ],
      tenantId: 'tenant_1',
      organizationId: 'org_1',
    }))
    expect(formatReportValue('gone', { key: 'status', kind: 'enum' }, { locale: 'en', fkLabels: labels })).toBe('Gone')
  })

  test('a missing dictionary yields no labels and skips the entry lookup', async () => {
    const { query, queryEngine } = engine({})
    const labels = await resolveEnumLabels(queryEngine, {
      dataset,
      columns: [{ key: 'status', kind: 'enum' }],
      rows: [{ status: 'draft' }],
      ...scope,
    })
    expect(labels).toEqual({})
    expect(query).toHaveBeenCalledTimes(1)
  })

  test('never throws: a failed lookup yields no labels', async () => {
    const query = jest.fn(async () => { throw new Error('boom') })
    const labels = await resolveEnumLabels({ query } as unknown as QueryEngine, {
      dataset,
      columns: [{ key: 'status', kind: 'enum' }],
      rows: [{ status: 'draft' }],
      ...scope,
    })
    expect(labels).toEqual({})
  })
})

describe('dictionary order source', () => {
  test('orders by position, then label, as a value list', async () => {
    const { queryEngine } = engine({ 'sales.order_status': orderStatus })
    const orders = await resolveEnumOrders(queryEngine, dataset, ['status'], scope)
    expect(orders.get('status')).toEqual({ kind: 'value', values: ['draft', 'approved', 'in_fulfillment', 'confirmed'] })
  })

  test('a missing dictionary or a failing lookup leaves the field without an order', async () => {
    expect((await resolveEnumOrders(engine({}).queryEngine, dataset, ['status'], scope)).size).toBe(0)
    const failing = { query: jest.fn(async () => { throw new Error('boom') }) } as unknown as QueryEngine
    expect((await resolveEnumOrders(failing, dataset, ['status'], scope)).size).toBe(0)
  })

  test('a failing entry read falls back to the static options', async () => {
    const query = jest.fn(async (entity: string) => {
      if (entity === 'dictionaries:dictionary') return { items: [{ id: 'dict_1' }], total: 1 }
      throw new Error('boom')
    })
    const withOptions = {
      ...dataset,
      fields: [{ ...dataset.fields[0], options: ['draft', 'confirmed'] }],
    } as unknown as Dataset
    const orders = await resolveEnumOrders({ query } as unknown as QueryEngine, withOptions, ['status'], scope)
    expect(orders.get('status')).toEqual({ kind: 'value', values: ['draft', 'confirmed'] })
  })
})

describe('dictionary reader memo', () => {
  test('one run reads the dictionary once for labels and order', async () => {
    const { query, queryEngine } = engine({ 'sales.order_status': orderStatus })
    const reader = createDictionarySourceReader(queryEngine, scope)
    const orders = await resolveEnumOrders(queryEngine, dataset, ['status'], scope, reader)
    const labels = await resolveEnumLabels(queryEngine, {
      dataset,
      columns: [{ key: 'status', kind: 'enum' }],
      rows: [{ status: 'approved' }],
      ...scope,
    }, reader)
    expect(orders.get('status')).toEqual({ kind: 'value', values: ['draft', 'approved', 'in_fulfillment', 'confirmed'] })
    expect(labels).toEqual({ [enumLabelKey('status', 'approved')]: 'Approved' })
    expect(query.mock.calls.filter(([entity]) => entity === 'dictionaries:dictionary')).toHaveLength(1)
    expect(query.mock.calls.filter(([entity]) => entity === 'dictionaries:dictionary_entry')).toHaveLength(1)
  })

  test('fields sharing a dictionary resolve its id once', async () => {
    const { query, queryEngine } = engine({ 'sales.order_status': orderStatus })
    const reader = createDictionarySourceReader(queryEngine, scope)
    await reader.labels('sales.order_status', ['draft'])
    await reader.labels('sales.order_status', ['approved'])
    await reader.orderedValues('sales.order_status')
    expect(query.mock.calls.filter(([entity]) => entity === 'dictionaries:dictionary')).toHaveLength(1)
  })
})

describe('dictionary entry edits invalidate cached results', () => {
  test('dictionaries.entry.updated hits datasets with a dictionary source', () => {
    const plain = { id: 'catalog.products', entityType: 'catalog:catalog_product', fields: [{ key: 'name', labelKey: 'name', kind: 'text' }] } as unknown as Dataset
    const affected = datasetsAffectedByEvent('dictionaries.entry.updated', [dataset, plain]).map((entry) => entry.id)
    expect(affected).toEqual(['sales.orders'])
  })

  test('every sales dataset with a status field is affected', () => {
    const affected = datasetsAffectedByEvent('dictionaries.entry.updated', salesDatasets).map((entry) => entry.id)
    expect(affected).toEqual(expect.arrayContaining([
      'sales.orders', 'sales.order_lines', 'sales.quotes', 'sales.quote_lines', 'sales.invoices', 'sales.payments', 'sales.shipments',
    ]))
  })
})
