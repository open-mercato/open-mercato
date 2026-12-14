/**
 * Grouped Details SQL (spec 2026-12-11 P2.5): the detail statement shares the
 * aggregate's FROM / WHERE and is restricted to the returned group tuples by
 * a bound `unnest(...)` join compared with IS NOT DISTINCT FROM (NULL groups
 * included), ordered by group then id.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { defineDataset, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { registerSyncSubscribers } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { buildDetailStatement, groupKeyParameter } from '../lib/sql/build'
import { prepareGroupDetailStatementPlan, type AggregateDeps, type GroupDetailRequest } from '../lib/sql/aggregate'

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

const deals: Dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_deal',
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'status', labelKey: 'x', kind: 'enum', groupable: true },
    { key: 'value_amount', labelKey: 'x', kind: 'float' },
    { key: 'closed_on', labelKey: 'x', kind: 'date', groupable: true },
    { key: 'created_at', labelKey: 'x', kind: 'datetime', groupable: true },
  ],
})

function fakeEm(): EntityManager {
  const cols = (names: string[]) => names.map((name) => ({ fieldNames: [name] }))
  const metas = new Map<string, unknown>([
    ['CustomerDeal', { tableName: 'customer_deals', props: cols(['id', 'tenant_id', 'organization_id', 'deleted_at', 'status', 'value_amount', 'closed_on', 'created_at']) }],
  ])
  const registry = { find: (name: string) => metas.get(name), getAll: () => metas }
  return { getMetadata: () => registry, getKysely: () => compilingDb() } as unknown as EntityManager
}

const deps: AggregateDeps = {
  em: fakeEm(),
  container: { resolve: <T,>(name: string) => ({ tenantEncryptionService: { getEncryptedFieldNames: async () => [] } } as Record<string, unknown>)[name] as T },
}

function request(overrides: Partial<GroupDetailRequest> = {}): GroupDetailRequest {
  return {
    dataset: deals,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userFeatures: ['customers.*'],
    filters: [{ field: 'value_amount', op: 'gt', value: 10 }],
    dimensions: [{ field: 'status', alias: 'status' }],
    tuples: [['open'], [null]],
    columns: [],
    sort: [],
    maxRows: 50,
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

describe('group detail statement', () => {
  test('restricts to the group tuples with bound arrays, NULL groups included, scoped and filtered', async () => {
    const { sql, parameters } = buildDetailStatement(await prepareGroupDetailStatementPlan(deps, request())).compile(db)
    expect(sql).toMatch(/inner join unnest\(\$\d+::text\[\]\) with ordinality as "g"\("k0", "_gi"\)/)
    expect(sql).toMatch(/is not distinct from "g"\."k0"/)
    expect(sql).toContain('"g"."_gi" as "_gi"')
    expect(sql).toMatch(/order by "g"\."_gi" asc, "b"\."id" asc limit \$\d+ offset \$\d+$/)
    expect(sql).toMatch(/"b"\."tenant_id" = \$\d+/)
    expect(sql).toMatch(/"b"\."organization_id" = \$\d+/)
    expect(sql).toMatch(/"b"\."deleted_at" is null/)
    expect(parameters).toContainEqual(['open', null])
    expect(parameters).toContain('tenant-1')
    expect(parameters).toContain('org-1')
    expect(parameters.slice(-2)).toEqual([51, 0])
  })

  test('one array per group key: date buckets compare as labels, dates and datetimes as such', async () => {
    const { sql, parameters } = buildDetailStatement(await prepareGroupDetailStatementPlan(deps, request({
      dimensions: [
        { field: 'created_at', alias: 'created_at', granularity: 'month' },
        { field: 'closed_on', alias: 'closed_on' },
        { field: 'created_at', alias: 'created_at_raw' },
      ],
      tuples: [['2026-01-01', new Date(2026, 0, 15), new Date('2026-01-15T10:20:30.000Z')]],
    }))).compile(db)
    expect(sql).toMatch(/unnest\(\$\d+::text\[\], \$\d+::date\[\], \$\d+::timestamptz\[\]\) with ordinality as "g"\("k0", "k1", "k2", "_gi"\)/)
    expect(sql).toMatch(/\(to_char\(date_trunc\(\$\d+, \("b"\."created_at" at time zone \$\d+\)\), 'YYYY-MM-DD'\)\)::text is not distinct from "g"\."k0"/)
    expect(parameters).toContain('month')
    expect(sql).toMatch(/::date is not distinct from "g"\."k1"/)
    expect(sql).toMatch(/date_trunc\('milliseconds', .*\) is not distinct from "g"\."k2"/)
    expect(parameters).toContainEqual(['2026-01-01'])
    expect(parameters).toContainEqual(['2026-01-15'])
    expect(parameters).toContainEqual(['2026-01-15T10:20:30.000Z'])
  })

  test('a statement without group tuples is never built for an unscoped plan', async () => {
    await expect(prepareGroupDetailStatementPlan(deps, request({ tenantId: '' }))).rejects.toThrow('tenantId is required')
    await expect(prepareGroupDetailStatementPlan(deps, request({ organizationId: '' }))).rejects.toThrow('organizationId is required')
  })
})

describe('group key parameters', () => {
  test('NULL stays NULL; dates bind as calendar days, datetimes as instants', () => {
    expect(groupKeyParameter(null, 'text')).toBeNull()
    expect(groupKeyParameter(undefined, 'date')).toBeNull()
    expect(groupKeyParameter(new Date(2026, 4, 3), 'date')).toBe('2026-05-03')
    expect(groupKeyParameter('2026-05-03T00:00:00.000Z', 'date')).toBe('2026-05-03')
    expect(groupKeyParameter(new Date('2026-05-03T10:00:00.000Z'), 'timestamptz')).toBe('2026-05-03T10:00:00.000Z')
    expect(groupKeyParameter(42, 'text')).toBe('42')
    expect(groupKeyParameter(true, 'text')).toBe('true')
  })
})
