/** @jest-environment node */
/**
 * Real-Postgres integration & EXPLAIN suite for hoisted top-level multi-field
 * search-token semi-join prefiltering in HybridQueryEngine.
 *
 * Verifies:
 * 1. Cross-field non-match (GROUP BY entity_id, field prevents matching word A in
 *    `name` + word B in `sku` on both plaintext-narrowed and encrypted-only paths).
 * 2. Single-field multi-word match across `name` and `sku` while `barcode` is absent
 *    from `search_token_fields` (partial dictionary resolution).
 * 3. Single-word compact_v2 distinct fast path and zero-resolved-field fail-closed.
 * 4. PostgreSQL EXPLAIN (ANALYZE, FORMAT JSON) executes ONE `search_tokens` Semi Join
 *    without repeated per-branch SubPlans inside `Filter: (... OR ... OR ...)`.
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import { CompiledQuery, sql } from 'kysely'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { invalidateAllSearchTokenSchemaCaches } from '@open-mercato/shared/lib/search/storageMode'
import {
  getActiveSearchTokenProvider,
  registerDefaultSearchTokenProviderFactory,
  resetSearchTokenProviderRegistryForTests,
} from '@open-mercato/shared/lib/search/tokenProvider'
import { CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import * as queryIndexEntities from '../data/entities'
import { replaceSearchTokensForRecord } from '../lib/search-tokens'
import { HybridQueryEngine } from '../lib/engine'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_SEARCH_TOKENS_PG_URL
const describeWithPostgres = PG_URL || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const VARIANT_ENTITY = 'catalog:catalog_product_variant'

type ExplainNode = {
  'Node Type'?: string
  'Join Type'?: string
  'Relation Name'?: string
  'Index Name'?: string
  'Parent Relationship'?: string
  'Subplan Name'?: string
  Filter?: string
  'Actual Rows'?: number
  'Actual Loops'?: number
  Plans?: ExplainNode[]
}

function collectPlanNodes(node: ExplainNode, acc: ExplainNode[] = []): ExplainNode[] {
  acc.push(node)
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) collectPlanNodes(child, acc)
  }
  return acc
}

describeWithPostgres('HybridQueryEngine hoisted $or search-token semi-join on Postgres', () => {
  const originalEnv = { ...process.env }
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>
  let schemaName: string | undefined

  const tenantPlain = randomUUID()
  const tenantEnc = randomUUID()
  const orgId = randomUUID()

  const idSplitPlain = randomUUID()
  const idNameMatchPlain = randomUUID()
  const idSkuMatchPlain = randomUUID()

  const idSplitEnc = randomUUID()
  const idNameMatchEnc = randomUUID()
  const idSkuMatchEnc = randomUUID()

  const cipher = (tag: string) => `AAAAAAAAAAAAAAAA:${Buffer.from(tag).toString('base64')}:BBBBBBBBBBBBBBBBBBBBBBBB:v1`
  const sharedDek = Buffer.alloc(32, 9).toString('base64')

  function makeMockEncryptionService(encryptedFields: string[] = []) {
    return {
      getEncryptedFieldNames: async () => encryptedFields,
      getEncryptedFieldNamesBatch: async () => new Map([[VARIANT_ENTITY, encryptedFields]]),
      getDek: async () => ({
        key: sharedDek,
        fetchedAt: Date.now(),
      }),
    }
  }

  beforeAll(async () => {
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_KEY = 'test-or-semijoin-encryption-secret'
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'true'
    invalidateAllSearchTokenSchemaCaches()
    clearSearchTokenPresenceCache()

    const entityClasses = Object.values(queryIndexEntities).filter(
      (entry) => typeof entry === 'function' && entry.name !== 'SearchToken',
    )

    if (PG_URL) {
      schemaName = `or_semijoin_${randomUUID().replaceAll('-', '')}`
      const admin = new Pool({ connectionString: PG_URL })
      await admin.query(`create schema "${schemaName}"`)
      await admin.end()
      orm = await MikroORM.init({
        entities: [...entityClasses, CustomFieldDef, CustomFieldValue, EncryptionMap],
        clientUrl: PG_URL,
        schema: schemaName,
        driverOptions: { options: `-c search_path=${schemaName}` },
      })
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'query_index_test',
          POSTGRES_USER: 'query_index_test',
          POSTGRES_PASSWORD: 'query_index_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()

      orm = await MikroORM.init({
        entities: [...entityClasses, CustomFieldDef, CustomFieldValue, EncryptionMap],
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'query_index_test',
        user: 'query_index_test',
        password: 'query_index_test',
      })
    }

    await orm.schema.create()

    const db = orm.em.getKysely<any>()
    await sql`
      create table if not exists catalog_product_variants (
        id uuid primary key,
        tenant_id uuid not null,
        organization_id uuid not null,
        deleted_at timestamptz(6),
        name text,
        sku text,
        barcode text,
        description text,
        created_at timestamptz(6) not null default now(),
        updated_at timestamptz(6) not null default now()
      )
    `.execute(db)

    await sql`
      create table if not exists search_tokens (
        token_hash bigint not null,
        created_at timestamptz(6) not null default now(),
        tenant_id uuid,
        organization_id uuid,
        entity_id uuid not null,
        field integer not null,
        entity_type smallint not null,
        key_version smallint not null default 0
      )
    `.execute(db)
    await sql`
      create index if not exists search_tokens_covering_lookup_idx
        on search_tokens (tenant_id, token_hash, entity_type, field, organization_id)
        include (entity_id)
    `.execute(db)
    await sql`
      create index if not exists search_tokens_entity_idx
        on search_tokens (entity_type, entity_id)
    `.execute(db)
    await sql`
      create index if not exists search_tokens_presence_idx
        on search_tokens (entity_type, tenant_id, organization_id)
    `.execute(db)

    // Seed plaintext tenant rows:
    // - idSplitPlain: "Alpha" in name, "BETA" in sku -> MUST NOT match "%alpha beta%"
    // - idNameMatchPlain: both words in name -> MUST match
    // - idSkuMatchPlain: both words in sku -> MUST match
    // Notice `barcode` and `description` are intentionally never indexed so they stay
    // absent from `search_token_fields` (partial dictionary resolution test).
    const plainRows = [
      { id: idSplitPlain, name: 'Alpha Jacket', sku: 'BETA-001' },
      { id: idNameMatchPlain, name: 'Alpha Beta Jacket', sku: 'GAMMA-002' },
      { id: idSkuMatchPlain, name: 'Plain Shirt', sku: 'ALPHA-BETA-003' },
    ]
    const fillerRows = Array.from({ length: 600 }, (_, i) => ({
      id: randomUUID(),
      name: `Filler Garment ${i}`,
      sku: `FILL-${String(i).padStart(5, '0')}`,
    }))

    const now = new Date()
    await db.insertInto('catalog_product_variants').values(
      [...plainRows, ...fillerRows].map((row) => ({
        id: row.id,
        tenant_id: tenantPlain,
        organization_id: orgId,
        deleted_at: null,
        name: row.name,
        sku: row.sku,
        barcode: null,
        description: null,
        created_at: now,
        updated_at: now,
      })),
    ).execute()

    await db.insertInto('entity_indexes').values(
      [...plainRows, ...fillerRows].map((row) => ({
        id: randomUUID(),
        entity_type: VARIANT_ENTITY,
        entity_id: row.id,
        tenant_id: tenantPlain,
        organization_id: orgId,
        doc: JSON.stringify({ id: row.id, name: row.name, sku: row.sku }),
        created_at: now,
        updated_at: now,
      })),
    ).execute()

    for (const row of plainRows) {
      await replaceSearchTokensForRecord(db as any, {
        entityType: VARIANT_ENTITY,
        recordId: row.id,
        tenantId: tenantPlain,
        organizationId: orgId,
        doc: { name: row.name, sku: row.sku },
        guardCiphertext: false,
        encryptedFields: new Set<string>(),
        keyDeps: { encryptionService: makeMockEncryptionService([]) as any },
      })
    }

    // Seed encrypted tenant rows (ciphertext stored in base columns, tokens hashed in encrypted domain)
    const encRows = [
      { id: idSplitEnc, plainName: 'Alpha Jacket', plainSku: 'BETA-001' },
      { id: idNameMatchEnc, plainName: 'Alpha Beta Jacket', plainSku: 'GAMMA-002' },
      { id: idSkuMatchEnc, plainName: 'Plain Shirt', plainSku: 'ALPHA-BETA-003' },
    ]
    await db.insertInto('catalog_product_variants').values(
      encRows.map((row) => ({
        id: row.id,
        tenant_id: tenantEnc,
        organization_id: orgId,
        deleted_at: null,
        name: cipher(`name-${row.id}`),
        sku: cipher(`sku-${row.id}`),
        barcode: null,
        description: null,
        created_at: now,
        updated_at: now,
      })),
    ).execute()
    await db.insertInto('entity_indexes').values(
      encRows.map((row) => ({
        id: randomUUID(),
        entity_type: VARIANT_ENTITY,
        entity_id: row.id,
        tenant_id: tenantEnc,
        organization_id: orgId,
        doc: JSON.stringify({ id: row.id }),
        created_at: now,
        updated_at: now,
      })),
    ).execute()
    for (const row of encRows) {
      await replaceSearchTokensForRecord(db as any, {
        entityType: VARIANT_ENTITY,
        recordId: row.id,
        tenantId: tenantEnc,
        organizationId: orgId,
        doc: { name: row.plainName, sku: row.plainSku },
        guardCiphertext: false,
        encryptedFields: new Set(['name', 'sku', 'barcode']),
        keyDeps: { encryptionService: makeMockEncryptionService(['name', 'sku', 'barcode']) as any },
      })
    }

    await sql`analyze catalog_product_variants`.execute(db)
    await sql`analyze search_tokens`.execute(db)
    await sql`analyze entity_indexes`.execute(db)
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      if (PG_URL && schemaName) {
        const admin = new Pool({ connectionString: PG_URL })
        await admin.query(`drop schema if exists "${schemaName}" cascade`)
        await admin.end()
      }
      await postgres?.stop()
      invalidateAllSearchTokenSchemaCaches()
      clearSearchTokenPresenceCache()
      process.env = originalEnv
    }
  })

  function makeEngine(encryptedFields: string[] = []) {
    const em = orm.em.fork()
    const encSvc = makeMockEncryptionService(encryptedFields)
    const fallback = { query: jest.fn() } as any
    const engine = new HybridQueryEngine(em, fallback, undefined, undefined, () => encSvc as any)
    return { em, engine, fallback }
  }

  test('prevents cross-field token mixing on multi-word $or (plaintext and encrypted) while matching single-field rows with partial dictionary', async () => {
    // 1. Plaintext path with missing `barcode` dictionary entry
    const { engine: plainEngine, fallback: plainFallback } = makeEngine([])
    const plainRes = await plainEngine.query<{ id: string }>(VARIANT_ENTITY, {
      tenantId: tenantPlain,
      organizationIds: [orgId],
      fields: ['id', 'name', 'sku'],
      filters: {
        $or: [
          { name: { $ilike: '%alpha beta%' } },
          { sku: { $ilike: '%alpha beta%' } },
          { barcode: { $ilike: '%alpha beta%' } },
        ],
      },
      page: { page: 1, pageSize: 20 },
    })

    expect(plainFallback.query).not.toHaveBeenCalled()
    expect(plainRes.items.map((r) => r.id).sort()).toEqual([idNameMatchPlain, idSkuMatchPlain].sort())
    expect(plainRes.items.map((r) => r.id)).not.toContain(idSplitPlain)
    expect(plainRes.total).toBe(2)

    // Explicit targeted check on ONLY idSplitPlain: MUST return 0 rows
    const splitOnlyPlain = await plainEngine.query<{ id: string }>(VARIANT_ENTITY, {
      tenantId: tenantPlain,
      organizationIds: [orgId],
      fields: ['id'],
      filters: {
        id: { $eq: idSplitPlain },
        $or: [
          { name: { $ilike: '%alpha beta%' } },
          { sku: { $ilike: '%alpha beta%' } },
        ],
      },
      page: { page: 1, pageSize: 20 },
    })
    expect(splitOnlyPlain.items).toEqual([])
    expect(splitOnlyPlain.total).toBe(0)

    // 2. Encrypted path (NO plaintext narrowing at all): proves GROUP BY entity_id, field
    // itself enforces per-field multi-word matching in PostgreSQL.
    const { engine: encEngine, fallback: encFallback } = makeEngine(['name', 'sku', 'barcode'])
    const encRes = await encEngine.query<{ id: string }>(VARIANT_ENTITY, {
      tenantId: tenantEnc,
      organizationIds: [orgId],
      fields: ['id'],
      decryptEncryptedFields: false,
      filters: {
        $or: [
          { name: { $ilike: '%alpha beta%' } },
          { sku: { $ilike: '%alpha beta%' } },
          { barcode: { $ilike: '%alpha beta%' } },
        ],
      },
      page: { page: 1, pageSize: 20 },
    })

    expect(encFallback.query).not.toHaveBeenCalled()
    expect(encRes.items.map((r) => r.id).sort()).toEqual([idNameMatchEnc, idSkuMatchEnc].sort())
    expect(encRes.items.map((r) => r.id)).not.toContain(idSplitEnc)
    expect(encRes.total).toBe(2)

    // 3. Single-word compact_v2 distinct path matches all three rows containing 'beta'
    const singleWordRes = await plainEngine.query<{ id: string }>(VARIANT_ENTITY, {
      tenantId: tenantPlain,
      organizationIds: [orgId],
      fields: ['id'],
      filters: {
        $or: [
          { name: { $ilike: '%beta%' } },
          { sku: { $ilike: '%beta%' } },
          { barcode: { $ilike: '%beta%' } },
        ],
      },
      page: { page: 1, pageSize: 20 },
    })
    expect(singleWordRes.items.map((r) => r.id).sort()).toEqual(
      [idSplitPlain, idNameMatchPlain, idSkuMatchPlain].sort(),
    )
    expect(singleWordRes.total).toBe(3)

    // 4. Zero resolved fields in search_token_fields -> fails closed to 0 rows
    const zeroResolved = await plainEngine.query<{ id: string }>(VARIANT_ENTITY, {
      tenantId: tenantPlain,
      organizationIds: [orgId],
      fields: ['id'],
      filters: {
        $or: [
          { barcode: { $ilike: '%alpha%' } },
          { description: { $ilike: '%alpha%' } },
        ],
      },
      page: { page: 1, pageSize: 20 },
    })
    expect(zeroResolved.items).toEqual([])
    expect(zeroResolved.total).toBe(0)
  })

  test('EXPLAIN executes a single search_tokens Semi Join without repeated per-branch SubPlans inside OR', async () => {
    const { em, engine } = makeEngine([])
    const db = em.getKysely<any>()
    const capturedQueries: Array<{ sql: string; parameters: readonly unknown[] }> = []

    const originalExecute = db.getExecutor().executeQuery.bind(db.getExecutor())
    const executor = db.getExecutor()
    const spy = jest.spyOn(executor, 'executeQuery').mockImplementation(async (compiledQuery: CompiledQuery) => {
      if (compiledQuery.sql.includes('"catalog_product_variants"')) {
        capturedQueries.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters })
      }
      return originalExecute(compiledQuery)
    })

    // Ensure engine.getDb() returns the same Kysely instance whose executor we spied on
    jest.spyOn(em, 'getKysely').mockReturnValue(db as any)

    try {
      const res = await engine.query<{ id: string }>(VARIANT_ENTITY, {
        tenantId: tenantPlain,
        organizationIds: [orgId],
        fields: ['id', 'name', 'sku', 'barcode'],
        filters: {
          $or: [
            { name: { $ilike: '%alpha beta%' } },
            { sku: { $ilike: '%alpha beta%' } },
            { barcode: { $ilike: '%alpha beta%' } },
          ],
        },
        page: { page: 1, pageSize: 20 },
      })
      expect(res.total).toBe(2)
    } finally {
      spy.mockRestore()
    }

    const selectQuery = capturedQueries.find((q) => !q.sql.includes('count(*)'))
    const countQuery = capturedQueries.find((q) => q.sql.includes('count(*)'))
    expect(selectQuery).toBeDefined()
    expect(countQuery).toBeDefined()

    for (const captured of [selectQuery!, countQuery!]) {
      // SQL structure: exactly 1 search_tokens subquery
      expect(captured.sql.match(/from "search_tokens"/g)).toHaveLength(1)

      const explainRes = await db.executeQuery<{ 'QUERY PLAN': Array<{ Plan: ExplainNode }> }>(
        CompiledQuery.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${captured.sql}`, [...captured.parameters]),
      )
      const rootPlan = explainRes.rows[0]?.['QUERY PLAN']?.[0]?.Plan
      expect(rootPlan).toBeDefined()

      const nodes = collectPlanNodes(rootPlan!)
      const searchTokenScans = nodes.filter((n) => n['Relation Name'] === 'search_tokens')
      expect(searchTokenScans).toHaveLength(1)

      // No repeated SubPlans attached to Filter: (... OR ... OR ...)
      const subPlanNodes = nodes.filter((n) => n['Parent Relationship'] === 'SubPlan')
      expect(subPlanNodes).toHaveLength(0)

      // PostgreSQL turns top-level b.id IN (SELECT ...) into a join against the deduplicated
      // search_tokens candidate set (Semi Join or Inner Join with Unique/HashAggregate) rather
      // than a per-row Filter SubPlan, and probes catalog_product_variants via primary key.
      const variantScans = nodes.filter((n) => n['Relation Name'] === 'catalog_product_variants')
      expect(variantScans).toHaveLength(1)
      expect(variantScans[0]?.['Node Type']).toMatch(/Index Scan|Index Only Scan|Bitmap Heap Scan/)
      expect(variantScans[0]?.['Actual Rows']).toBeLessThanOrEqual(5)
      const joinNodes = nodes.filter(
        (n) => n['Join Type'] === 'Semi' || (n['Join Type'] === 'Inner' && (n['Node Type'] === 'Nested Loop' || n['Node Type'] === 'Hash Join' || n['Node Type'] === 'Merge Join')),
      )
      expect(joinNodes.length).toBeGreaterThanOrEqual(1)
    }
  })

  test('legacy single-field SearchTokenProvider without buildMultiFieldPositiveSubquery preserves matches in later $or branches', async () => {
    const stockProvider = getActiveSearchTokenProvider()
    const legacyProvider = {
      ...stockProvider,
      buildMultiFieldPositiveSubquery: undefined,
    }
    registerDefaultSearchTokenProviderFactory(() => legacyProvider)

    try {
      const { engine } = makeEngine([])
      const res = await engine.query<{ id: string }>(VARIANT_ENTITY, {
        tenantId: tenantPlain,
        organizationIds: [orgId],
        fields: ['id', 'name', 'sku', 'barcode'],
        filters: {
          $or: [
            { name: { $ilike: '%alpha beta%' } },
            { sku: { $ilike: '%alpha beta%' } },
            { barcode: { $ilike: '%alpha beta%' } },
          ],
        },
        page: { page: 1, pageSize: 20 },
      })
      // Must return both the first-branch (`name`) match and the second-branch (`sku`) match,
      // while still rejecting the cross-field split row.
      expect(res.items.map((row) => row.id).sort()).toEqual([idNameMatchPlain, idSkuMatchPlain].sort())
      expect(res.total).toBe(2)

      // Match exclusively in the second ($or) branch (`sku`)
      const skuOnly = await engine.query<{ id: string }>(VARIANT_ENTITY, {
        tenantId: tenantPlain,
        organizationIds: [orgId],
        fields: ['id', 'name', 'sku'],
        filters: {
          $or: [
            { name: { $ilike: '%beta-001%' } },
            { sku: { $ilike: '%beta-001%' } },
          ],
        },
        page: { page: 1, pageSize: 20 },
      })
      expect(skuOnly.items.map((row) => row.id)).toEqual([idSplitPlain])
      expect(skuOnly.total).toBe(1)
    } finally {
      resetSearchTokenProviderRegistryForTests()
    }
  })
})
