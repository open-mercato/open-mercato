import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine, clearColumnExistsCache } from '@open-mercato/shared/lib/query/engine'
import { createCaptureDb } from '@open-mercato/shared/lib/testing/captureKysely'
import { IMMUTABLE_UNACCENT_FUNCTION } from '@open-mercato/shared/lib/db/accentInsensitiveSearch'
import { HybridQueryEngine, clearBaseColumnsCache, clearBaseTableExistsCache } from '../lib/engine'

const ENTITY = 'catalog:catalog_product'
const TENANT = '00000000-0000-4000-8000-000000000001'
const ORG = '00000000-0000-4000-8000-000000000002'

const COLUMNS = {
  catalog_products: [
    'id',
    'tenant_id',
    'organization_id',
    'deleted_at',
    'is_active',
    'title',
    'subtitle',
    'description',
    'sku',
    'handle',
    'created_at',
  ],
}

function createHybridHarness() {
  const capture = createCaptureDb({ columns: COLUMNS })
  const em = {
    getKysely: () => capture.db,
  } as unknown as EntityManager
  const basic = new BasicQueryEngine(em, () => capture.db as any)
  const hybrid = new HybridQueryEngine(em, basic)
  return { capture, hybrid, basic }
}

describe('HybridQueryEngine $accentSearch and preferredSearchOrder (#13726)', () => {
  beforeEach(() => {
    clearColumnExistsCache()
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
  })

  it('compiles $accentSearch with alias b in both data and om_count_probe queries without entity_indexes in count', async () => {
    const { capture, hybrid } = createHybridHarness()

    await hybrid.query(ENTITY, {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'sku'],
      filters: {
        $and: [
          { $accentSearch: { columns: ['title', 'subtitle', 'description', 'sku', 'handle'], term: 'Huśtawka %_' } },
          { is_active: true },
        ],
      },
      page: { page: 1, pageSize: 20 },
    })

    const statements = capture.queries
    const dataStmt = statements.find((stmt) =>
      stmt.sql.includes('from "catalog_products" as "b"') && !stmt.sql.includes('om_count_probe'))
    const countStmt = statements.find((stmt) => stmt.sql.includes('as "om_count_probe"'))

    expect(dataStmt).toBeDefined()
    expect(countStmt).toBeDefined()
    expect(dataStmt!.sql).not.toContain('entity_indexes')

    const expectedExpr = `${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("b"."title", '') || ' ' || coalesce("b"."subtitle", '') || ' ' || coalesce("b"."description", '') || ' ' || coalesce("b"."sku", '') || ' ' || coalesce("b"."handle", ''))`
    expect(dataStmt!.sql).toContain(expectedExpr)
    expect(dataStmt!.sql).toContain(`${IMMUTABLE_UNACCENT_FUNCTION}($`)
    expect(dataStmt!.sql).toContain(`"b"."is_active" = `)
    expect(dataStmt!.parameters).toContain('Huśtawka %_')

    // Count query must keep $accentSearch directly on outer base table b (isRowsetDependentFilter === false)
    // and never join entity_indexes inside om_count_probe.
    expect(countStmt!.sql).toContain(expectedExpr)
    expect(countStmt!.sql).not.toContain('entity_indexes')
    expect(countStmt!.parameters).toContain('Huśtawka %_')
  })

  it('supports $accentSearch inside $or disjuncts', async () => {
    const { capture, hybrid } = createHybridHarness()

    await hybrid.query(ENTITY, {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title'],
      filters: {
        $or: [
          { $accentSearch: { columns: ['title', 'sku'], term: 'chair' } },
          { sku: { $eq: 'SPECIAL-01' } },
        ],
      },
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = capture.queries.find((stmt) =>
      stmt.sql.includes('from "catalog_products" as "b"') && !stmt.sql.includes('om_count_probe'))
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).not.toContain('entity_indexes')
    expect(dataStmt!.sql).toContain(`${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("b"."title", '') || ' ' || coalesce("b"."sku", '')) ilike`)
    expect(dataStmt!.sql).toContain('"b"."sku" = ')
    expect(dataStmt!.parameters).toEqual(expect.arrayContaining(['chair', 'SPECIAL-01']))
  })

  it('rejects unknown base columns in $accentSearch (fail closed with TypeError)', async () => {
    const { hybrid } = createHybridHarness()

    await expect(
      hybrid.query(ENTITY, {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id'],
        filters: {
          $accentSearch: { columns: ['title', 'nonexistent_column'], term: 'test' },
        },
      }),
    ).rejects.toThrow(TypeError)
  })

  it('rejects SQL injection column payloads in $accentSearch before issuing queries', async () => {
    const { capture, hybrid } = createHybridHarness()

    await expect(
      hybrid.query(ENTITY, {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id'],
        filters: {
          $accentSearch: { columns: ['title"); DROP TABLE catalog_products; --'], term: 'test' },
        },
      }),
    ).rejects.toThrow(TypeError)
    expect(capture.statements().some((s) => s.includes('catalog_products'))).toBe(false)
  })

  it('compiles preferredSearchOrder into SQL relevance CASE ordering before LIMIT/OFFSET', async () => {
    const { capture, hybrid } = createHybridHarness()

    await hybrid.query(ENTITY, {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'sku'],
      filters: {
        $accentSearch: { columns: ['title', 'sku'], term: 'D01' },
      },
      preferredSearchOrder: {
        columns: ['title', 'sku'],
        term: 'D01',
        tiebreakColumn: 'title',
      },
      page: { page: 1, pageSize: 8 },
    })

    const dataStmt = capture.queries.find((stmt) =>
      stmt.sql.includes('from "catalog_products" as "b"') && !stmt.sql.includes('om_count_probe'))
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).not.toContain('entity_indexes')
    expect(dataStmt!.sql).toContain(`order by case when lower(coalesce("b"."title", '')) =`)
    expect(dataStmt!.sql).toContain(`when lower(coalesce("b"."sku", '')) =`)
    expect(dataStmt!.sql).toContain(`strpos(lower(coalesce("b"."title", '')),`)
    expect(dataStmt!.sql).toContain(`coalesce("b"."title", '') asc, "b"."id" asc`)
    expect(dataStmt!.sql).not.toContain('unnest(')
    expect(dataStmt!.parameters).toContain('d01')
  })

  it('rejects $accentSearch on custom entity doc storage', async () => {
    const { hybrid } = createHybridHarness()

    await expect(
      hybrid.query('custom:item', {
        tenantId: TENANT,
        organizationId: ORG,
        forceCustomEntityStorage: true,
        filters: {
          $accentSearch: { columns: ['title'], term: 'test' },
        },
      }),
    ).rejects.toThrow(TypeError)
  })
})
