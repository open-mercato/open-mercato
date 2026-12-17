import { collectFkValues, findLabelJoin, resolveFkLabels } from '../lib/fk-labels'
import { __setDatasetSource } from '../lib/datasets-registry'
import { defineDataset, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryOptions, QueryResult } from '@open-mercato/shared/lib/query/types'

const orders: Dataset = defineDataset({
  id: 'sales.orders',
  moduleId: 'sales',
  labelKey: 'x',
  entityType: 'sales:sales_order',
  joins: [{ id: 'customer', dataset: 'customers.entities', on: { local: 'customer_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'display_name' }],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'customer_id', labelKey: 'x', kind: 'fk', joinTo: 'customer' },
    { key: 'raw_fk', labelKey: 'x', kind: 'fk' },
  ],
})

const customers: Dataset = defineDataset({
  id: 'customers.entities',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_entity',
  requiredFeatures: ['customers.view'],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'display_name', labelKey: 'x', kind: 'text' },
  ],
})

function engine(): { engine: QueryEngine; calls: Array<{ entity: string; opts?: QueryOptions }> } {
  const calls: Array<{ entity: string; opts?: QueryOptions }> = []
  return {
    calls,
    engine: {
      async query(entity, opts) {
        calls.push({ entity, opts })
        const ids = (opts?.filters as Array<{ value: string[] }> | undefined)?.[0]?.value ?? []
        return { items: ids.map((id) => ({ id, display_name: `Name ${id}` })), page: 1, pageSize: 100, total: ids.length } as QueryResult
      },
    },
  }
}

const columns = [
  { key: 'customer_id', kind: 'fk' },
  { key: 'raw_fk', kind: 'fk' },
] as never

describe('F-A11 — fk labels', () => {
  beforeEach(() => {
    const all = [orders, customers]
    __setDatasetSource({ list: () => all, get: (id: string) => all.find((d) => d.id === id), ids: () => all.map((d) => d.id) })
  })
  afterEach(() => __setDatasetSource(null))

  test('finds the label join only for fk fields with a labelled join', () => {
    expect(findLabelJoin(orders, 'customer_id')?.labelField).toBe('display_name')
    expect(findLabelJoin(orders, 'raw_fk')).toBeNull()
    expect(findLabelJoin(orders, 'id')).toBeNull()
  })

  test('collects distinct non-empty values', () => {
    expect(collectFkValues([{ a: 'x' }, { a: 'x' }, { a: '' }, { a: null }, { a: 'y' }], ['a'])).toEqual(['x', 'y'])
  })

  test('one scoped, batched lookup over the returned values only', async () => {
    const { engine: qe, calls } = engine()
    const labels = await resolveFkLabels(qe, {
      dataset: orders,
      columns,
      rows: [{ customer_id: 'c1', raw_fk: 'r1' }, { customer_id: 'c2' }, { customer_id: 'c1' }],
      userFeatures: new Set(['customers.view']),
      userId: 'u1',
      tenantId: 't1',
      organizationId: 'o1',
    })
    expect(labels).toEqual({ c1: 'Name c1', c2: 'Name c2' })
    expect(calls).toHaveLength(1)
    expect(calls[0].entity).toBe('customers:customer_entity')
    expect(calls[0].opts).toMatchObject({
      tenantId: 't1',
      organizationId: 'o1',
      fields: ['id', 'display_name'],
      filters: [{ field: 'id', op: 'in', value: ['c1', 'c2'] }],
      extensions: { userId: 'u1', userFeatures: ['customers.view'] },
    })
  })

  test('targets the viewer cannot see keep raw ids', async () => {
    const { engine: qe, calls } = engine()
    const labels = await resolveFkLabels(qe, {
      dataset: orders,
      columns,
      rows: [{ customer_id: 'c1' }],
      userFeatures: new Set(['sales.view']),
      tenantId: 't1',
      organizationId: 'o1',
    })
    expect(labels).toEqual({})
    expect(calls).toHaveLength(0)
  })
})
