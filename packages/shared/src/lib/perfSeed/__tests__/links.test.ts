import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { z } from 'zod'
import {
  computeReferenceFingerprint,
  extractCatalogReferencePool,
  linkedPoolsFingerprint,
  loadScopedReferenceIds,
  loadScopedReferenceRows,
  loadUpstreamCatalog,
  summarizeLinkedPools,
} from '../links'
import type { PerfSeedDatabase, PerfSeedDb, SeedScope, TableSchemaInfo } from '../types'

const SCOPE: SeedScope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

type RecordedQuery = {
  sql: string
  parameters: readonly unknown[]
}

function createFakeDb(
  handler: (query: CompiledQuery) => QueryResult<unknown>,
): { db: PerfSeedDb; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      queries.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters })
      return handler(compiledQuery) as QueryResult<R>
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      return
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('perfSeed links', () => {
  it('auto-detects deleted_at and loads deterministic ORDER BY id scoped reference IDs', async () => {
    const { db, queries } = createFakeDb((query) => {
      if (query.sql.includes('information_schema.columns')) {
        return {
          rows: [
            { table_name: 'customer_entities', column_name: 'id', data_type: 'uuid' },
            { table_name: 'customer_entities', column_name: 'deleted_at', data_type: 'timestamp with time zone' },
          ],
        }
      }
      return {
        rows: [{ id: 'a-1' }, { id: 'b-2' }],
      }
    })

    const pool = await loadScopedReferenceIds(db, {
      table: 'customer_entities',
      key: 'customers',
      scope: SCOPE,
      where: sql`kind = ${'company'}`,
      limit: 500,
    })

    expect(queries).toHaveLength(2)
    expect(queries[1].sql).toContain('order by "id" asc limit $4')
    expect(queries[1].sql).toContain('deleted_at is null')
    expect(queries[1].parameters).toEqual([SCOPE.tenantId, SCOPE.organizationId, 'company', 500])
    expect(pool).toEqual({
      key: 'customers',
      source: 'database',
      table: 'customer_entities',
      ids: ['a-1', 'b-2'],
      rows: [{ id: 'a-1' }, { id: 'b-2' }],
      count: 2,
      fingerprint: computeReferenceFingerprint(['a-1', 'b-2']),
    })
  })

  it('uses pre-inspected schema without extra information_schema queries and enforces minCount and valid limit', async () => {
    const schema: TableSchemaInfo = {
      columns: new Map([['catalog_products', new Set(['id', 'tenant_id', 'organization_id', 'sku'])]]),
      jsonbColumns: new Map(),
      softDeleteTables: new Set(),
    }

    const { db, queries } = createFakeDb(() => ({
      rows: [
        { id: 'p-1', sku: 'SKU-1' },
        { id: 'p-2', sku: 'SKU-2' },
      ],
    }))

    const pool = await loadScopedReferenceRows<{ id: string; sku: string }>(db, {
      table: 'catalog_products',
      scope: SCOPE,
      scopeMode: 'tenant',
      schema,
      columns: ['sku'],
      fingerprintRows: true,
    })

    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toContain('select "id", "sku"')
    expect(queries[0].sql).not.toContain('deleted_at')
    expect(queries[0].sql).not.toContain('organization_id')
    expect(pool.ids).toEqual(['p-1', 'p-2'])
    expect(pool.rows).toEqual([
      { id: 'p-1', sku: 'SKU-1' },
      { id: 'p-2', sku: 'SKU-2' },
    ])
    expect(pool.fingerprint).not.toBe(computeReferenceFingerprint(['p-1', 'p-2']))

    await expect(
      loadScopedReferenceIds(db, { table: 'catalog_products', scope: SCOPE, schema, minCount: 5 }),
    ).rejects.toThrow(/expected at least 5 existing rows/)

    await expect(
      loadScopedReferenceIds(db, { table: 'catalog_products', scope: SCOPE, schema, limit: 0 }),
    ).rejects.toThrow(/limit must be a positive integer/)
  })

  it('loads upstream catalog.json, validates scope/suite, extracts deduplicated pools, and summarizes fingerprints', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perf-seed-links-'))
    try {
      const catalogPath = path.join(tempDir, 'catalog.json')
      const catalogData = {
        version: 1,
        suite: 'customers',
        tenantId: SCOPE.tenantId.toUpperCase(),
        organizationId: SCOPE.organizationId,
        hotSet: {
          people: ['p-2', 'p-1', 'p-2'],
          companies: ['c-1'],
        },
      }
      await fs.writeFile(catalogPath, JSON.stringify(catalogData), 'utf8')

      const schema = z.object({
        version: z.literal(1),
        suite: z.literal('customers'),
        tenantId: z.string(),
        organizationId: z.string(),
        hotSet: z.object({
          people: z.array(z.string()),
          companies: z.array(z.string()),
        }),
      })

      const loaded = await loadUpstreamCatalog(catalogPath, {
        schema,
        expectedScope: SCOPE,
        expectedSuite: 'customers',
      })
      expect(loaded.fingerprint).toMatch(/^[0-9a-f]{64}$/)

      const peoplePool = extractCatalogReferencePool({
        key: 'customerPeople',
        catalogPath: loaded.catalogPath,
        catalog: loaded.catalog,
        extractIds: (cat) => cat.hotSet.people,
      })
      expect(peoplePool.ids).toEqual(['p-2', 'p-1'])
      expect(peoplePool.count).toBe(2)

      const companiesPool = extractCatalogReferencePool({
        key: 'customerCompanies',
        catalogPath: loaded.catalogPath,
        catalog: loaded.catalog,
        extractIds: (cat) => cat.hotSet.companies,
      })

      // Order of pools passed into summarizeLinkedPools / linkedPoolsFingerprint does not affect output
      expect(summarizeLinkedPools([peoplePool, companiesPool])).toEqual(
        summarizeLinkedPools([companiesPool, peoplePool]),
      )
      expect(linkedPoolsFingerprint([peoplePool, companiesPool])).toBe(
        linkedPoolsFingerprint([companiesPool, peoplePool]),
      )

      await expect(
        loadUpstreamCatalog(catalogPath, {
          expectedScope: { ...SCOPE, organizationId: '33333333-3333-4333-8333-333333333333' },
        }),
      ).rejects.toThrow(/scope mismatch/)

      await expect(
        loadUpstreamCatalog(catalogPath, { expectedSuite: 'catalog' }),
      ).rejects.toThrow(/suite mismatch/)

      expect(() =>
        extractCatalogReferencePool({
          key: 'customerCompanies',
          catalogPath: loaded.catalogPath,
          catalog: loaded.catalog,
          extractIds: (cat) => cat.hotSet.companies,
          minCount: 3,
        }),
      ).toThrow(/expected at least 3 linked references/)
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })
})
