import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { buildAggregateStatement, type AggregatePlan, type ResolvedField } from '../lib/sql/build'
import { groupOrderRankKey, mapAggregateRows } from '../lib/sql/aggregate'
import { hasDefinedOrder, rankLookupsFromRows, resolveEnumOrders } from '../lib/enum-order'
import { datasetsAffectedByEvent } from '../lib/data-invalidation'
import { datasets as customerDatasets } from '../../customers/reports'

const db = new Kysely<Record<string, never>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const base = (column: string, kind: ResolvedField['kind'] = 'text'): ResolvedField => ({ ref: column, kind, source: 'base', column })

function plan(overrides: Partial<AggregatePlan> = {}): AggregatePlan {
  return {
    baseTable: 'customer_deals',
    entityType: 'customers:customer_deal',
    scope: { tenantId: 'tenant-1', organizationId: 'org-1', hasOrganization: true, hasDeletedAt: true },
    joins: [],
    usesCustomFields: false,
    filters: [],
    dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage' }],
    measures: [{ fn: 'count', alias: 'count' }],
    currencyChecks: [],
    rollup: false,
    having: [],
    sort: [],
    limit: 100,
    otherBucket: false,
    timezone: 'UTC',
    ...overrides,
  }
}

const compile = (value: AggregatePlan) => buildAggregateStatement(value).compile(db)

const valueOrder = { kind: 'value' as const, values: ['lead', 'qualified', 'won'] }
const fkOrder = { kind: 'foreignKey' as const, field: base('pipeline_stage_id', 'fk'), ids: ['stage-1', 'stage-2'] }

describe('defined enum order in the aggregate SQL', () => {
  test('value form ranks groups by their position in the bound list', () => {
    const { sql, parameters } = compile(plan({ dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: valueOrder }] }))
    expect(sql).toContain('array_position($3::text[], ("d0")::text) as "_o0"')
    expect(sql).toContain('order by "_o0" asc nulls last, "d0" asc nulls last')
    expect(parameters).toContainEqual(['lead', 'qualified', 'won'])
  })

  test('foreignKey form projects the fk and ranks each group by its earliest stage', () => {
    const { sql, parameters } = compile(plan({ dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: fkOrder }] }))
    expect(sql).toContain('"b"."pipeline_stage_id" as "o0"')
    expect(sql).toContain('min(array_position($3::text[], ("o0")::text)) as "_o0"')
    expect(sql).toContain('order by "_o0" asc nulls last')
    expect(parameters).toContainEqual(['stage-1', 'stage-2'])
  })

  test('scope predicates stay on the base table and come before the order list', () => {
    const { sql, parameters } = compile(plan({ dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: fkOrder }] }))
    expect(sql).toContain('"b"."tenant_id" = $1')
    expect(sql).toContain('"b"."organization_id" = $2')
    expect(parameters.slice(0, 2)).toEqual(['tenant-1', 'org-1'])
  })

  test('an explicit sort wins over the defined order', () => {
    const { sql } = compile(plan({
      dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: valueOrder }],
      sort: [{ alias: 'count', dir: 'desc' }],
    }))
    expect(sql).toContain('order by "m0" desc nulls last, "_o0" asc nulls last, "d0" asc nulls last')
    const byKey = compile(plan({
      dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: valueOrder }],
      sort: [{ alias: 'pipeline_stage', dir: 'desc' }],
    }))
    expect(byKey.sql).toContain('order by "d0" desc nulls last)')
  })

  test('dir defined sorts by the rank; without an order it sorts ascending', () => {
    const ordered = compile(plan({
      dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: valueOrder }],
      sort: [{ alias: 'pipeline_stage', dir: 'defined' }],
    }))
    expect(ordered.sql).toContain('order by "_o0" asc nulls last, "d0" asc nulls last')
    const plain = compile(plan({ sort: [{ alias: 'pipeline_stage', dir: 'defined' }] }))
    expect(plain.sql).toContain('order by "d0" asc nulls last')
    expect(plain.sql).not.toContain('_o0')
  })

  test('rollup keeps subtotals after their groups and orders groups by rank', () => {
    const { sql } = compile(plan({ rollup: true, dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: valueOrder }] }))
    expect(sql).toContain('"_g0" asc, "_o0" asc nulls last, "d0" asc nulls last')
  })

  test('the Other row carries no rank', () => {
    const { sql } = compile(plan({
      limit: 2,
      otherBucket: true,
      dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: valueOrder }],
    }))
    expect(sql).toContain('null::int as "_o0"')
  })

  test('rows expose the rank under the order key', () => {
    const value = plan({ dimensions: [{ field: base('pipeline_stage', 'enum'), alias: 'pipeline_stage', order: valueOrder }] })
    const out = mapAggregateRows(
      [{ d0: 'qualified', m0: '3', _g0: 0, _o0: 2, _rn: '1', _other: false }],
      { plan: value, moneyAliases: new Set(), countAliases: new Set(['count']) },
    )
    expect(out.rows[0]).toEqual({ pipeline_stage: 'qualified', count: 3, [groupOrderRankKey('pipeline_stage')]: 2 })
  })
})

const deals = {
  id: 'customers.deals',
  entityType: 'customers:customer_deal',
  labelKey: 'x',
  fields: [
    { key: 'pipeline_stage_id', labelKey: 'x', kind: 'fk' },
    {
      key: 'pipeline_stage',
      labelKey: 'x',
      kind: 'enum',
      options: ['static-b', 'static-a'],
      orderSource: { kind: 'foreignKey', field: 'pipeline_stage_id', entityType: 'customers:customer_pipeline_stage', orderField: 'position' },
    },
    {
      key: 'status',
      labelKey: 'x',
      kind: 'enum',
      orderSource: { kind: 'value', entityType: 'customers:customer_dictionary_entry', valueField: 'value', orderField: 'position', where: { kind: 'deal_status' } },
    },
    { key: 'closure_outcome', labelKey: 'x', kind: 'enum', options: ['won', 'lost'] },
    { key: 'title', labelKey: 'x', kind: 'text' },
  ],
} as unknown as Dataset

function queryEngineReturning(byEntity: Record<string, Record<string, unknown>[]>, fail: string[] = []) {
  const query = jest.fn(async (entityType: string) => {
    if (fail.includes(entityType)) throw new Error('denied')
    return { items: byEntity[entityType] ?? [], total: 0, page: 1, pageSize: 100 }
  })
  return { engine: { query } as unknown as QueryEngine, query }
}

const scope = { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1', userFeatures: new Set(['customers.deals.view']) }

describe('resolveEnumOrders', () => {
  test('reads the order source in the run scope (orderSource before options)', async () => {
    const { engine, query } = queryEngineReturning({
      'customers:customer_pipeline_stage': [{ id: 'stage-2', position: 0 }, { id: 'stage-1', position: 1 }],
      'customers:customer_dictionary_entry': [{ value: 'open', position: 0 }, { value: 'won', position: 1 }],
    })
    const orders = await resolveEnumOrders(engine, deals, ['pipeline_stage', 'status', 'closure_outcome', 'title'], scope)
    expect(orders.get('pipeline_stage')).toEqual({ kind: 'foreignKey', field: 'pipeline_stage_id', ids: ['stage-2', 'stage-1'] })
    expect(orders.get('status')).toEqual({ kind: 'value', values: ['open', 'won'] })
    expect(orders.get('closure_outcome')).toEqual({ kind: 'value', values: ['won', 'lost'] })
    expect(orders.has('title')).toBe(false)
    const [entityType, options] = query.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(entityType).toBe('customers:customer_pipeline_stage')
    expect(options).toMatchObject({
      fields: ['id', 'position'],
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      extensions: { userId: 'user-1', userFeatures: ['customers.deals.view'] },
    })
    const statusCall = query.mock.calls[1] as unknown as [string, Record<string, unknown>]
    expect(statusCall[1]).toMatchObject({ filters: [{ field: 'kind', op: 'eq', value: 'deal_status' }] })
  })

  test('falls back to the static options when the source cannot be read or is empty', async () => {
    const { engine } = queryEngineReturning({}, ['customers:customer_pipeline_stage'])
    const orders = await resolveEnumOrders(engine, deals, ['pipeline_stage', 'status'], scope)
    expect(orders.get('pipeline_stage')).toEqual({ kind: 'value', values: ['static-b', 'static-a'] })
    expect(orders.has('status')).toBe(false)
  })

  test('hasDefinedOrder: enums with an order source or options only', () => {
    expect(hasDefinedOrder(deals.fields[1] as never)).toBe(true)
    expect(hasDefinedOrder(deals.fields[3] as never)).toBe(true)
    expect(hasDefinedOrder({ kind: 'enum' })).toBe(false)
    expect(hasDefinedOrder({ kind: 'text', options: ['a'] })).toBe(false)
  })
})

describe('rankLookupsFromRows', () => {
  test('maps each value to its lowest rank; unranked values and nulls sort last', () => {
    const key = groupOrderRankKey('stage')
    const lookups = rankLookupsFromRows([
      { stage: 'won', [key]: 3 },
      { stage: 'lead', [key]: 1 },
      { stage: 'lead', [key]: 2 },
      { stage: 'mystery', [key]: null },
    ], ['stage'], groupOrderRankKey)
    const rank = lookups.get('stage')
    expect(rank?.('lead')).toBe(1)
    expect(rank?.('won')).toBe(3)
    expect(rank?.('mystery')).toBeGreaterThan(3)
    expect(rank?.(null)).toBeGreaterThan(rank?.('mystery') ?? 0)
  })
})

describe('order source invalidation', () => {
  test('a pipeline stage change invalidates the deals dataset', () => {
    const affected = datasetsAffectedByEvent('customers.pipeline_stage.updated', customerDatasets).map((dataset) => dataset.id)
    expect(affected).toContain('customers.deals')
  })

  test('the deals dataset orders stages by pipeline position', () => {
    const dealsDataset = customerDatasets.find((dataset) => dataset.id === 'customers.deals')
    const stage = dealsDataset?.fields.find((field) => field.key === 'pipeline_stage') as { orderSource?: unknown } | undefined
    expect(stage?.orderSource).toEqual({ kind: 'foreignKey', field: 'pipeline_stage_id', entityType: 'customers:customer_pipeline_stage', orderField: 'position' })
  })
})
