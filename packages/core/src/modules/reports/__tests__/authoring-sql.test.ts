import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { defineDataset, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { registerSyncSubscribers } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { buildAggregateStatement, buildDetailCountStatement, buildDetailStatement } from '../lib/sql/build'
import {
  prepareAggregatePlan,
  prepareDetailPlan,
  type AggregateDeps,
  type AggregateRequest,
  type DetailRequest,
  type ResolvedCrossFilter,
} from '../lib/sql/aggregate'
import { FieldNotAggregatableError } from '../lib/sql/errors'
import { applyFilterLogic } from '../lib/filter-logic'

jest.mock('@open-mercato/shared/lib/search/tokenLookup', () => ({
  findEntityIdsBySearchTokens: async () => [],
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

const companies: Dataset = defineDataset({
  id: 'customers.entities',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_entity',
  relations: [
    { id: 'company_deals', dataset: 'customers.deals', on: { local: 'id', remote: 'id' }, through: { table: 'customer_deal_companies', local: 'company_entity_id', remote: 'deal_id' } },
    { id: 'activities', dataset: 'customers.activities', on: { local: 'id', remote: 'entity_id' } },
  ],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'kind', labelKey: 'x', kind: 'enum' },
    { key: 'display_name', labelKey: 'x', kind: 'text' },
    { key: 'lifetime_value', labelKey: 'x', kind: 'float' },
    { key: 'created_at', labelKey: 'x', kind: 'datetime' },
  ],
})

const deals: Dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_deal',
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'status', labelKey: 'x', kind: 'enum' },
    { key: 'value_amount', labelKey: 'x', kind: 'money' },
    { key: 'title', labelKey: 'x', kind: 'text', encrypted: true },
  ],
})

function fakeEm(): EntityManager {
  const cols = (names: string[]) => names.map((name) => ({ fieldNames: [name] }))
  const metas = new Map<string, unknown>([
    ['CustomerEntity', { tableName: 'customer_entities', props: cols(['id', 'tenant_id', 'organization_id', 'deleted_at', 'kind', 'display_name', 'lifetime_value', 'created_at']) }],
    ['CustomerDeal', { tableName: 'customer_deals', props: cols(['id', 'tenant_id', 'organization_id', 'deleted_at', 'status', 'value_amount', 'title']) }],
    ['CustomerDealCompanyLink', { tableName: 'customer_deal_companies', props: cols(['id', 'deal_id', 'company_entity_id']) }],
  ])
  const registry = { find: (name: string) => metas.get(name), getAll: () => metas }
  return { getMetadata: () => registry, getKysely: () => compilingDb() } as unknown as EntityManager
}

const deps: AggregateDeps = {
  em: fakeEm(),
  container: { resolve: <T,>(name: string) => ({ tenantEncryptionService: { getEncryptedFieldNames: async () => [] } } as Record<string, unknown>)[name] as T },
}

const withoutDeals: ResolvedCrossFilter = { relation: companies.relations![0], dataset: deals, with: false, filters: [] }

function request(overrides: Partial<AggregateRequest> = {}): AggregateRequest {
  return {
    dataset: companies,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userFeatures: ['customers.*'],
    filters: [],
    dimensions: [{ field: 'kind', alias: 'kind' }],
    measures: [{ fn: 'count', alias: 'count' }],
    timezone: 'UTC',
    timeoutMs: 1000,
    ...overrides,
  }
}

beforeEach(() => {
  registerSyncSubscribers([])
  registerResponseEnrichers([])
  clearEncryptedLikeFieldsCache()
})

describe('cross filters', () => {
  test('"companies without deals" compiles to NOT EXISTS through the link table with scope guards', async () => {
    const plan = await prepareAggregatePlan(deps, request({ crossFilters: [withoutDeals] }))
    const { sql, parameters } = buildAggregateStatement(plan).compile(db)
    expect(sql).toContain(
      'not exists (select 1 from "customer_deal_companies" as "l0" join "customer_deals" as "r0" on "r0"."id" = "l0"."deal_id" where "l0"."company_entity_id" = "b"."id" and "r0"."tenant_id" = $',
    )
    expect(sql).toContain('"r0"."organization_id" = $')
    expect(sql).toContain('"r0"."deleted_at" is null')
    expect(parameters.filter((value) => value === 'tenant-1').length).toBeGreaterThanOrEqual(2)
  })

  test('conditions on the related dataset are bound; a direct relation joins on its columns', async () => {
    const cross: ResolvedCrossFilter = {
      relation: { id: 'company_deals', dataset: 'customers.deals', on: { local: 'id', remote: 'id' }, through: { table: 'customer_deal_companies', local: 'company_entity_id', remote: 'deal_id' } },
      dataset: deals,
      with: true,
      filters: [{ kind: 'literal', field: 'status', op: 'eq', value: 'won' }],
    }
    const { sql, parameters } = buildAggregateStatement(await prepareAggregatePlan(deps, request({ crossFilters: [cross] }))).compile(db)
    expect(sql).toMatch(/[^t] exists \(select 1 from "customer_deal_companies"/)
    expect(sql).toContain('"r0"."status" = $')
    expect(parameters).toContain('won')
  })

  test('range conditions on encrypted related fields are refused', async () => {
    const cross: ResolvedCrossFilter = { ...withoutDeals, filters: [{ kind: 'literal', field: 'title', op: 'contains', value: 'x' }] }
    await expect(prepareAggregatePlan(deps, request({ crossFilters: [cross] }))).rejects.toBeInstanceOf(FieldNotAggregatableError)
  })

  test('equality conditions on encrypted related fields are refused, null checks stay allowed', async () => {
    const eq: ResolvedCrossFilter = { ...withoutDeals, filters: [{ kind: 'literal', field: 'title', op: 'eq', value: 'x' }] }
    await expect(prepareAggregatePlan(deps, request({ crossFilters: [eq] }))).rejects.toBeInstanceOf(FieldNotAggregatableError)
    const isNull: ResolvedCrossFilter = { ...withoutDeals, filters: [{ kind: 'literal', field: 'title', op: 'is_null' }] }
    await expect(prepareAggregatePlan(deps, request({ crossFilters: [isNull] }))).resolves.toBeTruthy()
  })

  test('conditions on undeclared related columns are refused', async () => {
    const cross: ResolvedCrossFilter = { ...withoutDeals, filters: [{ kind: 'literal', field: 'tenant_id', op: 'eq', value: 'other' }] }
    await expect(prepareAggregatePlan(deps, request({ crossFilters: [cross] }))).rejects.toBeInstanceOf(FieldNotAggregatableError)
  })
})

describe('filter logic in SQL', () => {
  test('OR groups compile to a parenthesised condition next to the scope predicates', async () => {
    const filters = applyFilterLogic(
      [
        { kind: 'literal', field: 'kind', op: 'eq', value: 'company' },
        { kind: 'literal', field: 'lifetime_value', op: 'gt', value: 1000 },
        { kind: 'literal', field: 'display_name', op: 'eq', value: 'ACME' },
      ],
      '1 AND (2 OR 3)',
    )
    const { sql, parameters } = buildAggregateStatement(await prepareAggregatePlan(deps, request({ filters }))).compile(db)
    expect(sql).toMatch(/\("b"\."lifetime_value" > \$\d+ or "b"\."display_name" = \$\d+\)/)
    expect(sql).toContain('"b"."tenant_id" = $')
    expect(parameters).toEqual(expect.arrayContaining(['company', 1000, 'ACME']))
  })
})

describe('computed fields in SQL', () => {
  test('a bucket over a formula can be a dimension', async () => {
    const plan = await prepareAggregatePlan(
      deps,
      request({
        computed: {
          formulas: [{ alias: 'ltv_k', expr: 'lifetime_value / 1000', kind: 'number' }],
          buckets: [{ alias: 'tier', field: 'ltv_k', kind: 'ranges', ranges: [{ label: 'Small', upTo: 1 }, { label: 'Large', upTo: 100 }], otherLabel: 'Huge' }],
        },
        dimensions: [{ field: 'tier', alias: 'tier' }],
      }),
    )
    const { sql, parameters } = buildAggregateStatement(plan).compile(db)
    expect(sql).toContain('(case when ')
    expect(sql).toContain('nullif(')
    expect(parameters).toEqual(expect.arrayContaining(['Small', 'Large', 'Huge', 1000]))
  })

  test('formulas reject unknown fields at plan time', async () => {
    await expect(
      prepareAggregatePlan(deps, request({ computed: { formulas: [{ alias: 'x', expr: 'nope * 2', kind: 'number' }] }, dimensions: [{ field: 'x', alias: 'x' }] })),
    ).rejects.toThrow()
  })
})

describe('detail statement (flat lists with authoring features)', () => {
  const detail = (overrides: Partial<DetailRequest> = {}): DetailRequest => ({
    dataset: companies,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userFeatures: ['customers.*'],
    filters: [],
    crossFilters: [withoutDeals],
    computed: { formulas: [{ alias: 'ltv_k', expr: 'lifetime_value / 1000', kind: 'number' }] },
    columns: ['ltv_k'],
    sort: [{ field: 'ltv_k', dir: 'desc' }],
    pageSize: 25,
    offset: 50,
    timezone: 'UTC',
    timeoutMs: 1000,
    ...overrides,
  })

  test('pages ids in report order with computed columns, offset and a stable id tiebreak', async () => {
    const plan = await prepareDetailPlan(deps, detail())
    const { sql, parameters } = buildDetailStatement(plan).compile(db)
    expect(sql).toMatch(/^select "b"\."id" as "_id", /)
    expect(sql).toContain('as "c0"')
    expect(sql).toContain('not exists (select 1 from "customer_deal_companies"')
    expect(sql).toMatch(/order by .* desc.*"b"\."id" asc/)
    expect(sql).toMatch(/limit \$\d+ offset \$\d+$/)
    expect(parameters.slice(-2)).toEqual([26, 50])
  })

  test('count statement shares the FROM / WHERE', async () => {
    const plan = await prepareDetailPlan(deps, detail())
    const { sql } = buildDetailCountStatement(plan).compile(db)
    expect(sql).toMatch(/^select count\(\*\) as "n" from "customer_entities" as "b"/)
    expect(sql).toContain('not exists')
  })
})
