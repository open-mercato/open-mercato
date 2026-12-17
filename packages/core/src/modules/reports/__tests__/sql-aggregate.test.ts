import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { defineDataset, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { registerSyncSubscribers } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import {
  buildAggregateStatement,
  buildExplainStatement,
  type AggregatePlan,
  type ResolvedField,
} from '../lib/sql/build'
import {
  describeDatasetAggregation,
  mapAggregateRows,
  parseExplain,
  prepareAggregatePlan,
  runAggregate,
  type AggregateDeps,
  type AggregateRequest,
  type PreparedAggregate,
  likePatternText,
} from '../lib/sql/aggregate'
import {
  AggregateBlockedError,
  AggregateNotRowSafeError,
  DatasetNotAggregatableError,
  FieldNotAggregatableError,
  ReportCancelledError,
  ReportTimeoutError,
} from '../lib/sql/errors'
import { UnsupportedFilterError } from '../lib/query-translator'
import { classifyRunError, runErrorStatus } from '../lib/run-errors'
import { rowMatchesFilters } from '../lib/snapshot-query'

const tokenLookupMock = jest.fn()
jest.mock('@open-mercato/shared/lib/search/tokenLookup', () => ({
  findEntityIdsBySearchTokens: (...args: unknown[]) => tokenLookupMock(...args),
}))

function compilingDb(): Kysely<any> {
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

const db = compilingDb()

function compile(plan: AggregatePlan) {
  return buildAggregateStatement(plan).compile(db)
}

const base = (column: string, kind: ResolvedField['kind'] = 'text'): ResolvedField => ({ ref: column, kind, source: 'base', column })

function plan(overrides: Partial<AggregatePlan> = {}): AggregatePlan {
  return {
    baseTable: 'sales_orders',
    entityType: 'sales:sales_order',
    scope: { tenantId: 'tenant-1', organizationId: 'org-1', hasOrganization: true, hasDeletedAt: true },
    joins: [],
    usesCustomFields: false,
    filters: [],
    dimensions: [{ field: base('status', 'enum'), alias: 'status' }],
    measures: [
      { fn: 'sum', field: base('grand_total_gross_amount', 'money'), alias: 'total' },
      { fn: 'count', alias: 'count' },
    ],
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

// ---------------------------------------------------------------------------
// SQL builder
// ---------------------------------------------------------------------------

describe('buildAggregateStatement', () => {
  test('grouped statement: snapshot + bound params', () => {
    const compiled = compile(plan({ filters: [{ field: base('status', 'enum'), op: 'in', value: ['open', 'paid'] }] }))
    expect(compiled.sql).toMatchSnapshot()
    expect(compiled.parameters).toEqual(['tenant-1', 'org-1', 'open', 'paid', 101])
  })

  test('scope predicates are always present on the base table', () => {
    const { sql } = compile(plan())
    expect(sql).toContain('from "sales_orders" as "b"')
    expect(sql).toContain('"b"."tenant_id" = $1')
    expect(sql).toContain('"b"."organization_id" = $2')
    expect(sql).toContain('"b"."deleted_at" is null')
  })

  test('tenant-only tables skip the organization predicate but never the tenant one', () => {
    const { sql } = compile(plan({ scope: { tenantId: 't', organizationId: 'o', hasOrganization: false, hasDeletedAt: false } }))
    expect(sql).toContain('"b"."tenant_id" = $1')
    expect(sql).not.toContain('organization_id')
    expect(sql).not.toContain('deleted_at')
  })

  test('refuses a plan without tenant scope', () => {
    expect(() => compile(plan({ scope: { tenantId: '', organizationId: 'o', hasOrganization: true, hasDeletedAt: true } }))).toThrow('[internal]')
  })

  test('date buckets truncate in the report timezone (unit + tz bound)', () => {
    const compiled = compile(plan({
      dimensions: [{ field: base('placed_at', 'datetime'), alias: 'placed_at', granularity: 'month' }],
      timezone: 'Europe/Warsaw',
    }))
    expect(compiled.sql).toContain(`to_char(date_trunc($1, ("b"."placed_at" at time zone $2)), 'YYYY-MM-DD') as "d0"`)
    expect(compiled.parameters.slice(0, 2)).toEqual(['month', 'Europe/Warsaw'])
  })

  test('date (not datetime) columns bucket without a timezone shift', () => {
    const { sql } = compile(plan({ dimensions: [{ field: base('placed_on', 'date'), alias: 'placed_on', granularity: 'week' }] }))
    expect(sql).toContain('date_trunc($1, ("b"."placed_on")::timestamp)')
  })

  test('ROLLUP groups by the dimension prefix and orders subtotals after details', () => {
    const { sql } = compile(plan({
      rollup: true,
      dimensions: [{ field: base('status'), alias: 'status' }, { field: base('currency_code'), alias: 'currency_code' }],
    }))
    expect(sql).toContain('group by rollup ("d0", "d1")')
    expect(sql).toContain('grouping("d0") as "_g0"')
    expect(sql).toContain('order by "_g0" asc, "d0" asc nulls last, "_g1" asc, "d1" asc nulls last')
  })

  test('HAVING filters on measure aliases with bound values', () => {
    const compiled = compile(plan({ having: [{ alias: 'total', op: 'gt', value: 1000 }] }))
    expect(compiled.sql).toContain('select * from "grouped" where "m0" > $3')
    expect(compiled.parameters).toContain(1000)
  })

  test('sort by a measure alias, then dimensions as tie-breakers', () => {
    const { sql } = compile(plan({ sort: [{ alias: 'total', dir: 'desc' }] }))
    expect(sql).toContain('row_number() over (order by "m0" desc nulls last, "d0" asc nulls last)')
  })

  test('top-N + Other: additive measures are summed, the rest stay null', () => {
    const compiled = compile(plan({
      limit: 5,
      otherBucket: true,
      measures: [
        { fn: 'sum', field: base('grand_total_gross_amount', 'money'), alias: 'total' },
        { fn: 'avg', field: base('grand_total_gross_amount', 'money'), alias: 'avg' },
      ],
    }))
    expect(compiled.sql).toContain('union all select null as "d0", sum("m0") as "m0", null as "m1"')
    expect(compiled.sql).toContain('$4::bigint as "_rn", true as "_other" from "ranked" where "_rn" > $5 having count(*) > 0')
    expect(compiled.parameters).toEqual(['tenant-1', 'org-1', 6, 2147483647, 5])
  })

  test('Other is not computed under ROLLUP', () => {
    const { sql } = compile(plan({ otherBucket: true, rollup: true }))
    expect(sql).not.toContain('union all')
  })

  test('many-to-one joins carry their own tenant / organization / soft-delete guard', () => {
    const { sql } = compile(plan({
      joins: [{ id: 'customer_entity', table: 'customer_entities', localColumn: 'customer_entity_id', remoteColumn: 'id', hasTenant: true, hasOrganization: true, hasDeletedAt: true }],
      dimensions: [{ field: { ref: 'customer_entity.kind', kind: 'enum', source: 'join', joinId: 'customer_entity', column: 'kind' }, alias: 'customer_entity.kind' }],
    }))
    expect(sql).toContain('left join "customer_entities" as "j_customer_entity" on "j_customer_entity"."id" = "b"."customer_entity_id" and "j_customer_entity"."tenant_id" = $1 and "j_customer_entity"."organization_id" = $2 and "j_customer_entity"."deleted_at" is null')
    expect(sql).toContain('"j_customer_entity"."kind" as "d0"')
  })

  test('custom fields read the index doc with guarded numeric casts', () => {
    const compiled = compile(plan({
      usesCustomFields: true,
      dimensions: [],
      measures: [{ fn: 'sum', field: { ref: 'cf:score', kind: 'custom_field', source: 'cf', cfKey: 'score', valueKind: 'integer' }, alias: 'sum_cf_score' }],
    }))
    expect(compiled.sql).toContain('left join "entity_indexes" as "ei" on "ei"."entity_type" = $6 and "ei"."entity_id" = ("b"."id")::text and "ei"."tenant_id" = $7 and "ei"."deleted_at" is null and "ei"."organization_id" = "b"."organization_id"')
    expect(compiled.sql).toMatch(/case when coalesce\("ei"\."doc" ->> \$\d+, "ei"\."doc" ->> \$\d+\) ~ \$\d+ then/)
    expect(compiled.parameters.slice(0, 7)).toEqual(['cf:score', 'score', '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$', 'cf:score', 'score', 'sales:sales_order', 'tenant-1'])
  })

  test('mixed-currency probe: min + count distinct of the currency per group', () => {
    const { sql } = compile(plan({ currencyChecks: [{ measureAlias: 'total', currency: base('currency_code') }] }))
    expect(sql).toContain('"b"."currency_code" as "c0"')
    expect(sql).toContain('min("c0") as "_ccy0", (case when min("c0") is null then 0 when min("c0") <> max("c0") then 2 else 1 end) as "_ccyn0"')
    // No DISTINCT aggregate: it would force a sort of every source row (no hash / parallel aggregation).
    expect(sql).not.toContain('count(distinct "c0")')
  })

  test('sample mode limits the source CTE after filters', () => {
    const compiled = compile(plan({ sampleRows: 5000 }))
    expect(compiled.sql).toMatch(/"b"\."deleted_at" is null\) limit \$3\)/)
    expect(compiled.parameters).toContain(5000)
  })

  test('values are always bound, never inlined', () => {
    const payload = "x'; drop table sales_orders; --"
    const compiled = compile(plan({ filters: [{ field: base('status'), op: 'eq', value: payload }] }))
    expect(compiled.sql).not.toContain('drop table')
    expect(compiled.parameters).toContain(payload)
  })

  test('unsafe identifiers are rejected', () => {
    expect(() => compile(plan({ baseTable: 'sales_orders; drop table x' }))).toThrow('[internal] unsafe table identifier')
    expect(() => compile(plan({ dimensions: [{ field: base('status" or 1=1 --'), alias: 'x' }] }))).toThrow('[internal] unsafe column identifier')
    expect(() => compile(plan({
      joins: [{ id: 'a-b', table: 't', localColumn: 'x', remoteColumn: 'id', hasTenant: true, hasOrganization: false, hasDeletedAt: false }],
    }))).toThrow('[internal] unsafe join identifier')
  })

  test('engine-only ops the builder cannot express are refused', () => {
    expect(() => compile(plan({ filters: [{ field: base('tags'), op: 'overlap', value: ['a'] }] }))).toThrow(UnsupportedFilterError)
  })

  test('OR groups from subscribers become one disjunction', () => {
    const { sql } = compile(plan({
      filters: [
        { field: base('owner_user_id'), op: 'eq', value: 'u1', orGroup: 'or_0' },
        { field: base('visibility'), op: 'eq', value: 'public', orGroup: 'or_1' },
      ],
    }))
    expect(sql).toContain('("b"."owner_user_id" = $3 or "b"."visibility" = $4)')
  })

  test('explain mode wraps the same statement', () => {
    expect(buildExplainStatement(plan()).compile(db).sql.startsWith('explain (format json) with "src" as')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Result mapping
// ---------------------------------------------------------------------------

function prepared(p: AggregatePlan, money: string[] = [], counts: string[] = []): PreparedAggregate {
  return { plan: p, moneyAliases: new Set(money), countAliases: new Set(counts) }
}

describe('mapAggregateRows', () => {
  test('ROLLUP levels: 0 detail, prefix length for subtotals, -1 grand total', () => {
    const p = plan({
      rollup: true,
      dimensions: [{ field: base('status'), alias: 'status' }, { field: base('currency_code'), alias: 'ccy' }],
      measures: [{ fn: 'count', alias: 'count' }],
    })
    const out = mapAggregateRows([
      { d0: 'open', d1: 'EUR', m0: '2', _g0: 0, _g1: 0, _rn: '1', _other: false },
      { d0: 'open', d1: null, m0: '2', _g0: 0, _g1: 1, _rn: '2', _other: false },
      { d0: null, d1: null, m0: '2', _g0: 1, _g1: 1, _rn: '3', _other: false },
    ], prepared(p, [], ['count']))
    expect(out.rows.map((r) => r._level)).toEqual([0, 1, -1])
    expect(out.rows[0]).toEqual({ status: 'open', ccy: 'EUR', count: 2, _level: 0 })
  })

  test('limit + 1 sentinel sets truncatedGroups and is dropped', () => {
    const p = plan({ limit: 2, measures: [{ fn: 'count', alias: 'count' }] })
    const out = mapAggregateRows([
      { d0: 'a', m0: '5', _g0: 0, _other: false },
      { d0: 'b', m0: '4', _g0: 0, _other: false },
      { d0: 'c', m0: '3', _g0: 0, _other: false },
    ], prepared(p, [], ['count']))
    expect(out.truncatedGroups).toBe(true)
    expect(out.rows.map((r) => r.status)).toEqual(['a', 'b'])
    expect(out.groupCount).toBe(2)
  })

  test('Other row maths: count/sum carried, avg null', () => {
    const p = plan({
      limit: 1,
      otherBucket: true,
      measures: [{ fn: 'count', alias: 'count' }, { fn: 'avg', field: base('qty', 'integer'), alias: 'avg_qty' }],
    })
    const out = mapAggregateRows([
      { d0: 'a', m0: '5', m1: '2.5', _g0: 0, _other: false },
      { d0: 'b', m0: '4', m1: '1', _g0: 0, _other: false },
      { d0: null, m0: '7', m1: null, _g0: 0, _other: true },
    ], prepared(p, [], ['count']))
    expect(out.rows).toEqual([{ status: 'a', count: 5, avg_qty: 2.5 }])
    expect(out.otherRow).toEqual({ status: null, count: 7, avg_qty: null, _other: true })
  })

  test('money aggregates stay exact decimal strings; counts become numbers', () => {
    const p = plan()
    const out = mapAggregateRows([{ d0: 'open', m0: '12345678901234567.89', m1: '3', _g0: 0, _other: false }], prepared(p, ['total'], ['count']))
    expect(out.rows[0]).toEqual({ status: 'open', total: '12345678901234567.89', count: 3 })
  })

  test('mixed currency: flagged when a group or the set of groups has more than one code', () => {
    const p = plan({ currencyChecks: [{ measureAlias: 'total', currency: base('currency_code') }] })
    const single = mapAggregateRows([
      { d0: 'a', m0: '1', m1: '1', _ccy0: 'eur', _ccyn0: '1', _g0: 0, _other: false },
    ], prepared(p, ['total'], ['count']))
    expect(single.currencies).toEqual({ total: { codes: ['EUR'], mixed: false } })
    const acrossGroups = mapAggregateRows([
      { d0: 'a', m0: '1', m1: '1', _ccy0: 'EUR', _ccyn0: '1', _g0: 0, _other: false },
      { d0: 'b', m0: '1', m1: '1', _ccy0: 'USD', _ccyn0: '1', _g0: 0, _other: false },
    ], prepared(p, ['total'], ['count']))
    expect(acrossGroups.currencies?.total.mixed).toBe(true)
    const withinGroup = mapAggregateRows([
      { d0: 'a', m0: '1', m1: '1', _ccy0: 'EUR', _ccyn0: '2', _g0: 0, _other: false },
    ], prepared(p, ['total'], ['count']))
    expect(withinGroup.currencies?.total.mixed).toBe(true)
  })
})

describe('parseExplain', () => {
  test('reads planner rows, total cost and sequential scans', () => {
    const estimate = parseExplain([{
      Plan: {
        'Node Type': 'Aggregate', 'Plan Rows': 12, 'Total Cost': 1234.5,
        Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'sales_orders', 'Plan Rows': 1000000 }],
      },
    }])
    expect(estimate).toEqual({ rows: 12, cost: 1234.5, seqScans: [{ table: 'sales_orders', rows: 1000000 }], scanRows: 1000000 })
  })

  test('sums leaf scan rows across index and bitmap scans', () => {
    const estimate = parseExplain([{
      Plan: {
        'Node Type': 'Hash Join', 'Plan Rows': 10,
        Plans: [
          { 'Node Type': 'Index Scan', 'Relation Name': 'sales_orders', 'Plan Rows': 300 },
          { 'Node Type': 'Hash', Plans: [{ 'Node Type': 'Bitmap Heap Scan', 'Relation Name': 'customers', 'Plan Rows': 50 }] },
        ],
      },
    }])
    expect(estimate.scanRows).toBe(350)
    expect(estimate.seqScans).toEqual([])
  })

  test('accepts the JSON text form', () => {
    expect(parseExplain(JSON.stringify([{ Plan: { 'Plan Rows': 1, 'Total Cost': 2 } }]))).toEqual({ rows: 1, cost: 2, seqScans: [], scanRows: 0 })
  })
})

// ---------------------------------------------------------------------------
// Plan preparation: security contract
// ---------------------------------------------------------------------------

const ordersDataset: Dataset = defineDataset({
  id: 'sales.orders',
  moduleId: 'sales',
  labelKey: 'x',
  entityType: 'sales:sales_order',
  joins: [
    { id: 'customer_entity', dataset: 'customers.entities', on: { local: 'customer_entity_id', remote: 'id' }, cardinality: 'many-to-one' },
    { id: 'lines', dataset: 'sales.order_lines', on: { local: 'id', remote: 'order_id' }, cardinality: 'one-to-many' },
  ],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'status', labelKey: 'x', kind: 'enum' },
    { key: 'currency_code', labelKey: 'x', kind: 'enum' },
    { key: 'grand_total_gross_amount', labelKey: 'x', kind: 'money', currencyField: 'currency_code', aggregations: ['sum'] },
    { key: 'placed_at', labelKey: 'x', kind: 'datetime' },
    { key: 'customer_reference', labelKey: 'x', kind: 'text', encrypted: true },
    { key: 'customer_entity_id', labelKey: 'x', kind: 'fk', joinTo: 'customer_entity' },
  ],
})

const customersDataset: Dataset = defineDataset({
  id: 'customers.entities',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_entity',
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'kind', labelKey: 'x', kind: 'enum' },
    { key: 'display_name', labelKey: 'x', kind: 'text' },
  ],
})

function fakeEm(): EntityManager {
  const metas = new Map<string, unknown>([
    ['SalesOrder', {
      tableName: 'sales_orders',
      props: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'status', 'currency_code', 'grand_total_gross_amount', 'placed_at', 'customer_reference', 'customer_entity_id', 'owner_user_id']
        .map((name) => ({ fieldNames: [name] })),
    }],
    ['CustomerEntity', {
      tableName: 'customer_entities',
      props: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'kind', 'display_name'].map((name) => ({ fieldNames: [name] })),
    }],
  ])
  const registry = { find: (name: string) => metas.get(name), getAll: () => metas }
  return { getMetadata: () => registry, getKysely: () => compilingDb() } as unknown as EntityManager
}

function deps(encrypted: string[] = []): AggregateDeps {
  const services: Record<string, unknown> = {
    tenantEncryptionService: { getEncryptedFieldNames: async () => encrypted },
  }
  return { em: fakeEm(), container: { resolve: <T,>(name: string) => services[name] as T } }
}

function request(overrides: Partial<AggregateRequest> = {}): AggregateRequest {
  return {
    dataset: ordersDataset,
    joinedDatasets: { 'customers.entities': customersDataset },
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    userFeatures: ['sales.orders.view'],
    filters: [{ kind: 'literal', field: 'status', op: 'ne', value: 'draft' }],
    dimensions: [{ field: 'status', alias: 'status' }],
    measures: [{ fn: 'sum', field: 'grand_total_gross_amount', alias: 'total' }],
    timezone: 'UTC',
    timeoutMs: 1000,
    ...overrides,
  }
}

describe('prepareAggregatePlan — security contract', () => {
  beforeEach(() => {
    registerSyncSubscribers([])
    registerResponseEnrichers([])
    clearEncryptedLikeFieldsCache()
  })

  test('scope comes from the request; tables and columns from ORM metadata', async () => {
    const p = await prepareAggregatePlan(deps(), request())
    expect(p.baseTable).toBe('sales_orders')
    expect(p.scope).toEqual({ tenantId: 'tenant-1', organizationId: 'org-1', hasOrganization: true, hasDeletedAt: true })
    expect(p.filters).toEqual([{ field: { ref: 'status', kind: 'enum', source: 'base', column: 'status' }, op: 'ne', value: 'draft' }])
    expect(p.currencyChecks).toEqual([{ measureAlias: 'total', currency: { ref: 'currency_code', kind: 'enum', source: 'base', column: 'currency_code' } }])
  })

  test('a *.querying subscriber narrows the aggregate and cannot widen scope', async () => {
    const handler = jest.fn(async (payload: { mode?: string; query: { filters: unknown[] } }) => ({
      modifiedQuery: {
        filters: [...payload.query.filters, { field: 'ownerUserId', op: 'eq', value: 'user-1' }],
        tenantId: 'other-tenant',
        organizationId: 'other-org',
      },
    }))
    registerSyncSubscribers([{ metadata: { event: 'sales.sales_order.querying', sync: true, id: 'rbac' }, handler: handler as never }])
    const p = await prepareAggregatePlan(deps(), request())
    expect(handler.mock.calls[0][0].mode).toBe('aggregate')
    expect(p.filters.map((f) => f.field.source === 'base' && f.field.column)).toEqual(['status', 'owner_user_id'])
    expect(p.scope.tenantId).toBe('tenant-1')
    expect(p.scope.organizationId).toBe('org-1')
  })

  test('a blocking *.querying subscriber stops the run with its status', async () => {
    registerSyncSubscribers([{
      metadata: { event: 'sales.sales_order.querying', sync: true, id: 'deny' },
      handler: (async () => ({ ok: false, message: 'nope', status: 403 })) as never,
    }])
    await expect(prepareAggregatePlan(deps(), request())).rejects.toMatchObject({ constructor: AggregateBlockedError, status: 403 })
  })

  test('subscriber filters on unknown fields fail closed', async () => {
    registerSyncSubscribers([{
      metadata: { event: 'sales.sales_order.querying', sync: true, id: 'weird' },
      handler: (async () => ({ modifiedQuery: { filters: [{ field: 'not_a_column', op: 'eq', value: 1 }] } })) as never,
    }])
    await expect(prepareAggregatePlan(deps(), request())).rejects.toThrow(UnsupportedFilterError)
  })

  test('a row-dropping *.queried subscriber makes the dataset not aggregatable (D3)', async () => {
    registerSyncSubscribers([{ metadata: { event: 'sales.sales_order.queried', sync: true, id: 'hide-rows' }, handler: (async () => undefined) as never }])
    await expect(prepareAggregatePlan(deps(), request())).rejects.toThrow(AggregateNotRowSafeError)
  })

  test('aggregateSafe subscribers and enrichers are allowed', async () => {
    registerSyncSubscribers([{ metadata: { event: 'sales.sales_order.queried', sync: true, id: 'enrich', aggregateSafe: true }, handler: (async () => undefined) as never }])
    registerResponseEnrichers([{
      moduleId: 'x',
      enrichers: [{ id: 'x.safe', targetEntity: 'sales.sales_order', queryEngine: { enabled: true, aggregateSafe: true }, enrichOne: async (r) => r, enrichMany: async (r) => r }],
    }])
    await expect(prepareAggregatePlan(deps(), request())).resolves.toBeTruthy()
  })

  test('a query-level enricher without aggregateSafe blocks aggregation', async () => {
    registerResponseEnrichers([{
      moduleId: 'x',
      enrichers: [{ id: 'x.unsafe', targetEntity: 'sales.sales_order', queryEngine: { enabled: true }, enrichOne: async (r) => r, enrichMany: async (r) => r }],
    }])
    await expect(prepareAggregatePlan(deps(), request())).rejects.toMatchObject({ code: 'dataset_not_aggregatable', blockers: ['enricher:x.unsafe'] })
  })

  test('dataset-declared encrypted fields cannot be dimensions', async () => {
    await expect(prepareAggregatePlan(deps(), request({ dimensions: [{ field: 'customer_reference', alias: 'customer_reference' }] })))
      .rejects.toMatchObject({ constructor: FieldNotAggregatableError, fields: ['customer_reference'] })
  })

  test('tenant encryption-map fields cannot be measures, range or equality filters; null checks stay allowed', async () => {
    const encryptedDeps = deps(['placedAt'])
    await expect(prepareAggregatePlan(encryptedDeps, request({ measures: [{ fn: 'max', field: 'placed_at', alias: 'last' }] })))
      .rejects.toThrow(FieldNotAggregatableError)
    clearEncryptedLikeFieldsCache()
    await expect(prepareAggregatePlan(encryptedDeps, request({ filters: [{ kind: 'literal', field: 'placed_at', op: 'gte', value: '2026-01-01' }] })))
      .rejects.toThrow(FieldNotAggregatableError)
    // Randomized ciphertext never equals the plaintext: equality would silently match nothing.
    for (const filter of [
      { kind: 'literal', field: 'placed_at', op: 'eq', value: '2026-01-01' },
      { kind: 'literal', field: 'placed_at', op: 'ne', value: '2026-01-01' },
      { kind: 'literal', field: 'placed_at', op: 'in', value: ['2026-01-01'] },
    ] as const) {
      clearEncryptedLikeFieldsCache()
      await expect(prepareAggregatePlan(encryptedDeps, request({ filters: [filter] })))
        .rejects.toMatchObject({ constructor: FieldNotAggregatableError, fields: ['placed_at'] })
    }
    clearEncryptedLikeFieldsCache()
    await expect(prepareAggregatePlan(encryptedDeps, request({ filters: [{ kind: 'literal', field: 'placed_at', op: 'is_null' }] })))
      .resolves.toBeTruthy()
    clearEncryptedLikeFieldsCache()
    await expect(prepareAggregatePlan(deps(), request({ filters: [{ kind: 'literal', field: 'placed_at', op: 'eq', value: '2026-01-01' }] })))
      .resolves.toBeTruthy()
  })

  test('text match on an encrypted column resolves ids through search tokens', async () => {
    tokenLookupMock.mockResolvedValueOnce({ matched: true, ids: ['o-1', 'o-2'] })
    const p = await prepareAggregatePlan(deps(['customer_reference']), request({
      filters: [{ kind: 'literal', field: 'customer_reference', op: 'starts_with', value: 'ACME' }],
    }))
    expect(tokenLookupMock).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'sales:sales_order',
      query: 'ACME',
      fields: ['customer_reference'],
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    }))
    expect(p.filters).toEqual([{ field: { ref: 'id', kind: 'id', source: 'base', column: 'id' }, op: 'in', value: ['o-1', 'o-2'] }])
  })

  test('encrypted text match without a usable token index fails closed', async () => {
    tokenLookupMock.mockResolvedValueOnce({ matched: false, reason: 'search-disabled' })
    await expect(prepareAggregatePlan(deps(['customer_reference']), request({
      filters: [{ kind: 'literal', field: 'customer_reference', op: 'contains', value: 'ACME' }],
    }))).rejects.toThrow(FieldNotAggregatableError)
  })

  test('encryption on but the map unreadable fails closed', async () => {
    const noService: AggregateDeps = { em: fakeEm(), container: { resolve: () => { throw new Error('missing') } } }
    await expect(prepareAggregatePlan(noService, request())).rejects.toMatchObject({ code: 'dataset_not_aggregatable', reason: 'encryption_unknown' })
  })

  test('many-to-one joins resolve with their own scope; other cardinalities are refused', async () => {
    const p = await prepareAggregatePlan(deps(), request({ dimensions: [{ field: 'customer_entity.kind', alias: 'kind' }] }))
    expect(p.joins).toEqual([{ id: 'customer_entity', table: 'customer_entities', localColumn: 'customer_entity_id', remoteColumn: 'id', hasTenant: true, hasOrganization: true, hasDeletedAt: true }])
    await expect(prepareAggregatePlan(deps(), request({ dimensions: [{ field: 'lines.quantity', alias: 'q' }] })))
      .rejects.toThrow('only many-to-one joins')
  })

  test('joins to entities with row-level RBAC are refused', async () => {
    registerSyncSubscribers([{ metadata: { event: 'customers.customer_entity.querying', sync: true, id: 'c-rbac' }, handler: (async () => undefined) as never }])
    await expect(prepareAggregatePlan(deps(), request({ dimensions: [{ field: 'customer_entity.kind', alias: 'kind' }] })))
      .rejects.toThrow('row-level RBAC')
  })

  test('undeclared fields and granularity on non-date fields are refused', async () => {
    await expect(prepareAggregatePlan(deps(), request({ dimensions: [{ field: 'owner_user_id', alias: 'o' }] }))).rejects.toThrow(FieldNotAggregatableError)
    await expect(prepareAggregatePlan(deps(), request({ dimensions: [{ field: 'status', alias: 's', granularity: 'month' }] }))).rejects.toThrow('date fields only')
  })

  test('unregistered entity tables are not aggregatable', async () => {
    const unknown = defineDataset({ ...ordersDataset, id: 'x.unknown', entityType: 'x:unknown_thing' })
    await expect(prepareAggregatePlan(deps(), request({ dataset: unknown }))).rejects.toThrow(DatasetNotAggregatableError)
  })

  test('limit is capped by OM_REPORTS_MAX_GROUPS and unknown sort aliases are dropped', async () => {
    const previous = process.env.OM_REPORTS_MAX_GROUPS
    process.env.OM_REPORTS_MAX_GROUPS = '50'
    try {
      const p = await prepareAggregatePlan(deps(), request({ limit: 10_000, sort: [{ alias: 'total', dir: 'desc' }, { alias: 'nope', dir: 'asc' }] }))
      expect(p.limit).toBe(50)
      expect(p.sort).toEqual([{ alias: 'total', dir: 'desc' }])
    } finally {
      if (previous === undefined) delete process.env.OM_REPORTS_MAX_GROUPS
      else process.env.OM_REPORTS_MAX_GROUPS = previous
    }
  })

  test('invalid timezones are refused', async () => {
    await expect(prepareAggregatePlan(deps(), request({ timezone: 'Mars/Olympus' }))).rejects.toThrow('Unknown timezone')
  })
})

// ---------------------------------------------------------------------------
// Execution: timeout, cancellation, explain
// ---------------------------------------------------------------------------

function failingEm(error: unknown): EntityManager {
  const em = fakeEm() as unknown as { getKysely: () => unknown }
  em.getKysely = () => ({ transaction: () => ({ execute: async () => { throw error } }) })
  return em as unknown as EntityManager
}

describe('runAggregate — execution', () => {
  beforeEach(() => {
    registerSyncSubscribers([])
    registerResponseEnrichers([])
    clearEncryptedLikeFieldsCache()
  })

  test('runs on a dummy connection and maps an empty result', async () => {
    const out = await runAggregate(deps(), request())
    expect(out).toEqual({ rows: [], groupCount: 0, truncatedGroups: false, mode: 'full', currencies: { total: { codes: [], mixed: false } } })
  })

  test('sample mode is reported', async () => {
    const out = await runAggregate(deps(), request({ sampleRows: 100 }))
    expect(out.mode).toBe('sample')
  })

  test('explain mode returns an estimate instead of rows', async () => {
    const out = await runAggregate(deps(), request({ explainOnly: true }))
    expect(out.rows).toEqual([])
    expect(out.estimate).toEqual({ rows: 0, cost: 0, seqScans: [], scanRows: 0 })
  })

  test('statement timeout (57014) becomes ReportTimeoutError', async () => {
    const d = { ...deps(), em: failingEm({ code: '57014' }) }
    await expect(runAggregate(d, request())).rejects.toBeInstanceOf(ReportTimeoutError)
  })

  test('an aborted signal becomes ReportCancelledError', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(runAggregate(deps(), request({ signal: controller.signal }))).rejects.toBeInstanceOf(ReportCancelledError)
    const d = { ...deps(), em: failingEm({ code: '57014' }) }
    const late = new AbortController()
    const run = runAggregate(d, request({ signal: late.signal }))
    late.abort()
    await expect(run).rejects.toBeInstanceOf(ReportCancelledError)
  })
})

describe('run error mapping', () => {
  test('aggregation errors map to their codes and statuses', () => {
    const notAggregatable = new AggregateNotRowSafeError('sales:sales_order', ['subscriber:x'])
    expect(classifyRunError(notAggregatable)?.error.code).toBe('dataset_not_aggregatable')
    expect(runErrorStatus(notAggregatable)).toBe(422)
    const field = new FieldNotAggregatableError(['email'], 'encrypted')
    expect(classifyRunError(field)?.error).toMatchObject({ code: 'field_not_aggregatable', fields: ['email'] })
    expect(runErrorStatus(field)).toBe(400)
    expect(runErrorStatus(new ReportTimeoutError(10))).toBe(504)
    expect(classifyRunError(new ReportCancelledError())?.error.code).toBe('report_cancelled')
  })
})

describe('describeDatasetAggregation', () => {
  beforeEach(() => {
    registerSyncSubscribers([])
    registerResponseEnrichers([])
    clearEncryptedLikeFieldsCache()
  })

  test('flags groupable / aggregatable / granularities per field', async () => {
    const info = await describeDatasetAggregation(deps(['status']), ordersDataset, 'tenant-1')
    expect(info.aggregatable).toBe(true)
    expect(info.fields.placed_at).toEqual({ groupable: true, aggregatable: true, granularities: ['day', 'week', 'month', 'quarter', 'year'], encrypted: false })
    expect(info.fields.customer_reference).toEqual({ groupable: false, aggregatable: false, granularities: [], encrypted: true })
    expect(info.fields.status.groupable).toBe(false)
  })

  test('row-unsafe datasets are list only', async () => {
    registerSyncSubscribers([{ metadata: { event: 'sales.sales_order.queried', sync: true, id: 'hide' }, handler: (async () => undefined) as never }])
    const info = await describeDatasetAggregation(deps(), ordersDataset, 'tenant-1')
    expect(info.aggregatable).toBe(false)
    expect(info.blockers).toEqual(['subscriber:hide'])
  })
})

// ---------------------------------------------------------------------------
// Builder QA fixes (BUILDER-02, BUILDER-05, BUILDER-09)
// ---------------------------------------------------------------------------

describe('builder QA: ne semantics, ROLLUP limit, ROLLUP currency check', () => {
  beforeEach(() => {
    registerSyncSubscribers([])
    registerResponseEnrichers([])
    clearEncryptedLikeFieldsCache()
  })

  test('BUILDER-02: ne compiles to <> (drops NULL rows like the QueryEngine), never IS DISTINCT FROM', () => {
    const compiled = compile(plan({ filters: [{ field: base('status', 'enum'), op: 'ne', value: 'draft' }] }))
    expect(compiled.sql).toContain('"b"."status" <> $')
    expect(compiled.sql).not.toContain('is distinct from $')
    const having = compile(plan({ having: [{ alias: 'count', op: 'ne', value: 3 }] }))
    expect(having.sql).toContain('"m1" <> $')
  })

  test('BUILDER-05: under ROLLUP the limit ranks detail groups only; totals of kept groups stay', () => {
    const p = plan({
      rollup: true,
      limit: 2,
      dimensions: [{ field: base('status'), alias: 'status' }, { field: base('currency_code'), alias: 'ccy' }],
      measures: [{ fn: 'count', alias: 'count' }],
    })
    const { sql: text } = compile(p)
    expect(text).toContain('row_number() over (partition by ("_g0" + "_g1") = 0 order by')
    expect(text).toContain('"r"."_drn" <= $')
    expect(text).toContain('exists (select 1 from "ranked" as "k"')
    const out = mapAggregateRows([
      { d0: 'lost', d1: 'USD', m0: '2', _g0: 0, _g1: 0, _rn: '1' },
      { d0: 'lost', d1: null, m0: '2', _g0: 0, _g1: 1, _rn: '2' },
      { d0: 'open', d1: 'USD', m0: '6', _g0: 0, _g1: 0, _rn: '3' },
      { d0: 'open', d1: null, m0: '6', _g0: 0, _g1: 1, _rn: '4' },
      { d0: 'won', d1: 'EUR', m0: '1', _g0: 0, _g1: 0, _rn: '5' },
      { d0: null, d1: null, m0: '12', _g0: 1, _g1: 1, _rn: '9' },
    ], prepared(p, [], ['count']))
    expect(out.truncatedGroups).toBe(true)
    expect(out.rows.map((row) => [row.status, row.ccy, row._level])).toEqual([
      ['lost', 'USD', 0],
      ['lost', null, 1],
      ['open', 'USD', 0],
      ['open', null, 1],
      [null, null, -1],
    ])
  })

  test('BUILDER-05: without ROLLUP the limit + 1 sentinel is unchanged', () => {
    const { sql: text } = compile(plan({ limit: 3 }))
    expect(text).not.toContain('_drn')
    expect(text).toContain('where "_rn" <= $')
  })

  test('BUILDER-09: ROLLUP over a currency group key checks currencies per row', async () => {
    const rollup = await prepareAggregatePlan(deps(), request({
      rollup: true,
      dimensions: [{ field: 'status', alias: 'status' }, { field: 'currency_code', alias: 'currency_code' }],
    }))
    expect(rollup.currencyChecks).toEqual([expect.objectContaining({ measureAlias: 'total', perRow: true })])
    const flat = await prepareAggregatePlan(deps(), request({ dimensions: [{ field: 'currency_code', alias: 'currency_code' }] }))
    expect(flat.currencyChecks).toEqual([])

    const p = plan({
      rollup: true,
      dimensions: [{ field: base('status'), alias: 'status' }, { field: base('currency_code'), alias: 'currency_code' }],
      currencyChecks: [{ measureAlias: 'total', currency: base('currency_code'), perRow: true }],
    })
    const detailOnly = mapAggregateRows([
      { d0: 'won', d1: 'EUR', m0: '400.40', m1: '1', _ccy0: 'EUR', _ccyn0: '1', _g0: 0, _g1: 0 },
      { d0: 'won', d1: 'USD', m0: '10', m1: '1', _ccy0: 'USD', _ccyn0: '1', _g0: 0, _g1: 0 },
    ], prepared(p, ['total'], ['count']))
    expect(detailOnly.currencies?.total.mixed).toBe(false)
    const withSubtotal = mapAggregateRows([
      { d0: 'won', d1: 'EUR', m0: '400.40', m1: '1', _ccy0: 'EUR', _ccyn0: '1', _g0: 0, _g1: 0 },
      { d0: 'won', d1: 'USD', m0: '10', m1: '1', _ccy0: 'USD', _ccyn0: '1', _g0: 0, _g1: 0 },
      { d0: 'won', d1: null, m0: '410.40', m1: '2', _ccy0: 'EUR', _ccyn0: '2', _g0: 0, _g1: 1 },
    ], prepared(p, ['total'], ['count']))
    expect(withSubtotal.currencies?.total.mixed).toBe(true)
  })
})

describe('BUILDER-02: ne drops NULL rows on snapshot datasets too', () => {
  test('rowMatchesFilters: ne keeps other values, drops NULL', () => {
    const options = { now: new Date('2026-12-04T00:00:00Z'), timezone: 'UTC', kindOf: () => 'integer' }
    const ne = [{ kind: 'literal' as const, field: 'p', op: 'ne' as const, value: 50 }]
    expect(rowMatchesFilters({ p: 10 }, ne, options)).toBe(true)
    expect(rowMatchesFilters({ p: 50 }, ne, options)).toBe(false)
    expect(rowMatchesFilters({ p: null }, ne, options)).toBe(false)
    const neNull = [{ kind: 'literal' as const, field: 'p', op: 'ne' as const, value: null }]
    expect(rowMatchesFilters({ p: null }, neNull, options)).toBe(false)
    expect(rowMatchesFilters({ p: 1 }, neNull, options)).toBe(true)
  })
})

describe('likePatternText', () => {
  it('turns wildcards into spaces and keeps escaped characters literal', () => {
    expect(likePatternText('%50\\%\\_off%')).toBe(' 50%_off ')
    expect(likePatternText('a\\\\b%')).toBe('a\\b ')
    expect(likePatternText('x_y')).toBe('x y')
  })
})
