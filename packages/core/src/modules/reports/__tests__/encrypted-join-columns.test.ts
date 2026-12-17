import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { defineDataset, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { registerSyncSubscribers } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import type { QueryEngine, QueryOptions } from '@open-mercato/shared/lib/query/types'
import { buildDetailStatement } from '../lib/sql/build'
import { prepareAggregatePlan, prepareDetailPlan, type AggregateDeps, type DetailRequest } from '../lib/sql/aggregate'
import { FieldNotAggregatableError } from '../lib/sql/errors'
import { readDeferredJoinColumns } from '../lib/deferred-join-columns'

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

const quotes: Dataset = defineDataset({
  id: 'sales.quotes',
  moduleId: 'sales',
  labelKey: 'x',
  entityType: 'sales:sales_quote',
  joins: [
    { id: 'customer_entity', dataset: 'customers.entities', on: { local: 'customer_entity_id', remote: 'id' }, cardinality: 'many-to-one' },
  ],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'status', labelKey: 'x', kind: 'enum' },
    { key: 'customer_entity_id', labelKey: 'x', kind: 'fk', joinTo: 'customer_entity' },
  ],
})

const customers: Dataset = defineDataset({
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
  const cols = (names: string[]) => names.map((name) => ({ fieldNames: [name] }))
  const metas = new Map<string, unknown>([
    ['SalesQuote', { tableName: 'sales_quotes', props: cols(['id', 'tenant_id', 'organization_id', 'deleted_at', 'status', 'customer_entity_id']) }],
    ['CustomerEntity', { tableName: 'customer_entities', props: cols(['id', 'tenant_id', 'organization_id', 'deleted_at', 'kind', 'display_name']) }],
  ])
  const registry = { find: (name: string) => metas.get(name), getAll: () => metas }
  return { getMetadata: () => registry, getKysely: () => compilingDb() } as unknown as EntityManager
}

/** `display_name` of customer entities is encrypted for the tenant (the map uses entity property names). */
function deps(encryptedCustomerFields: string[] = ['displayName']): AggregateDeps {
  const service = {
    getEncryptedFieldNames: async (entityId: string) => (entityId === 'customers:customer_entity' ? encryptedCustomerFields : []),
  }
  return { em: fakeEm(), container: { resolve: <T,>(name: string) => (name === 'tenantEncryptionService' ? service : undefined) as T } }
}

function detail(overrides: Partial<DetailRequest> = {}): DetailRequest {
  return {
    dataset: quotes,
    joinedDatasets: { 'customers.entities': customers },
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userFeatures: ['sales.*'],
    filters: [],
    columns: ['customer_entity.display_name'],
    sort: [],
    pageSize: 25,
    offset: 0,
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

describe('encrypted joined columns in flat lists', () => {
  test('a shown encrypted joined column is not refused: SQL reads the joined row key instead', async () => {
    const plan = await prepareDetailPlan(deps(), detail())
    expect(plan.columns).toEqual([{
      alias: 'customer_entity.display_name',
      field: { ref: 'customer_entity.id', kind: 'id', source: 'join', joinId: 'customer_entity', column: 'id' },
    }])
    const { sql } = buildDetailStatement(plan).compile(compilingDb())
    expect(sql).toContain('"j_customer_entity"."id" as "c0"')
    expect(sql).not.toContain('display_name')
    // The join keeps its own tenant / organization / soft-delete guard.
    expect(sql).toContain('"j_customer_entity"."tenant_id" = $')
    expect(sql).toContain('"j_customer_entity"."organization_id" = $')
  })

  test('a plain joined column is still read in SQL', async () => {
    const plan = await prepareDetailPlan(deps([]), detail())
    const { sql } = buildDetailStatement(plan).compile(compilingDb())
    expect(sql).toContain('"j_customer_entity"."display_name" as "c0"')
  })

  test('an unreadable encryption map counts as encrypted', async () => {
    const noService: AggregateDeps = { em: fakeEm(), container: { resolve: <T,>() => undefined as T } }
    const plan = await prepareDetailPlan(noService, detail({ columns: ['customer_entity.kind'] }))
    expect(plan.columns[0].field).toMatchObject({ source: 'join', column: 'id' })
  })

  test('sorting by an encrypted joined column is still refused', async () => {
    await expect(prepareDetailPlan(deps(), detail({ sort: [{ field: 'customer_entity.display_name', dir: 'asc' }] })))
      .rejects.toBeInstanceOf(FieldNotAggregatableError)
  })

  test('grouping by an encrypted joined column is still refused', async () => {
    await expect(prepareAggregatePlan(deps(), {
      dataset: quotes,
      joinedDatasets: { 'customers.entities': customers },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userFeatures: ['sales.*'],
      filters: [],
      dimensions: [{ field: 'customer_entity.display_name', alias: 'customer' }],
      measures: [{ fn: 'count', alias: 'count' }],
      timezone: 'UTC',
      timeoutMs: 1000,
    })).rejects.toBeInstanceOf(FieldNotAggregatableError)
  })
})

describe('readDeferredJoinColumns', () => {
  function engine(items: Record<string, unknown>[]) {
    const calls: Array<{ entity: string; opts: QueryOptions }> = []
    const queryEngine = {
      query: async (entity: string, opts: QueryOptions) => {
        calls.push({ entity, opts })
        return { items, total: items.length, page: 1, pageSize: items.length }
      },
    } as unknown as QueryEngine
    return { queryEngine, calls }
  }

  const deferred = [{ alias: 'customer_entity.display_name', joinId: 'customer_entity', entityType: 'customers:customer_entity', column: 'display_name', keyColumn: 'id' }]

  test('reads the decrypted values through the QueryEngine of the joined entity, scoped to the tenant and organization', async () => {
    const { queryEngine, calls } = engine([{ id: 'c1', display_name: 'Copperleaf' }])
    const rows = [
      { id: 'q1', values: { 'customer_entity.display_name': 'c1' } },
      { id: 'q2', values: { 'customer_entity.display_name': 'c1' } },
      { id: 'q3', values: { 'customer_entity.display_name': null } },
      { id: 'q4', values: { 'customer_entity.display_name': 'gone' } },
    ]
    await readDeferredJoinColumns(queryEngine, rows, deferred, { tenantId: 'tenant-1', organizationId: 'org-1', extensions: { userId: 'u1' } })
    expect(rows.map((row) => row.values['customer_entity.display_name'])).toEqual(['Copperleaf', 'Copperleaf', null, null])
    expect(calls).toHaveLength(1)
    expect(calls[0].entity).toBe('customers:customer_entity')
    expect(calls[0].opts).toMatchObject({
      fields: ['id', 'display_name'],
      filters: [{ field: 'id', op: 'in', value: ['c1', 'gone'] }],
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      extensions: { userId: 'u1' },
    })
  })

  test('does nothing without deferred columns or rows', async () => {
    const { queryEngine, calls } = engine([])
    await readDeferredJoinColumns(queryEngine, [], deferred, { tenantId: 't', organizationId: 'o' })
    await readDeferredJoinColumns(queryEngine, [{ values: { a: 'x' } }], [], { tenantId: 't', organizationId: 'o' })
    expect(calls).toHaveLength(0)
  })
})
