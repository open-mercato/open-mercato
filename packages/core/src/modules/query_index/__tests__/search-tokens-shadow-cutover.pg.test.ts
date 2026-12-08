/** @jest-environment node */
/**
 * End-to-end real-PostgreSQL verification of Phase 2 (#11831) online shadow-table cutover:
 * 1. Fresh/empty legacy `search_tokens` fast-path replacement + strict migration idempotency.
 * 2. Populated legacy `search_tokens` online migration (`dual_write`, untouched legacy table),
 *    live dual-write under shared transaction advisory lock, resumable batched backfill with
 *    policy enforcement + non-UUID skip + catch-up sweep, invalid index stub recovery via
 *    `DROP INDEX CONCURRENTLY` + `CREATE INDEX CONCURRENTLY`, atomic `swapSearchTokensTables`
 *    (PK constraint + 4 legacy index renames + canonical index names), live-process auto-flip
 *    without restart (`withSearchTokenStorageModeRetry`), `dropLegacySearchTokensTable`, and
 *    per-tenant key rotation + `rekeySearchTokens` convergence.
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import { Pool } from 'pg'
import { generateDek } from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import {
  clearSearchTokenKeyCache,
  hashSearchToken,
  resolveSearchTokenReadKeys,
  resolveSearchTokenWriteKey,
  resolveSearchTokenWriteKeySet,
  SEARCH_TOKEN_SYSTEM_KEY_ID,
} from '@open-mercato/shared/lib/search/tokenKey'
import { clearSearchTokenDictionaryCache, ensureSearchTokenEntityTypeId } from '@open-mercato/shared/lib/search/dictionary'
import { clearSearchFieldPolicyCache } from '@open-mercato/shared/lib/search/fieldPolicy'
import {
  detectSearchTokenStorageMode,
  invalidateAllSearchTokenSchemaCaches,
} from '@open-mercato/shared/lib/search/storageMode'
import { findEntityIdsBySearchTokens } from '@open-mercato/shared/lib/search/tokenLookup'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { AttachmentDocumentSection } from '@open-mercato/core/modules/attachments/data/entities'
import { CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import customersSearchConfig from '@open-mercato/core/modules/customers/search'
import * as queryIndexEntities from '../data/entities'
import { Migration20261208000000_query_index_compact_search_tokens } from '../migrations/Migration20261208000000_query_index_compact_search_tokens'
import {
  acquireSearchTokenShadowLock,
  deleteSearchTokensForRecord,
  replaceSearchTokensForRecord,
} from '../lib/search-tokens'
import {
  backfillSearchTokens,
  buildSearchTokenIndexes,
  dropLegacySearchTokensTable,
  getSearchTokensStatus,
  rekeySearchTokens,
  swapSearchTokensTables,
} from '../lib/search-tokens-backfill'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_SEARCH_TOKENS_PG_URL
const describePostgres = PG_URL ? describe : describe.skip

const CUSTOMER_ENTITY = 'customers:customer_entity'
const FIXTURE_ENTITY_IDS = {
  customers: {
    customer_entity: CUSTOMER_ENTITY,
  },
}

function createLegacySearchTokensDdl(): string[] {
  return [
    `create table "search_tokens" (
      "id" uuid not null default gen_random_uuid(),
      "entity_type" text not null,
      "entity_id" text not null,
      "organization_id" uuid null,
      "tenant_id" uuid null,
      "field" text not null,
      "token_hash" text not null,
      "token" text null,
      "created_at" timestamptz(6) not null default now(),
      constraint "search_tokens_pkey" primary key ("id")
    );`,
    `create index "search_tokens_lookup_idx" on "search_tokens" ("entity_type", "field", "token_hash", "tenant_id", "organization_id");`,
    `create index "search_tokens_entity_idx" on "search_tokens" ("entity_type", "entity_id");`,
    `create index "search_tokens_presence_idx" on "search_tokens" ("entity_type", "tenant_id", "organization_id");`,
    `create index "search_tokens_tenant_token_hash_idx" on "search_tokens" ("tenant_id", "token_hash");`,
  ]
}

async function runCompactMigration(db: Kysely<any>) {
  const migration = new Migration20261208000000_query_index_compact_search_tokens(
    null as any,
    null as any,
  )
  const queries: string[] = []
  ;(migration as any).addSql = (statement: string) => {
    queries.push(statement)
  }
  await migration.up()
  for (const statement of queries) {
    await sql.raw(statement).execute(db)
  }
}

function createRotatableKms(): {
  kms: KmsService
  rotate: (tenantId: string) => { previousKey: string; newKey: string }
  getActiveKey: (tenantId: string) => string
  getPreviousKey: (tenantId: string) => string | null
} {
  const active = new Map<string, string>()
  const previous = new Map<string, string>()

  const getOrCreate = (tenantId: string): string => {
    const existing = active.get(tenantId)
    if (existing) return existing
    const created = generateDek()
    active.set(tenantId, created)
    return created
  }

  const kms: KmsService = {
    isHealthy: () => true,
    isConfigured: () => true,
    async getTenantDek(tenantId: string): Promise<TenantDek | null> {
      const key = active.get(tenantId)
      if (!key) return null
      return { tenantId, key, fetchedAt: Date.now() }
    },
    async createTenantDek(tenantId: string): Promise<TenantDek | null> {
      const key = getOrCreate(tenantId)
      return { tenantId, key, fetchedAt: Date.now() }
    },
    async getTenantReadDeks(tenantId: string): Promise<TenantDek[]> {
      const result: TenantDek[] = []
      const cur = active.get(tenantId)
      if (cur) result.push({ tenantId, key: cur, fetchedAt: Date.now() })
      const prev = previous.get(tenantId)
      if (prev) result.push({ tenantId, key: prev, fetchedAt: Date.now() - 60_000 })
      return result
    },
  }

  return {
    kms,
    rotate: (tenantId: string) => {
      const prevKey = getOrCreate(tenantId)
      const nextKey = generateDek()
      previous.set(tenantId, prevKey)
      active.set(tenantId, nextKey)
      clearSearchTokenKeyCache()
      return { previousKey: prevKey, newKey: nextKey }
    },
    getActiveKey: (tenantId: string) => getOrCreate(tenantId),
    getPreviousKey: (tenantId: string) => previous.get(tenantId) ?? null,
  }
}

describePostgres('Phase 2 search_tokens shadow migration, live cutover & rekey on PostgreSQL (#11831)', () => {
  const originalEnv = { ...process.env }
  let previousSearchConfigs: ReturnType<typeof getSearchModuleConfigs>
  let previousEntityIds: ReturnType<typeof getEntityIds>
  const createdSchemas: string[] = []

  beforeAll(() => {
    previousSearchConfigs = getSearchModuleConfigs()
    previousEntityIds = getEntityIds(false)
    registerSearchModuleConfigs([customersSearchConfig])
    registerEntityIds(FIXTURE_ENTITY_IDS)
    clearSearchFieldPolicyCache()
  })

  afterAll(async () => {
    process.env = { ...originalEnv }
    registerSearchModuleConfigs(previousSearchConfigs)
    registerEntityIds(previousEntityIds)
    clearSearchFieldPolicyCache()
    clearSearchTokenKeyCache()
    invalidateAllSearchTokenSchemaCaches()
    if (PG_URL && createdSchemas.length) {
      const admin = new Pool({ connectionString: PG_URL })
      try {
        for (const schemaName of createdSchemas) {
          await admin.query(`drop schema if exists "${schemaName}" cascade`)
        }
      } finally {
        await admin.end()
      }
    }
  })

  beforeEach(() => {
    process.env = { ...originalEnv }
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    clearSearchTokenKeyCache()
    clearSearchTokenDictionaryCache()
    invalidateAllSearchTokenSchemaCaches()
  })

  async function initSchemaOrm(prefix: string, extraEntities: any[] = []) {
    const schemaName = `${prefix}_${randomUUID().replaceAll('-', '')}`
    createdSchemas.push(schemaName)
    const admin = new Pool({ connectionString: PG_URL })
    try {
      await admin.query(`create schema "${schemaName}"`)
    } finally {
      await admin.end()
    }
    const entityClasses = Object.values(queryIndexEntities).filter(
      (entry) => typeof entry === 'function' && entry.name !== 'SearchToken',
    )
    const orm = await MikroORM.init({
      entities: [CustomerEntity, ...extraEntities, ...entityClasses, CustomFieldDef, CustomFieldValue, EncryptionMap],
      clientUrl: PG_URL,
      schema: schemaName,
      driverOptions: { options: `-c search_path=${schemaName}` },
    })
    await orm.schema.create()
    return { orm, schemaName }
  }

  test('empty legacy search_tokens is replaced in-place by Migration20261208000000 and is strictly idempotent', async () => {
    const { orm } = await initSchemaOrm('st_empty')
    try {
      const db = orm.em.getKysely<any>()
      for (const stmt of createLegacySearchTokensDdl()) {
        await sql.raw(stmt).execute(db)
      }

      expect(await detectSearchTokenStorageMode(db, { forceRefresh: true })).toBe('legacy_v1')

      await runCompactMigration(db)
      expect(await detectSearchTokenStorageMode(db, { forceRefresh: true })).toBe('compact_v2')

      const cols = await sql<{ column_name: string; data_type: string }>`
        select column_name, data_type
        from information_schema.columns
        where table_schema = current_schema() and table_name = 'search_tokens'
        order by ordinal_position
      `.execute(db)
      expect(cols.rows).toEqual([
        { column_name: 'token_hash', data_type: 'bigint' },
        { column_name: 'created_at', data_type: 'timestamp with time zone' },
        { column_name: 'tenant_id', data_type: 'uuid' },
        { column_name: 'organization_id', data_type: 'uuid' },
        { column_name: 'entity_id', data_type: 'uuid' },
        { column_name: 'field', data_type: 'integer' },
        { column_name: 'entity_type', data_type: 'smallint' },
        { column_name: 'key_version', data_type: 'smallint' },
      ])

      const indexes = await sql<{ indexname: string; indexdef: string }>`
        select indexname, indexdef
        from pg_indexes
        where schemaname = current_schema() and tablename = 'search_tokens'
        order by indexname
      `.execute(db)
      expect(indexes.rows.map((r) => r.indexname)).toEqual([
        'search_tokens_covering_lookup_idx',
        'search_tokens_entity_idx',
        'search_tokens_presence_idx',
      ])
      expect(indexes.rows[0]?.indexdef).toContain('INCLUDE (entity_id)')

      // Second run must be a strict no-op.
      await runCompactMigration(db)
      const status = await getSearchTokensStatus(orm.em)
      expect(status.storageMode).toBe('compact_v2')
      expect(status.tables.hasShadowTable).toBe(false)
      expect(status.tables.hasLegacyTable).toBe(false)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  test('populated legacy search_tokens executes full online shadow cutover, auto-flip, legacy drop, and tenant rekey', async () => {
    const { orm } = await initSchemaOrm('st_cutover')
    const kmsHarness = createRotatableKms()
    try {
      const db = orm.em.getKysely<any>()
      for (const stmt of createLegacySearchTokensDdl()) {
        await sql.raw(stmt).execute(db)
      }

      const tenantA = randomUUID()
      const tenantB = randomUUID()
      const orgA = randomUUID()
      const orgB = randomUUID()
      const custA1 = randomUUID()
      const custA2 = randomUUID()
      const custA3 = randomUUID()
      const custB1 = randomUUID()

      // Provision initial DEKs for both tenants
      await kmsHarness.kms.createTenantDek!(tenantA)
      await kmsHarness.kms.createTenantDek!(tenantB)

      // Seed customer records in base table (including Azerbaijani Əli and plaintext enum `status`)
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custA1,
        kind: 'person',
        displayName: 'Əli Məmmədov',
        primaryEmail: 'ali@acme.example',
        status: 'active',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: custA2,
        kind: 'company',
        displayName: 'Nordic Freight Systems',
        primaryEmail: 'dispatch@nordic.example',
        status: 'prospect',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: custA3,
        kind: 'person',
        displayName: 'Live DualWrite Contact',
        primaryEmail: 'live@acme.example',
        status: 'active',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: custB1,
        kind: 'person',
        displayName: 'TenantB Isolated Person',
        primaryEmail: 'tenantb@other.example',
        status: 'active',
        tenantId: tenantB,
        organizationId: orgB,
        isActive: true,
      })
      await em.flush()

      // Seed legacy search_tokens so Migration20261208000000 takes the populated shadow-table path
      await sql`
        insert into search_tokens (entity_type, entity_id, organization_id, tenant_id, field, token_hash, token)
        values (${CUSTOMER_ENTITY}, ${custA1}, ${orgA}::uuid, ${tenantA}::uuid, 'display_name', 'legacy-sha256-hash', 'legacy')
      `.execute(db)

      // 1. Run migration on populated legacy table -> enters dual_write without touching legacy search_tokens
      await runCompactMigration(db)
      const modeAfterMigration = await detectSearchTokenStorageMode(db, { forceRefresh: true })
      expect(modeAfterMigration).toBe('legacy_v1_with_shadow')

      const legacyCountAfterMigration = await sql<{ cnt: string }>`select count(*)::text as cnt from search_tokens`.execute(db)
      expect(Number(legacyCountAfterMigration.rows[0]?.cnt)).toBe(1)

      const statusDualWrite = await getSearchTokensStatus(orm.em)
      expect(statusDualWrite.storageMode).toBe('legacy_v1_with_shadow')
      expect(statusDualWrite.phase).toBe('dual_write')
      expect(statusDualWrite.tables.hasShadowTable).toBe(true)

      // 2. Live dual-write writes to BOTH search_tokens (legacy) and search_tokens_v2 (compact)
      await replaceSearchTokensForRecord(db, {
        entityType: CUSTOMER_ENTITY,
        recordId: custA3,
        tenantId: tenantA,
        organizationId: orgA,
        doc: {
          display_name: 'Live DualWrite Contact',
          primary_email: 'live@acme.example',
          status: 'active',
          search_text: 'Live DualWrite Contact active',
        },
        encryptedFields: new Set(),
        guardCiphertext: false,
        keyDeps: { kmsService: kmsHarness.kms },
      })

      const legacyLiveRows = await sql<{ field: string }>`
        select distinct field from search_tokens where entity_id = ${custA3}
      `.execute(db)
      expect(legacyLiveRows.rows.map((r) => r.field).sort()).toEqual(['display_name', 'primary_email'])

      const shadowLiveRows = await sql<{ entity_id: string; key_version: number }>`
        select entity_id, key_version from search_tokens_v2 where entity_id = ${custA3}::uuid
      `.execute(db)
      expect(shadowLiveRows.rows.length).toBeGreaterThan(0)
      expect(shadowLiveRows.rows[0]?.key_version).toBeGreaterThan(0)

      // 3a. Guardrail: refuse buildSearchTokenIndexes before backfill has run (dual_write phase)
      await expect(buildSearchTokenIndexes(orm.em, { concurrently: true })).rejects.toThrow(/Run search-tokens:backfill first/i)

      // 3. Backfill with tiny batchSize (2), skipIndexes: true so we test buildSearchTokenIndexes separately
      const eventsEmitted: Array<{ name: string; payload: unknown }> = []
      const eventBus = {
        emitEvent: async (name: string, payload: unknown) => {
          eventsEmitted.push({ name, payload })
        },
      }
      const backfillResult = await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        batchSize: 2,
        partitions: 2,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
        eventBus,
      })
      expect(backfillResult.targetTable).toBe('search_tokens_v2')
      expect(backfillResult.rowsScanned).toBe(4)
      expect(backfillResult.rowsWritten).toBeGreaterThanOrEqual(3)

      // Verify policy: zero `search_text` or plaintext `status` entries in dictionary or shadow table
      const dictFields = await sql<{ name: string }>`select name from search_token_fields order by name`.execute(db)
      expect(dictFields.rows.map((r) => r.name)).not.toContain('search_text')
      expect(dictFields.rows.map((r) => r.name)).not.toContain('status')

      // 4. Build CONCURRENTLY indexes (including recovery from an existing valid/stub index)
      const indexResult = await buildSearchTokenIndexes(orm.em, { concurrently: true })
      expect(indexResult.phase).toBe('ready_to_swap')
      expect(indexResult.indexesBuilt).toEqual(
        expect.arrayContaining(['search_tokens_v2_covering_lookup_idx', 'search_tokens_v2_presence_idx']),
      )

      // 5. Warm reader storage-mode cache BEFORE swap so we prove live process auto-flips without restart
      expect(await detectSearchTokenStorageMode(db)).toBe('legacy_v1_with_shadow')

      // 6. Atomic swap
      const swapResult = await swapSearchTokensTables(orm.em, {
        dropLegacy: false,
        lockTimeoutMs: 5000,
        retries: 2,
        eventBus,
      })
      expect(swapResult.swapped).toBe(true)
      expect(swapResult.legacyDropped).toBe(false)
      expect(eventsEmitted.some((e) => e.name === 'query_index.search_token.swapped')).toBe(true)

      // Verify canonical index names on `search_tokens` and renamed PK + legacy indexes on `search_tokens_legacy`
      const compactIndexes = await sql<{ indexname: string }>`
        select indexname from pg_indexes where schemaname = current_schema() and tablename = 'search_tokens' order by indexname
      `.execute(db)
      expect(compactIndexes.rows.map((r) => r.indexname)).toEqual([
        'search_tokens_covering_lookup_idx',
        'search_tokens_entity_idx',
        'search_tokens_presence_idx',
      ])

      const legacyIndexes = await sql<{ indexname: string }>`
        select indexname from pg_indexes where schemaname = current_schema() and tablename = 'search_tokens_legacy' order by indexname
      `.execute(db)
      expect(legacyIndexes.rows.map((r) => r.indexname)).toEqual([
        'search_tokens_legacy_entity_idx',
        'search_tokens_legacy_lookup_idx',
        'search_tokens_legacy_pkey',
        'search_tokens_legacy_presence_idx',
        'search_tokens_legacy_tenant_token_hash_idx',
      ])

      // 7. Live process auto-flip WITHOUT manually invalidating storage-mode cache!
      // Calling findEntityIdsBySearchTokens hits schema mismatch against now-compact search_tokens,
      // auto-invalidates caches, and retries in compact_v2 mode.
      const matchedAli = await findEntityIdsBySearchTokens({
        db,
        entityType: CUSTOMER_ENTITY,
        query: 'Eli Memmedov',
        fields: ['display_name'],
        scope: { tenantId: tenantA, organizationIds: [orgA] },
        config: resolveSearchConfig(),
        keyDeps: { kmsService: kmsHarness.kms },
      })
      expect(matchedAli).toEqual({ matched: true, ids: [custA1] })

      const matchedLive = await findEntityIdsBySearchTokens({
        db,
        entityType: CUSTOMER_ENTITY,
        query: 'DualWrite',
        fields: ['display_name'],
        scope: { tenantId: tenantA, organizationIds: [orgA] },
        config: resolveSearchConfig(),
        keyDeps: { kmsService: kmsHarness.kms },
      })
      expect(matchedLive).toEqual({ matched: true, ids: [custA3] })

      // Verify cross-tenant isolation: Tenant A cannot see Tenant B
      const crossTenant = await findEntityIdsBySearchTokens({
        db,
        entityType: CUSTOMER_ENTITY,
        query: 'Isolated',
        fields: ['display_name'],
        scope: { tenantId: tenantA, organizationIds: [orgA] },
        config: resolveSearchConfig(),
        keyDeps: { kmsService: kmsHarness.kms },
      })
      expect(crossTenant).toEqual({ matched: true, ids: [] })

      const createdAfterCutover = randomUUID()
      await sql`update customer_entities set display_name = 'Updated After Cutover' where id = ${custA1}::uuid`.execute(db)
      await sql`delete from customer_entities where id = ${custA3}::uuid`.execute(db)
      await sql`
        insert into customer_entities (id, tenant_id, organization_id, kind, display_name, status, is_active, created_at, updated_at)
        values (${createdAfterCutover}::uuid, ${tenantA}::uuid, ${orgA}::uuid, 'person', 'Created After Cutover', 'active', true, now(), now())
      `.execute(db)

      await db.transaction().execute(async (trx) => {
        await sql`alter table search_tokens rename to search_tokens_v2`.execute(trx)
        for (const suffix of ['covering_lookup_idx', 'entity_idx', 'presence_idx']) {
          await sql`alter index ${sql.id('search_tokens_' + suffix)} rename to ${sql.id('search_tokens_v2_' + suffix)}`.execute(trx)
        }
        await sql`alter table search_tokens_legacy rename to search_tokens`.execute(trx)
        await sql`alter table search_tokens rename constraint search_tokens_legacy_pkey to search_tokens_pkey`.execute(trx)
        for (const suffix of ['lookup_idx', 'entity_idx', 'tenant_token_hash_idx', 'presence_idx']) {
          await sql`alter index ${sql.id('search_tokens_legacy_' + suffix)} rename to ${sql.id('search_tokens_' + suffix)}`.execute(trx)
        }
        await sql`
          update search_token_backfill_state
          set phase = 'dual_write', completed_at = null, error_message = null, updated_at = now()
          where scope_key = '__migration__'
        `.execute(trx)
        await sql`
          delete from search_token_backfill_state
          where scope_key <> '__migration__' and scope_key not like 'rekey:%'
        `.execute(trx)
        await sql`truncate search_tokens`.execute(trx)
      })

      invalidateAllSearchTokenSchemaCaches()
      const statusAfterRollback = await getSearchTokensStatus(orm.em)
      expect(statusAfterRollback.storageMode).toBe('legacy_v1_with_shadow')
      expect(statusAfterRollback.phase).toBe('dual_write')
      expect(statusAfterRollback.backfill.totalPartitions).toBe(0)
      expect(statusAfterRollback.backfill.completedPartitions).toBe(0)
      await expect(buildSearchTokenIndexes(orm.em, { concurrently: false }))
        .rejects.toThrow(/Run search-tokens:backfill first/i)
      await expect(swapSearchTokensTables(orm.em))
        .rejects.toThrow(/Run search-tokens:backfill first/i)

      const currentCustomers = await sql<{
        id: string
        tenant_id: string
        organization_id: string
        display_name: string
      }>`select id, tenant_id, organization_id, display_name from customer_entities`.execute(db)
      for (const current of currentCustomers.rows) {
        await replaceSearchTokensForRecord(db, {
          entityType: CUSTOMER_ENTITY,
          recordId: current.id,
          tenantId: current.tenant_id,
          organizationId: current.organization_id,
          doc: { display_name: current.display_name },
          encryptedFields: new Set(),
          keyDeps: { kmsService: kmsHarness.kms },
        })
      }

      const assertRollbackSearch = async () => {
        const search = (query: string) => findEntityIdsBySearchTokens({
          db,
          entityType: CUSTOMER_ENTITY,
          query,
          fields: ['display_name'],
          scope: { tenantId: tenantA, organizationIds: [orgA] },
          config: resolveSearchConfig(),
          keyDeps: { kmsService: kmsHarness.kms },
        })
        expect(await search('Updated')).toEqual({ matched: true, ids: [custA1] })
        expect(await search('Created')).toEqual({ matched: true, ids: [createdAfterCutover] })
        expect(await search('DualWrite')).toEqual({ matched: true, ids: [] })
      }
      await assertRollbackSearch()

      await sql`truncate search_tokens_v2`.execute(db)
      await expect(swapSearchTokensTables(orm.em))
        .rejects.toThrow(/Run search-tokens:backfill first/i)
      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em)
      await assertRollbackSearch()

      // 8. Drop legacy table
      const dropResult = await dropLegacySearchTokensTable(orm.em)
      expect(dropResult.dropped).toBe(true)
      const statusAfterDrop = await getSearchTokensStatus(orm.em)
      expect(statusAfterDrop.tables.hasLegacyTable).toBe(false)
      expect(statusAfterDrop.storageMode).toBe('compact_v2')

      // 9. Tenant key rotation + dual-key read + batched rekey convergence
      const oldTenantAKey = await resolveSearchTokenWriteKey({ tenantId: tenantA }, { kmsService: kmsHarness.kms })
      const oldTenantBKey = await resolveSearchTokenWriteKey({ tenantId: tenantB }, { kmsService: kmsHarness.kms })
      kmsHarness.rotate(tenantA)
      const newTenantAKey = await resolveSearchTokenWriteKey({ tenantId: tenantA }, { kmsService: kmsHarness.kms })
      expect(newTenantAKey.keyVersion).not.toBe(oldTenantAKey.keyVersion)

      // Before rekey: dual-key read returns both plaintext & encrypted domains per DEK (4 keys during rotation)
      const readKeysDual = await resolveSearchTokenReadKeys({ tenantId: tenantA }, { kmsService: kmsHarness.kms })
      expect(readKeysDual.map((k) => k.keyVersion)).toEqual([
        newTenantAKey.keyVersion,
        newTenantAKey.keyVersion,
        oldTenantAKey.keyVersion,
        oldTenantAKey.keyVersion,
      ])
      const readKeysPlaintextOnly = await resolveSearchTokenReadKeys(
        { tenantId: tenantA },
        { kmsService: kmsHarness.kms },
        { domains: ['plaintext'] },
      )
      expect(readKeysPlaintextOnly.map((k) => k.keyVersion)).toEqual([newTenantAKey.keyVersion, oldTenantAKey.keyVersion])
      const beforeRekeyMatch = await findEntityIdsBySearchTokens({
        db,
        entityType: CUSTOMER_ENTITY,
        query: 'Nordic Freight',
        fields: ['display_name'],
        scope: { tenantId: tenantA, organizationIds: [orgA] },
        config: resolveSearchConfig(),
        keyDeps: { kmsService: kmsHarness.kms },
      })
      expect(beforeRekeyMatch).toEqual({ matched: true, ids: [custA2] })

      // Run rekeySearchTokens for tenantA with tiny batchSize = 1
      const rekeyResult = await rekeySearchTokens(orm.em, {
        tenantId: tenantA,
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        kmsService: kmsHarness.kms,
        eventBus,
      })
      expect(rekeyResult.targetKeyVersion).toBe(newTenantAKey.keyVersion)
      expect(rekeyResult.recordsRekeyed).toBe(3)
      expect(eventsEmitted.some((e) => e.name === 'query_index.search_token.rekeyed')).toBe(true)

      // Verify key_version convergence: all Tenant A rows have newTenantAKey.keyVersion, Tenant B untouched!
      const versionsA = await sql<{ key_version: number }>`
        select distinct key_version from search_tokens where tenant_id = ${tenantA}::uuid
      `.execute(db)
      expect(versionsA.rows.map((r) => Number(r.key_version))).toEqual([newTenantAKey.keyVersion])

      const versionsB = await sql<{ key_version: number }>`
        select distinct key_version from search_tokens where tenant_id = ${tenantB}::uuid
      `.execute(db)
      expect(versionsB.rows.map((r) => Number(r.key_version))).toEqual([oldTenantBKey.keyVersion])

      // Verify search works with ONLY the new key (no previous key in history!)
      const singleKeyKms: KmsService = {
        ...kmsHarness.kms,
        async getTenantReadDeks(tid: string) {
          const cur = await kmsHarness.kms.getTenantDek(tid)
          return cur ? [cur] : []
        },
      }
      clearSearchTokenKeyCache()
      const afterRekeyMatch = await findEntityIdsBySearchTokens({
        db,
        entityType: CUSTOMER_ENTITY,
        query: 'Nordic Freight',
        fields: ['display_name'],
        scope: { tenantId: tenantA, organizationIds: [orgA] },
        config: resolveSearchConfig(),
        keyDeps: { kmsService: singleKeyKms },
      })
      expect(afterRekeyMatch).toEqual({ matched: true, ids: [custA2] })

      const finalStatus = await getSearchTokensStatus(orm.em)
      expect(finalStatus.keyVersions.some((kv) => kv.tenantId === tenantA && kv.keyVersion === newTenantAKey.keyVersion)).toBe(true)
    } finally {
      await orm.close(true)
    }
  }, 120_000)

  async function initDualWriteCustomerFixture(prefix: string, extraEntities: any[] = []) {
    const { orm, schemaName } = await initSchemaOrm(prefix, extraEntities)
    const db = orm.em.getKysely<any>()
    const kmsHarness = createRotatableKms()
    for (const stmt of createLegacySearchTokensDdl()) {
      await sql.raw(stmt).execute(db)
    }

    const tenantId = randomUUID()
    const orgId = randomUUID()
    await kmsHarness.kms.createTenantDek!(tenantId)

    // Seed one legacy search_tokens row so the compact migration enters `legacy_v1_with_shadow`.
    await sql`
      insert into search_tokens (entity_type, entity_id, organization_id, tenant_id, field, token_hash, token)
      values (${CUSTOMER_ENTITY}, ${randomUUID()}, ${orgId}::uuid, ${tenantId}::uuid, 'display_name', 'legacy-seed-hash', 'legacy')
    `.execute(db)

    await runCompactMigration(db)
    expect(await detectSearchTokenStorageMode(db, { forceRefresh: true })).toBe('legacy_v1_with_shadow')

    const writeKey = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
    return { orm, db, schemaName, kmsHarness, tenantId, orgId, writeKey }
  }

  async function readShadowHashesForRecord(
    db: Kysely<any>,
    recordId: string,
  ): Promise<Set<string>> {
    const rows = await sql<{ token_hash: string }>`
      select token_hash::text as token_hash
      from search_tokens_v2
      where entity_id = ${recordId}::uuid
    `.execute(db)
    return new Set(rows.rows.map((r) => r.token_hash))
  }

  test('lock-before-read interleaving (a): concurrent edit after candidate enumeration writes fresh tokens without restoring stale pre-edit tokens', async () => {
    const { orm, db, kmsHarness, tenantId, orgId, writeKey } = await initDualWriteCustomerFixture('st_interleave_edit')
    try {
      const custEdit = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custEdit,
        kind: 'person',
        displayName: 'BeforeEdit Alpha',
        primaryEmail: 'before@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      let interleaved = false
      const result = await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
        onCandidatesEnumerated: async ({ phase, candidateIds }) => {
          if (phase !== 'partition' || interleaved || !candidateIds.includes(custEdit)) return
          interleaved = true
          await sql`
            update customer_entities
            set display_name = 'AfterEdit Omega',
                primary_email = 'after@acme.example',
                updated_at = now()
            where id = ${custEdit}::uuid
          `.execute(db)
          await replaceSearchTokensForRecord(db, {
            entityType: CUSTOMER_ENTITY,
            recordId: custEdit,
            tenantId,
            organizationId: orgId,
            doc: {
              display_name: 'AfterEdit Omega',
              primary_email: 'after@acme.example',
              status: 'active',
            },
            encryptedFields: new Set(),
            guardCiphertext: false,
            keyDeps: { kmsService: kmsHarness.kms },
          })
        },
      })

      expect(interleaved).toBe(true)
      expect(result.rowsScanned).toBe(1)
      expect(result.rowsCleared).toBe(0)

      const hashes = await readShadowHashesForRecord(db, custEdit)
      expect(hashes.has(hashSearchToken('afteredit', writeKey).hash)).toBe(true)
      expect(hashes.has(hashSearchToken('omega', writeKey).hash)).toBe(true)
      expect(hashes.has(hashSearchToken('beforeedit', writeKey).hash)).toBe(false)
      expect(hashes.has(hashSearchToken('alpha', writeKey).hash)).toBe(false)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  test('lock-before-read interleaving (b): concurrent hard deletes (after live deleteSearchTokensForRecord and with pre-existing shadow rows) leave zero shadow tokens', async () => {
    const { orm, db, kmsHarness, tenantId, orgId, writeKey } = await initDualWriteCustomerFixture('st_interleave_del')
    try {
      const custAfterLiveDelete = randomUUID()
      const custWithPreexistingShadow = randomUUID()
      const custSurvivor = randomUUID()

      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custAfterLiveDelete,
        kind: 'person',
        displayName: 'DoomedAfterLiveDelete',
        primaryEmail: 'doomed1@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: custWithPreexistingShadow,
        kind: 'person',
        displayName: 'DoomedWithStaleShadow',
        primaryEmail: 'doomed2@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: custSurvivor,
        kind: 'person',
        displayName: 'SurvivingContact',
        primaryEmail: 'survivor@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      // Seed shadow tokens for both records that will be hard-deleted mid-backfill.
      await replaceSearchTokensForRecord(db, {
        entityType: CUSTOMER_ENTITY,
        recordId: custAfterLiveDelete,
        tenantId,
        organizationId: orgId,
        doc: { display_name: 'DoomedAfterLiveDelete', primary_email: 'doomed1@acme.example' },
        encryptedFields: new Set(),
        guardCiphertext: false,
        keyDeps: { kmsService: kmsHarness.kms },
      })
      await replaceSearchTokensForRecord(db, {
        entityType: CUSTOMER_ENTITY,
        recordId: custWithPreexistingShadow,
        tenantId,
        organizationId: orgId,
        doc: { display_name: 'DoomedWithStaleShadow', primary_email: 'doomed2@acme.example' },
        encryptedFields: new Set(),
        guardCiphertext: false,
        keyDeps: { kmsService: kmsHarness.kms },
      })
      expect((await readShadowHashesForRecord(db, custAfterLiveDelete)).size).toBeGreaterThan(0)
      expect((await readShadowHashesForRecord(db, custWithPreexistingShadow)).size).toBeGreaterThan(0)

      let deletedWithLiveHook = false
      let deletedWithStaleShadow = false
      const result = await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
        onCandidatesEnumerated: async ({ phase, candidateIds }) => {
          if (phase !== 'partition') return
          if (!deletedWithLiveHook && candidateIds.includes(custAfterLiveDelete)) {
            deletedWithLiveHook = true
            await sql`delete from customer_entities where id = ${custAfterLiveDelete}::uuid`.execute(db)
            await deleteSearchTokensForRecord(db, {
              entityType: CUSTOMER_ENTITY,
              recordId: custAfterLiveDelete,
              tenantId,
              organizationId: orgId,
            })
            expect((await readShadowHashesForRecord(db, custAfterLiveDelete)).size).toBe(0)
          }
          if (!deletedWithStaleShadow && candidateIds.includes(custWithPreexistingShadow)) {
            deletedWithStaleShadow = true
            // Hard-delete base row without deleting shadow rows; backfill must clear them.
            await sql`delete from customer_entities where id = ${custWithPreexistingShadow}::uuid`.execute(db)
            expect((await readShadowHashesForRecord(db, custWithPreexistingShadow)).size).toBeGreaterThan(0)
          }
        },
      })

      expect(deletedWithLiveHook).toBe(true)
      expect(deletedWithStaleShadow).toBe(true)
      expect(result.rowsScanned).toBe(3)
      expect(result.rowsWritten).toBe(1)
      expect(result.rowsCleared).toBe(2)

      expect((await readShadowHashesForRecord(db, custAfterLiveDelete)).size).toBe(0)
      expect((await readShadowHashesForRecord(db, custWithPreexistingShadow)).size).toBe(0)
      const survivorHashes = await readShadowHashesForRecord(db, custSurvivor)
      expect(survivorHashes.has(hashSearchToken('survivingcontact', writeKey).hash)).toBe(true)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  test('lock-before-read interleaving (c): concurrent rewrite yielding zero tokens clears shadow tokens and never reinserts stale ones', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_interleave_zero')
    try {
      const custZeroWithLive = randomUUID()
      const custZeroWithoutLive = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custZeroWithLive,
        kind: 'person',
        displayName: 'OriginalZeroLive',
        primaryEmail: 'zero1@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: custZeroWithoutLive,
        kind: 'person',
        displayName: 'OriginalZeroBackfill',
        primaryEmail: 'zero2@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      // Pre-populate shadow rows for both records.
      await replaceSearchTokensForRecord(db, {
        entityType: CUSTOMER_ENTITY,
        recordId: custZeroWithLive,
        tenantId,
        organizationId: orgId,
        doc: { display_name: 'OriginalZeroLive', primary_email: 'zero1@acme.example', status: 'active' },
        encryptedFields: new Set(),
        guardCiphertext: false,
        keyDeps: { kmsService: kmsHarness.kms },
      })
      await replaceSearchTokensForRecord(db, {
        entityType: CUSTOMER_ENTITY,
        recordId: custZeroWithoutLive,
        tenantId,
        organizationId: orgId,
        doc: { display_name: 'OriginalZeroBackfill', primary_email: 'zero2@acme.example', status: 'active' },
        encryptedFields: new Set(),
        guardCiphertext: false,
        keyDeps: { kmsService: kmsHarness.kms },
      })
      expect((await readShadowHashesForRecord(db, custZeroWithLive)).size).toBeGreaterThan(0)
      expect((await readShadowHashesForRecord(db, custZeroWithoutLive)).size).toBeGreaterThan(0)

      let rewroteLive = false
      let rewroteDirect = false
      const result = await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
        onCandidatesEnumerated: async ({ phase, candidateIds }) => {
          if (phase !== 'partition') return
          if (!rewroteLive && candidateIds.includes(custZeroWithLive)) {
            rewroteLive = true
            await sql`
              update customer_entities
              set display_name = '',
                  primary_email = null,
                  status = 'active',
                  updated_at = now()
              where id = ${custZeroWithLive}::uuid
            `.execute(db)
            await replaceSearchTokensForRecord(db, {
              entityType: CUSTOMER_ENTITY,
              recordId: custZeroWithLive,
              tenantId,
              organizationId: orgId,
              doc: { display_name: '', primary_email: null, status: 'active' },
              encryptedFields: new Set(),
              guardCiphertext: false,
              keyDeps: { kmsService: kmsHarness.kms },
            })
            expect((await readShadowHashesForRecord(db, custZeroWithLive)).size).toBe(0)
          }
          if (!rewroteDirect && candidateIds.includes(custZeroWithoutLive)) {
            rewroteDirect = true
            // Update base row to yield zero tokens while pre-existing shadow rows still exist.
            await sql`
              update customer_entities
              set display_name = '',
                  primary_email = null,
                  status = 'active',
                  updated_at = now()
              where id = ${custZeroWithoutLive}::uuid
            `.execute(db)
            expect((await readShadowHashesForRecord(db, custZeroWithoutLive)).size).toBeGreaterThan(0)
          }
        },
      })

      expect(rewroteLive).toBe(true)
      expect(rewroteDirect).toBe(true)
      expect(result.rowsCleared).toBeGreaterThanOrEqual(2)
      expect((await readShadowHashesForRecord(db, custZeroWithLive)).size).toBe(0)
      expect((await readShadowHashesForRecord(db, custZeroWithoutLive)).size).toBe(0)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  test.each(['backfill', 'rekey'] as const)('%s reads fresh source data after waiting for a live writer', async (operation) => {
    const { orm, db, kmsHarness, tenantId, orgId, writeKey } = await initDualWriteCustomerFixture('st_interleave_lock')
    let releaseLiveTx = () => {}
    try {
      const custLocked = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custLocked,
        kind: 'person',
        displayName: 'PreLockStaleName',
        primaryEmail: 'prelock@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      if (operation === 'rekey') {
        await backfillSearchTokens(orm.em, {
          entityType: CUSTOMER_ENTITY,
          partitions: 1,
          skipIndexes: true,
          kmsService: kmsHarness.kms,
        })
        await buildSearchTokenIndexes(orm.em, { concurrently: false })
        await swapSearchTokensTables(orm.em)
      }

      const lockKey = `om:st:${CUSTOMER_ENTITY}:${custLocked}`

      let markLockHeld!: () => void
      const lockHeld = new Promise<void>((resolve) => {
        markLockHeld = resolve
      })
      const liveCommitGate = new Promise<void>((resolve) => {
        releaseLiveTx = resolve
      })
      const liveTxPromise = db.transaction().execute(async (liveTrx) => {
        await acquireSearchTokenShadowLock(liveTrx, CUSTOMER_ENTITY, custLocked)
        markLockHeld()
        await liveCommitGate
        await sql`
          update customer_entities
          set display_name = 'PostLockCommittedName',
              primary_email = 'postlock@acme.example',
              updated_at = now()
          where id = ${custLocked}::uuid
        `.execute(liveTrx)
      })

      await lockHeld

      const maintenanceOptions = {
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        partitions: 1,
        kmsService: kmsHarness.kms,
      }
      const maintenance = operation === 'backfill'
        ? backfillSearchTokens(orm.em, { ...maintenanceOptions, skipIndexes: true })
        : rekeySearchTokens(orm.em, { ...maintenanceOptions, tenantId, force: true })

      // Poll pg_locks until backfill is actually waiting on the exact 64-bit advisory lock.
      let blockedOnAdvisoryLock = false
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const waitRes = await sql<{ waiting: number }>`
          select count(*)::int as waiting
          from pg_locks l
          where l.locktype = 'advisory'
            and l.granted = false
            and l.objsubid = 1
            and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(${lockKey}, 0)
        `.execute(db)
        if (Number(waitRes.rows[0]?.waiting ?? 0) >= 1) {
          blockedOnAdvisoryLock = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }

      releaseLiveTx()

      await Promise.all([liveTxPromise, maintenance])

      expect(blockedOnAdvisoryLock).toBe(true)
      const table = operation === 'backfill' ? 'search_tokens_v2' : 'search_tokens'
      const result = await sql<{ token_hash: string }>`
        select token_hash::text from ${sql.table(table)} where entity_id = ${custLocked}::uuid
      `.execute(db)
      const hashes = new Set(result.rows.map((row) => row.token_hash))
      expect(hashes.has(hashSearchToken('postlockcommittedname', writeKey).hash)).toBe(true)
      expect(hashes.has(hashSearchToken('prelockstalename', writeKey).hash)).toBe(false)
    } finally {
      releaseLiveTx()
      await orm.close(true)
    }
  }, 60_000)

  it('rekeySearchTokens --global rekeys nullable tenant_id IS NULL rows and --force clears stale failed partitions', async () => {
    const { orm } = await initSchemaOrm('st_rekey_global')
    try {
      const db = orm.em.getKysely<any>()
      for (const ddl of createLegacySearchTokensDdl()) {
        await sql.raw(ddl).execute(db)
      }
      await sql.raw('alter table "customer_entities" alter column "tenant_id" drop not null').execute(db)
      await sql.raw('alter table "customer_entities" alter column "organization_id" drop not null').execute(db)

      // Seed 1 legacy row so migration enters dual_write, then seed a nullable-tenant_id global row
      await sql`
        insert into search_tokens (entity_type, entity_id, tenant_id, organization_id, field, token_hash, token)
        values (${CUSTOMER_ENTITY}, ${randomUUID()}, null, null, 'display_name', 'legacyhash', null)
      `.execute(db)

      await runCompactMigration(db)
      invalidateAllSearchTokenSchemaCaches()

      const globalUserId = randomUUID()
      await sql`
        insert into customer_entities (id, tenant_id, organization_id, kind, display_name, status, is_active, created_at, updated_at)
        values (${globalUserId}::uuid, null, null, 'person', 'Global Superadmin Account', 'active', true, now(), now())
      `.execute(db)

      // Simulate a failed 5-partition run, then recover with --partitions 2 --force
      await sql`
        insert into search_token_backfill_state (scope_key, phase, entity_type, tenant_id, partition_index, partition_count, error_message)
        values (${`${CUSTOMER_ENTITY}#p1/5`}, 'failed', ${CUSTOMER_ENTITY}, null, 1, 5, 'simulated crash')
      `.execute(db)

      const kmsHarness = createRotatableKms()
      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 2,
        batchSize: 5,
        force: true,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      // Stale failed #p1/5 row must be cleared so build-indexes + swap succeed
      const indexRes = await buildSearchTokenIndexes(orm.em, { concurrently: true })
      expect(indexRes.phase).toBe('ready_to_swap')
      await swapSearchTokensTables(orm.em, { dropLegacy: true })

      const oldKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: kmsHarness.kms })
      process.env.OM_SEARCH_TOKEN_OLD_INSTANCE_KEY = process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
      process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
      clearSearchTokenKeyCache()
      const newKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: kmsHarness.kms })
      expect(newKey.keyVersion).not.toBe(oldKey.keyVersion)

      // Seed a stranded global rekey checkpoint from a different partition count to prove IS NULL cleanup
      await sql`
        insert into search_token_backfill_state (scope_key, phase, entity_type, tenant_id, partition_index, partition_count, target_key_version)
        values (${`rekey:${CUSTOMER_ENTITY}#p0/5`}, 'running', ${CUSTOMER_ENTITY}, null, 0, 5, ${oldKey.keyVersion})
      `.execute(db)

      const rekeyRes = await rekeySearchTokens(orm.em, {
        tenantId: null,
        entityType: CUSTOMER_ENTITY,
        kmsService: kmsHarness.kms,
      })
      expect(rekeyRes.recordsRekeyed).toBe(1)

      const versions = await sql<{ key_version: number }>`
        select distinct key_version from search_tokens where entity_id = ${globalUserId}::uuid and tenant_id is null
      `.execute(db)
      expect(versions.rows.map((r) => Number(r.key_version))).toEqual([newKey.keyVersion])

      const remainingGlobalRekeyRows = await sql<{ scope_key: string }>`
        select scope_key from search_token_backfill_state where scope_key like 'rekey:%' and tenant_id is null
      `.execute(db)
      expect(remainingGlobalRekeyRows.rows).toEqual([])
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('rekeySearchTokens persists checkpoints, resumes without rescanning, invalidates on target_key_version change, and scopes cleanup', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_rekey_ckpt')
    try {
      const ids = [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
      ]
      const em = orm.em.fork()
      for (let i = 0; i < ids.length; i += 1) {
        em.create(CustomerEntity, {
          id: ids[i]!,
          kind: 'person',
          displayName: `Rekey Checkpoint Customer ${i + 1}`,
          primaryEmail: `ckpt${i + 1}@acme.example`,
          status: 'active',
          tenantId,
          organizationId: orgId,
          isActive: true,
        })
      }
      await em.flush()

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em, { dropLegacy: true })

      // Rotate key to v2 and interrupt on batch 2 (after batch 1 commits its checkpoint)
      kmsHarness.rotate(tenantId)
      const v2Key = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
      let batchCalls = 0
      await expect(
        rekeySearchTokens(orm.em, {
          tenantId,
          entityType: CUSTOMER_ENTITY,
          batchSize: 1,
          partitions: 1,
          kmsService: kmsHarness.kms,
          onCandidatesEnumerated: () => {
            batchCalls += 1
            if (batchCalls === 2) throw new Error('simulated mid-rekey crash')
          },
        }),
      ).rejects.toThrow('simulated mid-rekey crash')

      const persistedRows = await sql<{
        scope_key: string
        last_entity_id: string | null
        target_key_version: number | null
        records_processed: string
      }>`
        select scope_key, last_entity_id::text as last_entity_id, target_key_version, records_processed::text as records_processed
        from search_token_backfill_state
        where scope_key like 'rekey:%'
      `.execute(db)
      expect(persistedRows.rows).toHaveLength(1)
      expect(persistedRows.rows[0]?.last_entity_id).toBe(ids[0])
      expect(Number(persistedRows.rows[0]?.target_key_version)).toBe(v2Key.keyVersion)
      expect(Number(persistedRows.rows[0]?.records_processed)).toBe(1)

      // rekey:% checkpoints must not pollute backfill status
      const statusMidRekey = await getSearchTokensStatus(orm.em)
      expect(statusMidRekey.backfill.totalPartitions).toBe(1) // only the original completed cutover partition
      expect(statusMidRekey.backfill.completedPartitions).toBe(1)

      // Resume: must scan only remaining 2 records (skipping page 1) and clean up on completion
      const resumeRes = await rekeySearchTokens(orm.em, {
        tenantId,
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        partitions: 1,
        kmsService: kmsHarness.kms,
      })
      expect(resumeRes.recordsScanned).toBe(2)
      expect(resumeRes.recordsRekeyed).toBe(2)

      const versionsAfterV2 = await sql<{ key_version: number }>`
        select distinct key_version from search_tokens where tenant_id = ${tenantId}::uuid
      `.execute(db)
      expect(versionsAfterV2.rows.map((r) => Number(r.key_version))).toEqual([v2Key.keyVersion])

      const remainingAfterV2 = await sql<{ scope_key: string }>`
        select scope_key from search_token_backfill_state where scope_key like 'rekey:%'
      `.execute(db)
      expect(remainingAfterV2.rows).toEqual([])

      // Rotate to v3, seed mismatched target_key_version row, stranded --partitions row, and other-tenant row
      kmsHarness.rotate(tenantId)
      const v3Key = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
      const otherTenantId = randomUUID()
      const currentScopeKey = persistedRows.rows[0]!.scope_key
      await sql`
        insert into search_token_backfill_state (scope_key, phase, entity_type, tenant_id, partition_index, partition_count, last_entity_id, target_key_version, records_processed)
        values
          (${currentScopeKey}, 'running', ${CUSTOMER_ENTITY}, ${tenantId}::uuid, 0, 1, ${ids[1]}::uuid, ${v2Key.keyVersion}, 2),
          (${`rekey:force:${CUSTOMER_ENTITY}#p0/5#t:${tenantId}`}, 'running', ${CUSTOMER_ENTITY}, ${tenantId}::uuid, 0, 5, ${ids[0]}::uuid, ${v3Key.keyVersion}, 1),
          (${`rekey:${CUSTOMER_ENTITY}#p0/1#t:${otherTenantId}`}, 'running', ${CUSTOMER_ENTITY}, ${otherTenantId}::uuid, 0, 1, ${ids[0]}::uuid, ${v2Key.keyVersion}, 1)
      `.execute(db)

      const v3Res = await rekeySearchTokens(orm.em, {
        tenantId,
        entityType: CUSTOMER_ENTITY,
        batchSize: 2,
        partitions: 1,
        kmsService: kmsHarness.kms,
      })
      // Mismatched v2 checkpoint must be ignored -> full 3 records scanned and rekeyed
      expect(v3Res.recordsScanned).toBe(3)
      expect(v3Res.recordsRekeyed).toBe(3)

      const remainingAfterV3 = await sql<{ scope_key: string; tenant_id: string | null }>`
        select scope_key, tenant_id::text as tenant_id
        from search_token_backfill_state
        where scope_key like 'rekey:%'
      `.execute(db)
      expect(remainingAfterV3.rows).toEqual([
        {
          scope_key: `rekey:${CUSTOMER_ENTITY}#p0/1#t:${otherTenantId}`,
          tenant_id: otherTenantId,
        },
      ])
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('replaceSearchTokensForRecord serializes revert-to-committed-value against an uncommitted compact_v2 lock holder (including uppercase UUID)', async () => {
    const { orm, db, kmsHarness, tenantId, orgId, writeKey } = await initDualWriteCustomerFixture('st_live_revert_race')
    let releaseCompetingTx = () => {}
    try {
      const custId = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custId,
        kind: 'person',
        displayName: 'AliceOriginal',
        primaryEmail: 'alice@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em, { dropLegacy: true })

      const lockKey = `om:st:${CUSTOMER_ENTITY}:${custId.toLowerCase()}`

      let markLockHeld!: () => void
      const lockHeld = new Promise<void>((resolve) => {
        markLockHeld = resolve
      })
      const commitGate = new Promise<void>((resolve) => {
        releaseCompetingTx = resolve
      })

      // Competing writer/rekey holds the advisory lock and writes 'BobConcurrent' uncommitted while
      // 'AliceOriginal' is still the committed state in search_tokens.
      const competingTxPromise = db.transaction().execute(async (trx) => {
        await acquireSearchTokenShadowLock(trx, CUSTOMER_ENTITY, custId)
        await replaceSearchTokensForRecord(
          db,
          {
            entityType: CUSTOMER_ENTITY,
            recordId: custId,
            tenantId,
            organizationId: orgId,
            doc: { display_name: 'BobConcurrent' },
            encryptedFields: new Set(),
            keyDeps: { kmsService: kmsHarness.kms },
          },
          { trx },
        )
        markLockHeld()
        await commitGate
      })

      await lockHeld

      // Live revert back to committed 'AliceOriginal' (with uppercase UUID) MUST wait on the
      // advisory lock rather than returning early from a pre-lock unchanged-compare.
      const liveRevertPromise = replaceSearchTokensForRecord(db, {
        entityType: CUSTOMER_ENTITY,
        recordId: custId.toUpperCase(),
        tenantId,
        organizationId: orgId,
        doc: { display_name: 'AliceOriginal' },
        encryptedFields: new Set(),
        keyDeps: { kmsService: kmsHarness.kms },
      })

      let blockedOnAdvisoryLock = false
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const waitRes = await sql<{ waiting: number }>`
          select count(*)::int as waiting
          from pg_locks l
          where l.locktype = 'advisory'
            and l.granted = false
            and l.objsubid = 1
            and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(${lockKey}, 0)
        `.execute(db)
        if (Number(waitRes.rows[0]?.waiting ?? 0) >= 1) {
          blockedOnAdvisoryLock = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }

      releaseCompetingTx()
      await Promise.all([competingTxPromise, liveRevertPromise])

      expect(blockedOnAdvisoryLock).toBe(true)
      const rows = await sql<{ token_hash: string }>`
        select token_hash::text from search_tokens where entity_id = ${custId}::uuid
      `.execute(db)
      const hashes = new Set(rows.rows.map((r) => r.token_hash))
      expect(hashes.has(hashSearchToken('aliceoriginal', writeKey).hash)).toBe(true)
      expect(hashes.has(hashSearchToken('bobconcurrent', writeKey).hash)).toBe(false)
    } finally {
      releaseCompetingTx()
      await orm.close(true)
    }
  }, 60_000)

  it('deleteSearchTokensForRecord serializes against rekeySearchTokens in compact_v2 and skips dictionary allocation for excluded entities', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_rekey_delete_race')
    let releaseLiveDelete = () => {}
    try {
      const custId = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custId,
        kind: 'person',
        displayName: 'DeleteRaceTarget',
        primaryEmail: 'delrace@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em, { dropLegacy: true })

      // Excluded system entity delete must NOT allocate a smallint ID in search_token_entity_types
      const excludedType = 'audit_logs:action_log'
      await deleteSearchTokensForRecord(db, {
        entityType: excludedType,
        recordId: randomUUID(),
        tenantId,
        organizationId: orgId,
      })
      const excludedDictRows = await sql<{ id: number }>`
        select id from search_token_entity_types where name = ${excludedType}
      `.execute(db)
      expect(excludedDictRows.rows).toEqual([])

      // Rotate key to v2, then race a real deleteSearchTokensForRecord against rekeySearchTokens
      kmsHarness.rotate(tenantId)
      const lockKey = `om:st:${CUSTOMER_ENTITY}:${custId.toLowerCase()}`

      let markDeleteLockHeld!: () => void
      const deleteLockHeld = new Promise<void>((resolve) => {
        markDeleteLockHeld = resolve
      })
      const deleteCommitGate = new Promise<void>((resolve) => {
        releaseLiveDelete = resolve
      })

      const liveDeleteTx = db.transaction().execute(async (trx) => {
        await sql`delete from customer_entities where id = ${custId}::uuid`.execute(trx)
        await deleteSearchTokensForRecord(
          db,
          {
            entityType: CUSTOMER_ENTITY,
            recordId: custId,
            tenantId,
            organizationId: orgId,
          },
          { trx },
        )
        markDeleteLockHeld()
        await deleteCommitGate
      })

      await deleteLockHeld

      const rekeyPromise = rekeySearchTokens(orm.em, {
        tenantId,
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        partitions: 1,
        kmsService: kmsHarness.kms,
      })

      let blockedOnAdvisoryLock = false
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const waitRes = await sql<{ waiting: number }>`
          select count(*)::int as waiting
          from pg_locks l
          where l.locktype = 'advisory'
            and l.granted = false
            and l.objsubid = 1
            and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(${lockKey}, 0)
        `.execute(db)
        if (Number(waitRes.rows[0]?.waiting ?? 0) >= 1) {
          blockedOnAdvisoryLock = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }

      releaseLiveDelete()
      await Promise.all([liveDeleteTx, rekeyPromise])

      expect(blockedOnAdvisoryLock).toBe(true)
      const surviving = await sql<{ count: string }>`
        select count(*)::text as count from search_tokens where entity_id = ${custId}::uuid
      `.execute(db)
      expect(Number(surviving.rows[0]?.count ?? 0)).toBe(0)
    } finally {
      releaseLiveDelete()
      await orm.close(true)
    }
  }, 60_000)

  it('--tenant null backfill uses #t:null scope_key and does not skip unscoped backfill or allow partial swap', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_tenant_null_scope')
    try {
      await sql.raw('alter table "customer_entities" alter column "tenant_id" drop not null').execute(db)
      await sql.raw('alter table "customer_entities" alter column "organization_id" drop not null').execute(db)

      const globalCustId = randomUUID()
      const tenantCustId = randomUUID()
      await sql`
        insert into customer_entities (id, tenant_id, organization_id, kind, display_name, status, is_active, created_at, updated_at)
        values
          (${globalCustId}::uuid, null, null, 'person', 'Global NullTenant Customer', 'active', true, now(), now()),
          (${tenantCustId}::uuid, ${tenantId}::uuid, ${orgId}::uuid, 'person', 'Scoped Tenant Customer', 'active', true, now(), now())
      `.execute(db)

      // 1. Run --tenant null backfill -> must record #t:null scope_key and only backfill null-tenant rows
      const nullBackfill = await backfillSearchTokens(orm.em, {
        tenantId: null,
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      expect(nullBackfill.rowsScanned).toBe(1)
      expect(nullBackfill.rowsWritten).toBe(1)

      const stateAfterNull = await sql<{ scope_key: string; phase: string }>`
        select scope_key, phase
        from search_token_backfill_state
        where scope_key <> '__migration__'
        order by scope_key
      `.execute(db)
      expect(stateAfterNull.rows).toEqual([
        { scope_key: `${CUSTOMER_ENTITY}#p0/1#t:null`, phase: 'completed' },
      ])

      expect((await readShadowHashesForRecord(db, globalCustId)).size).toBeGreaterThan(0)
      expect((await readShadowHashesForRecord(db, tenantCustId)).size).toBe(0)

      // 2. Partial --tenant null backfill must NOT satisfy cutover guardrails
      await expect(buildSearchTokenIndexes(orm.em, { concurrently: false }))
        .rejects.toThrow(/unscoped backfill has not completed/i)
      await expect(swapSearchTokensTables(orm.em))
        .rejects.toThrow(/unscoped backfill has not completed/i)

      // 3. Subsequent unscoped backfill (without --force) must NOT be skipped by #t:null
      const unscopedBackfill = await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      expect(unscopedBackfill.rowsScanned).toBe(2)
      expect(unscopedBackfill.rowsWritten).toBe(2)
      expect((await readShadowHashesForRecord(db, tenantCustId)).size).toBeGreaterThan(0)

      // 4. Cutover succeeds once unscoped backfill completes
      const idxRes = await buildSearchTokenIndexes(orm.em, { concurrently: false })
      expect(idxRes.phase).toBe('ready_to_swap')
      const swapRes = await swapSearchTokensTables(orm.em, { dropLegacy: true })
      expect(swapRes.swapped).toBe(true)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('unscoped backfill --force clears prior failed --tenant <uuid> backfill state rows', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_unscoped_force_clear')
    try {
      const custId = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custId,
        kind: 'person',
        displayName: 'Unscoped Force Recovery Contact',
        primaryEmail: 'recovery@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      const failedTenantScopeKey = `${CUSTOMER_ENTITY}#p0/3#t:${tenantId}`
      await sql`
        insert into search_token_backfill_state (scope_key, phase, entity_type, tenant_id, partition_index, partition_count, error_message)
        values (${failedTenantScopeKey}, 'failed', ${CUSTOMER_ENTITY}, ${tenantId}::uuid, 0, 3, 'simulated tenant-scoped failure')
      `.execute(db)

      // Unscoped --force must wipe the prior failed --tenant <uuid> row so cutover succeeds
      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        force: true,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })

      const remainingFailed = await sql<{ scope_key: string }>`
        select scope_key
        from search_token_backfill_state
        where scope_key = ${failedTenantScopeKey}
      `.execute(db)
      expect(remainingFailed.rows).toEqual([])

      const idxRes = await buildSearchTokenIndexes(orm.em, { concurrently: false })
      expect(idxRes.phase).toBe('ready_to_swap')
      const swapRes = await swapSearchTokensTables(orm.em, { dropLegacy: true })
      expect(swapRes.swapped).toBe(true)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('rekeySearchTokens post-pass catch-up cleans orphan and behind-cursor stale old-key_version rows', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_rekey_catchup')
    try {
      const custEarly = '00000000-0000-4000-8000-000000000010'
      const custLate = '00000000-0000-4000-8000-000000000020'
      const custOrphan = '00000000-0000-4000-8000-000000000030'

      const em = orm.em.fork()
      for (const [id, name] of [
        [custEarly, 'EarlyLiveCatchup'],
        [custLate, 'LateLiveCatchup'],
        [custOrphan, 'OrphanStaleRecord'],
      ] as const) {
        em.create(CustomerEntity, {
          id,
          kind: 'person',
          displayName: name,
          primaryEmail: `${name.toLowerCase()}@acme.example`,
          status: 'active',
          tenantId,
          organizationId: orgId,
          isActive: true,
        })
      }
      await em.flush()

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em, { dropLegacy: true })

      const v1Key = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
      const entityTypeId = await ensureSearchTokenEntityTypeId(db, CUSTOMER_ENTITY)

      // Hard-delete custOrphan without deleting its search_tokens rows so orphan old-version tokens remain
      await sql`delete from customer_entities where id = ${custOrphan}::uuid`.execute(db)
      const orphanBefore = await sql<{ count: string }>`
        select count(*)::text as count
        from search_tokens
        where entity_type = ${entityTypeId} and entity_id = ${custOrphan}::uuid and key_version = ${v1Key.keyVersion}
      `.execute(db)
      expect(Number(orphanBefore.rows[0]?.count ?? 0)).toBeGreaterThan(0)

      // Rotate key to v2 and simulate a stale v1 row re-appearing behind the partition cursor
      // right as the partition scan reaches custLate
      kmsHarness.rotate(tenantId)
      const v2Key = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
      expect(v2Key.keyVersion).not.toBe(v1Key.keyVersion)

      const existingField = await sql<{ field: number }>`
        select field from search_tokens where entity_type = ${entityTypeId} and entity_id = ${custEarly}::uuid limit 1
      `.execute(db)
      const sampleFieldId = Number(existingField.rows[0]!.field)

      let injectedBehindCursor = false
      const rekeyRes = await rekeySearchTokens(orm.em, {
        tenantId,
        entityType: CUSTOMER_ENTITY,
        batchSize: 1,
        partitions: 1,
        kmsService: kmsHarness.kms,
        onCandidatesEnumerated: async ({ candidateIds }) => {
          if (!injectedBehindCursor && candidateIds.includes(custLate)) {
            injectedBehindCursor = true
            await sql`
              insert into search_tokens (token_hash, created_at, tenant_id, organization_id, entity_id, entity_type, field, key_version)
              values (987654321, now(), ${tenantId}::uuid, ${orgId}::uuid, ${custEarly}::uuid, ${entityTypeId}, ${sampleFieldId}, ${v1Key.keyVersion})
            `.execute(db)
          }
        },
      })

      expect(injectedBehindCursor).toBe(true)
      expect(rekeyRes.targetKeyVersion).toBe(v2Key.keyVersion)
      expect(rekeyRes.remainingStaleRows).toBe(0)
      expect(rekeyRes.recordsRekeyed).toBeGreaterThanOrEqual(4)

      // Zero stale key_version rows may remain in scope, and orphan tokens must be completely removed
      const remainingStale = await sql<{ count: string }>`
        select count(*)::text as count
        from search_tokens
        where entity_type = ${entityTypeId}
          and tenant_id = ${tenantId}::uuid
          and key_version <> ${v2Key.keyVersion}
      `.execute(db)
      expect(Number(remainingStale.rows[0]?.count ?? 0)).toBe(0)

      const orphanAfter = await sql<{ count: string }>`
        select count(*)::text as count
        from search_tokens
        where entity_type = ${entityTypeId} and entity_id = ${custOrphan}::uuid
      `.execute(db)
      expect(Number(orphanAfter.rows[0]?.count ?? 0)).toBe(0)

      // Rekey checkpoints must be cleaned up when remainingStaleRows === 0
      const remainingCkpts = await sql<{ scope_key: string }>`
        select scope_key from search_token_backfill_state where scope_key like 'rekey:%'
      `.execute(db)
      expect(remainingCkpts.rows).toEqual([])
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('swapSearchTokensTables fails closed on RLS or custom-trigger mismatch and preserves non-owner DML GRANTs', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_swap_rls_trig')
    try {
      const custId = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custId,
        kind: 'person',
        displayName: 'Swap Guardrails Contact',
        primaryEmail: 'guardrails@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })

      // 1. RLS mismatch on search_tokens vs search_tokens_v2 must fail closed
      await sql.raw('alter table "search_tokens" enable row level security').execute(db)
      await expect(swapSearchTokensTables(orm.em)).rejects.toThrow(/row-level security/i)
      expect(await detectSearchTokenStorageMode(db, { forceRefresh: true })).toBe('legacy_v1_with_shadow')
      await sql.raw('alter table "search_tokens" disable row level security').execute(db)

      // 2. Custom non-internal trigger mismatch on search_tokens vs search_tokens_v2 must fail closed
      await sql.raw(`
        create or replace function search_tokens_noop_trigger() returns trigger language plpgsql as $$
        begin
          return new;
        end;
        $$
      `).execute(db)
      await sql.raw(`
        create trigger "search_tokens_custom_audit_trg"
        before insert on "search_tokens"
        for each row execute function search_tokens_noop_trigger()
      `).execute(db)
      await expect(swapSearchTokensTables(orm.em)).rejects.toThrow(/custom trigger mismatch/i)
      expect(await detectSearchTokenStorageMode(db, { forceRefresh: true })).toBe('legacy_v1_with_shadow')
      await sql.raw('drop trigger "search_tokens_custom_audit_trg" on "search_tokens"').execute(db)

      // 3. Non-owner DML GRANTs on search_tokens are copied onto search_tokens_v2 during swap
      await sql.raw('grant select on table "search_tokens" to public').execute(db)
      const swapRes = await swapSearchTokensTables(orm.em, { dropLegacy: true })
      expect(swapRes.swapped).toBe(true)

      const publicSelectRes = await sql<{ has_priv: boolean }>`
        select has_table_privilege('public', current_schema() || '.search_tokens', 'SELECT') as has_priv
      `.execute(db)
      expect(publicSelectRes.rows[0]?.has_priv).toBe(true)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('H3a: SAVEPOINT protects batch trx when a shouldIndex gate catches a SQL error and returns false', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_gate_savepoint')
    const savedConfigs = getSearchModuleConfigs()
    try {
      const badRecordId = '00000000-0000-4000-8000-000000000101'
      const goodRecordId = '00000000-0000-4000-8000-000000000102'
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: badRecordId,
        kind: 'person',
        displayName: 'GateFailureRecord',
        primaryEmail: 'gatefail@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: goodRecordId,
        kind: 'person',
        displayName: 'GateHealthyRecord',
        primaryEmail: 'gategood@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      let gateTriggeredSqlError = false
      registerSearchModuleConfigs([
        {
          entities: [
            {
              entityId: CUSTOMER_ENTITY,
              shouldIndex: async (ctx) => {
                if (String(ctx.record.id) === badRecordId) {
                  try {
                    // Execute a failing SQL statement on the transactional BasicQueryEngine
                    // (mirroring shouldIndexDocumentSection catching a SQL error internally).
                    await ctx.queryEngine!.query('nonexistent:missing_table' as any, {
                      tenantId: ctx.tenantId ?? tenantId,
                      page: { page: 1, pageSize: 1 },
                    })
                  } catch {
                    gateTriggeredSqlError = true
                    return false
                  }
                }
                return true
              },
            },
          ],
        },
      ])

      const result = await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        batchSize: 10,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })

      expect(gateTriggeredSqlError).toBe(true)
      expect(result.rowsWritten).toBe(1)
      expect((await readShadowHashesForRecord(db, badRecordId)).size).toBe(0)
      expect((await readShadowHashesForRecord(db, goodRecordId)).size).toBeGreaterThan(0)
    } finally {
      registerSearchModuleConfigs(savedConfigs)
      await orm.close(true)
    }
  }, 60_000)

  it('M2: swapSearchTokensTables deterministically compares multi-role RLS policies regardless of role order', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_swap_rls_roles')
    try {
      const custId = randomUUID()
      const em = orm.em.fork()
      em.create(CustomerEntity, {
        id: custId,
        kind: 'person',
        displayName: 'MultiRoleRlsContact',
        primaryEmail: 'multirole@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      await em.flush()

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })

      await sql.raw('alter table "search_tokens" enable row level security').execute(db)
      await sql.raw('alter table "search_tokens_v2" enable row level security').execute(db)

      // Matching policies with two roles listed in reversed order must pass parity check.
      await sql.raw('create policy "st_allow_read" on "search_tokens" for select to public, current_user using (true)').execute(db)
      await sql.raw('create policy "st_allow_read" on "search_tokens_v2" for select to current_user, public using (true)').execute(db)

      const swapRes = await swapSearchTokensTables(orm.em, { dropLegacy: true })
      expect(swapRes.swapped).toBe(true)
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('M3: rekeySearchTokens returns remainingStaleEntityTypes, resets completed checkpoints on --force, resumes failed ones, and honors resume=false', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_rekey_m3')
    try {
      const ids = [
        '00000000-0000-4000-8000-000000000201',
        '00000000-0000-4000-8000-000000000202',
        '00000000-0000-4000-8000-000000000203',
      ]
      const em = orm.em.fork()
      for (let i = 0; i < ids.length; i += 1) {
        em.create(CustomerEntity, {
          id: ids[i]!,
          kind: 'person',
          displayName: `Rekey M3 Contact ${i + 1}`,
          primaryEmail: `m3-${i + 1}@acme.example`,
          status: 'active',
          tenantId,
          organizationId: orgId,
          isActive: true,
        })
      }
      await em.flush()

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em, { dropLegacy: true })

      const v1Key = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
      const orphanEntityTypeId = await ensureSearchTokenEntityTypeId(db, 'custom:unmapped_stale_entity')
      const customerTypeId = await ensureSearchTokenEntityTypeId(db, CUSTOMER_ENTITY)
      const sampleFieldRes = await sql<{ field: number }>`
        select field from search_tokens where entity_type = ${customerTypeId} limit 1
      `.execute(db)
      const sampleFieldId = Number(sampleFieldRes.rows[0]!.field)

      // Seed a stale row under an entity type that is not in registered targets, so unscoped rekey
      // finishes with remainingStaleRows > 0 and preserves checkpoints.
      await sql`
        insert into search_tokens (token_hash, created_at, tenant_id, organization_id, entity_id, entity_type, field, key_version)
        values (123456789, now(), ${tenantId}::uuid, ${orgId}::uuid, ${randomUUID()}::uuid, ${orphanEntityTypeId}, ${sampleFieldId}, ${v1Key.keyVersion})
      `.execute(db)

      kmsHarness.rotate(tenantId)

      // 1. Run unscoped --force rekey -> completes customer partition, reports stale entity type, preserves 'completed' checkpoint
      const firstForce = await rekeySearchTokens(orm.em, {
        tenantId,
        batchSize: 1,
        partitions: 1,
        force: true,
        kmsService: kmsHarness.kms,
      })
      expect(firstForce.recordsScanned).toBe(3)
      expect(firstForce.remainingStaleRows).toBe(1)
      expect(firstForce.remainingStaleEntityTypes).toEqual(['custom:unmapped_stale_entity'])

      const ckptAfterFirst = await sql<{ phase: string; last_entity_id: string | null }>`
        select phase, last_entity_id::text as last_entity_id
        from search_token_backfill_state
        where scope_key like 'rekey:force:%'
      `.execute(db)
      expect(ckptAfterFirst.rows).toEqual([{ phase: 'completed', last_entity_id: ids[2] }])

      // 2. Re-running --force (with default resume=true) MUST reset the 'completed' checkpoint cursor
      //    and re-scan all 3 rows instead of scanning 0 rows.
      const secondForce = await rekeySearchTokens(orm.em, {
        tenantId,
        batchSize: 1,
        partitions: 1,
        force: true,
        kmsService: kmsHarness.kms,
      })
      expect(secondForce.recordsScanned).toBe(3)
      expect(secondForce.remainingStaleRows).toBe(1)
      expect(secondForce.remainingStaleEntityTypes).toEqual(['custom:unmapped_stale_entity'])

      // 3. Crash mid-way on a --force run -> checkpoint becomes 'failed' at ids[0]
      let forceBatch = 0
      await expect(
        rekeySearchTokens(orm.em, {
          tenantId,
          batchSize: 1,
          partitions: 1,
          force: true,
          kmsService: kmsHarness.kms,
          onCandidatesEnumerated: () => {
            forceBatch += 1
            if (forceBatch === 2) throw new Error('simulated OOM during force rekey')
          },
        }),
      ).rejects.toThrow('simulated OOM during force rekey')

      const ckptAfterCrash = await sql<{ phase: string; last_entity_id: string | null }>`
        select phase, last_entity_id::text as last_entity_id
        from search_token_backfill_state
        where scope_key like 'rekey:force:%'
      `.execute(db)
      expect(ckptAfterCrash.rows).toEqual([{ phase: 'failed', last_entity_id: ids[0] }])

      // 4. Re-running --force with default resume=true resumes the 'failed' partition from ids[0] (2 remaining rows)
      const resumedForce = await rekeySearchTokens(orm.em, {
        tenantId,
        batchSize: 1,
        partitions: 1,
        force: true,
        kmsService: kmsHarness.kms,
      })
      expect(resumedForce.recordsScanned).toBe(2)

      // 5. Crash again, then re-run with resume: false -> deletes checkpoint and re-scans all 3 rows
      let crashAgainBatch = 0
      await expect(
        rekeySearchTokens(orm.em, {
          tenantId,
          batchSize: 1,
          partitions: 1,
          force: true,
          kmsService: kmsHarness.kms,
          onCandidatesEnumerated: () => {
            crashAgainBatch += 1
            if (crashAgainBatch === 2) throw new Error('second simulated crash')
          },
        }),
      ).rejects.toThrow('second simulated crash')

      // Delete the unmapped stale row so resume=false converges to 0 stale rows
      await sql`delete from search_tokens where entity_type = ${orphanEntityTypeId}`.execute(db)

      const freshForce = await rekeySearchTokens(orm.em, {
        tenantId,
        batchSize: 1,
        partitions: 1,
        force: true,
        resume: false,
        kmsService: kmsHarness.kms,
      })
      expect(freshForce.recordsScanned).toBe(3)
      expect(freshForce.remainingStaleRows).toBe(0)
      expect(freshForce.remainingStaleEntityTypes).toEqual([])
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('H2 + H3b: backfillLockedCandidateBatch forks batchEm and pre-warms document section gate encryption policies with { em: batchEm, ignoreRuntimeHealth: true }', async () => {
    const { orm, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture(
      'st_prewarm_h2_h3b',
      [AttachmentDocumentSection],
    )
    try {
      const sectionId = randomUUID()
      const seedEm = orm.em.fork()
      seedEm.create(AttachmentDocumentSection, {
        id: sectionId,
        tenantId,
        organizationId: orgId,
        extractionId: randomUUID(),
        attachmentId: randomUUID(),
        ordinal: 1,
        depth: 1,
        kind: 'section',
        heading: 'Quarterly Report Section',
        headingPath: ['Quarterly Report Section'],
        text: 'Quarterly revenue grew significantly across all regions.',
        charStart: 0,
        charEnd: 56,
        anchorKey: 'sec-1',
        textSha256: '0'.repeat(64),
        tokenEstimate: 10,
        source: 'extracted',
      })
      await seedEm.flush()

      const encryption = resolveTenantEncryptionService(orm.em as any)
      expect(encryption).toBeTruthy()
      const forkedEms: unknown[] = []
      const origFork = orm.em.fork.bind(orm.em)
      const forkSpy = jest.spyOn(orm.em, 'fork').mockImplementation((...args: any[]) => {
        const forked = origFork(...args)
        forkedEms.push(forked)
        return forked
      })
      const policySpy = jest.spyOn(encryption!, 'getEncryptedFieldNames')

      try {
        await backfillSearchTokens(orm.em, {
          entityType: 'attachments:attachment_document_section',
          partitions: 1,
          batchSize: 10,
          skipIndexes: true,
          kmsService: kmsHarness.kms,
        })

        expect(forkedEms.length).toBeGreaterThanOrEqual(1)
        const batchEm = forkedEms[0]
        const prewarmCalls = policySpy.mock.calls.filter(
          (call) => call[3]?.em === batchEm && call[3]?.ignoreRuntimeHealth === true,
        )
        const prewarmedEntities = prewarmCalls.map((call) => `${call[0]}|${call[1]}|${call[2]}`)
        expect(prewarmedEntities).toContain(`attachments:attachment_document_section|${tenantId}|${orgId}`)
        expect(prewarmedEntities).toContain(`attachments:attachment_document_extraction|${tenantId}|${orgId}`)
        expect(prewarmedEntities).toContain(`attachments:attachment_partition|${tenantId}|${orgId}`)
        expect(prewarmedEntities).toContain(`attachments:attachment_partition|${tenantId}|null`)
      } finally {
        forkSpy.mockRestore()
        policySpy.mockRestore()
      }
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('#11995: hashes encrypted base + cf:* columns under encrypted HKDF domain, plaintext under plaintext domain, converges on rekey, and avoids false 15-bit key_version collisions', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_two_domain_hkdf')
    try {
      const custId = randomUUID()
      const sharedWord = 'zephyrdomain'
      const em = orm.em.fork()

      // Mark `display_name` as encrypted in encryption_maps (leaving `source` plaintext),
      // and define one encrypted custom field (`private_note`) and one plaintext custom field (`public_note`).
      em.create(EncryptionMap, {
        entityId: CUSTOMER_ENTITY,
        tenantId,
        organizationId: null,
        fieldsJson: [{ field: 'display_name' }],
        isActive: true,
      })
      em.create(CustomFieldDef, {
        entityId: CUSTOMER_ENTITY,
        key: 'private_note',
        kind: 'text',
        configJson: { encrypted: true },
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      em.create(CustomFieldDef, {
        entityId: CUSTOMER_ENTITY,
        key: 'public_note',
        kind: 'text',
        configJson: {},
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      em.create(CustomerEntity, {
        id: custId,
        kind: 'person',
        displayName: sharedWord,
        source: sharedWord,
        status: 'active',
        tenantId,
        organizationId: orgId,
        isActive: true,
      })
      em.create(CustomFieldValue, {
        entityId: CUSTOMER_ENTITY,
        recordId: custId,
        fieldKey: 'private_note',
        valueText: sharedWord,
        tenantId,
        organizationId: orgId,
      })
      em.create(CustomFieldValue, {
        entityId: CUSTOMER_ENTITY,
        recordId: custId,
        fieldKey: 'public_note',
        valueText: sharedWord,
        tenantId,
        organizationId: orgId,
      })
      await em.flush()

      const v1KeySet = await resolveSearchTokenWriteKeySet({ tenantId }, { kmsService: kmsHarness.kms })
      const v1PlainHash = hashSearchToken(sharedWord, v1KeySet.plaintext)
      const v1EncryptedHash = hashSearchToken(sharedWord, v1KeySet.encrypted)
      expect(v1PlainHash.hash).not.toBe(v1EncryptedHash.hash)
      expect(v1PlainHash.keyVersion).toBe(v1EncryptedHash.keyVersion)

      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em, { dropLegacy: true })

      const fetchFieldHashes = async () => {
        const res = await sql<{ field_name: string; token_hash: string; key_version: number }>`
          select f.name as field_name, st.token_hash::text as token_hash, st.key_version
          from search_tokens st
          join search_token_fields f on f.id = st.field
          where st.entity_id = ${custId}::uuid
        `.execute(db)
        const byField = new Map<string, Set<string>>()
        const versions = new Set<number>()
        for (const row of res.rows) {
          versions.add(Number(row.key_version))
          const set = byField.get(row.field_name) ?? new Set<string>()
          set.add(row.token_hash)
          byField.set(row.field_name, set)
        }
        return { byField, versions }
      }

      const v1Stored = await fetchFieldHashes()
      expect(Array.from(v1Stored.versions)).toEqual([v1KeySet.keyVersion])
      expect(v1Stored.byField.get('display_name')?.has(v1EncryptedHash.hash)).toBe(true)
      expect(v1Stored.byField.get('display_name')?.has(v1PlainHash.hash)).toBe(false)
      expect(v1Stored.byField.get('cf:private_note')?.has(v1EncryptedHash.hash)).toBe(true)
      expect(v1Stored.byField.get('cf:private_note')?.has(v1PlainHash.hash)).toBe(false)
      expect(v1Stored.byField.get('cf:public_note')?.has(v1PlainHash.hash)).toBe(true)
      expect(v1Stored.byField.get('cf:public_note')?.has(v1EncryptedHash.hash)).toBe(false)

      // Steady-state (1 DEK -> 2 paired domain keys with identical 15-bit keyVersion) MUST NOT
      // false-trigger keyVersionCollisionWithOldKey.
      const statusSteady = await getSearchTokensStatus(orm.em, { tenantId, kmsService: kmsHarness.kms })
      expect(statusSteady.keyVersionCollisionWithOldKey).toBe(false)

      // Re-running rekeySearchTokens without rotation must NOT false-trigger effectiveForce (0 records rekeyed).
      const noopRekey = await rekeySearchTokens(orm.em, {
        tenantId,
        entityType: CUSTOMER_ENTITY,
        kmsService: kmsHarness.kms,
      })
      expect(noopRekey.recordsRekeyed).toBe(0)
      expect(noopRekey.remainingStaleRows).toBe(0)

      // Rotate DEK and verify rekey converges both plaintext & encrypted domains to v2 without false collision.
      kmsHarness.rotate(tenantId)
      const v2KeySet = await resolveSearchTokenWriteKeySet({ tenantId }, { kmsService: kmsHarness.kms })
      expect(v2KeySet.keyVersion).not.toBe(v1KeySet.keyVersion)

      const statusRotated = await getSearchTokensStatus(orm.em, { tenantId, kmsService: kmsHarness.kms })
      expect(statusRotated.keyVersionCollisionWithOldKey).toBe(false)

      const rekeyRes = await rekeySearchTokens(orm.em, {
        tenantId,
        entityType: CUSTOMER_ENTITY,
        kmsService: kmsHarness.kms,
      })
      expect(rekeyRes.targetKeyVersion).toBe(v2KeySet.keyVersion)
      expect(rekeyRes.recordsRekeyed).toBe(1)
      expect(rekeyRes.remainingStaleRows).toBe(0)

      const v2PlainHash = hashSearchToken(sharedWord, v2KeySet.plaintext)
      const v2EncryptedHash = hashSearchToken(sharedWord, v2KeySet.encrypted)
      const v2Stored = await fetchFieldHashes()
      expect(Array.from(v2Stored.versions)).toEqual([v2KeySet.keyVersion])
      expect(v2Stored.byField.get('display_name')?.has(v2EncryptedHash.hash)).toBe(true)
      expect(v2Stored.byField.get('display_name')?.has(v2PlainHash.hash)).toBe(false)
      expect(v2Stored.byField.get('cf:private_note')?.has(v2EncryptedHash.hash)).toBe(true)
      expect(v2Stored.byField.get('cf:public_note')?.has(v2PlainHash.hash)).toBe(true)

      // Dual-domain search finds both encrypted and plaintext fields under the rotated key alone.
      const singleKeyKms: KmsService = {
        ...kmsHarness.kms,
        async getTenantReadDeks(tid: string) {
          const cur = await kmsHarness.kms.getTenantDek(tid)
          return cur ? [cur] : []
        },
      }
      clearSearchTokenKeyCache()
      for (const field of ['display_name', 'cf:private_note', 'cf:public_note']) {
        const match = await findEntityIdsBySearchTokens({
          db,
          entityType: CUSTOMER_ENTITY,
          query: sharedWord,
          fields: [field],
          scope: { tenantId, organizationIds: [orgId] },
          config: resolveSearchConfig(),
          keyDeps: { kmsService: singleKeyKms },
        })
        expect(match).toEqual({ matched: true, ids: [custId] })
      }
    } finally {
      await orm.close(true)
    }
  }, 60_000)

  it('H1: shadow backfill and rekey honor org-scoped encrypted and multiline custom_field_defs without cross-org leakage', async () => {
    const { orm, db, kmsHarness, tenantId, orgId: orgA } = await initDualWriteCustomerFixture('st_org_cf_defs_h1')
    try {
      process.env.OM_SEARCH_ENUM_FIELDS = `${CUSTOMER_ENTITY}@cf:org_enum`
      clearSearchFieldPolicyCache()

      const orgB = randomUUID()
      const custOrgA = randomUUID()
      const custOrgB = randomUUID()

      const seedEm = orm.em.fork()
      seedEm.create(CustomerEntity, {
        id: custOrgA,
        kind: 'person',
        displayName: 'OrgA Contact',
        primaryEmail: 'orga@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgA,
        isActive: true,
      })
      seedEm.create(CustomerEntity, {
        id: custOrgB,
        kind: 'person',
        displayName: 'OrgB Contact',
        primaryEmail: 'orgb@acme.example',
        status: 'active',
        tenantId,
        organizationId: orgB,
        isActive: true,
      })
      // Org-scoped encrypted enum CF and org-scoped multiline CF defined ONLY for orgA
      seedEm.create(CustomFieldDef, {
        entityId: CUSTOMER_ENTITY,
        tenantId,
        organizationId: orgA,
        key: 'org_enum',
        kind: 'text',
        configJson: { encrypted: true },
        isActive: true,
      })
      seedEm.create(CustomFieldDef, {
        entityId: CUSTOMER_ENTITY,
        tenantId,
        organizationId: orgA,
        key: 'org_notes',
        kind: 'multiline',
        configJson: { encrypted: false },
        isActive: true,
      })
      // Both orgA and orgB records carry values for both CFs (stored in value_text so only
      // custom_field_defs.kind === 'multiline' suppresses prefix expansion on org_notes).
      seedEm.create(CustomFieldValue, {
        entityId: CUSTOMER_ENTITY,
        recordId: custOrgA,
        tenantId,
        organizationId: orgA,
        fieldKey: 'org_enum',
        valueText: 'classified',
      })
      seedEm.create(CustomFieldValue, {
        entityId: CUSTOMER_ENTITY,
        recordId: custOrgA,
        tenantId,
        organizationId: orgA,
        fieldKey: 'org_notes',
        valueText: 'stakeholder',
      })
      seedEm.create(CustomFieldValue, {
        entityId: CUSTOMER_ENTITY,
        recordId: custOrgB,
        tenantId,
        organizationId: orgB,
        fieldKey: 'org_enum',
        valueText: 'classified',
      })
      seedEm.create(CustomFieldValue, {
        entityId: CUSTOMER_ENTITY,
        recordId: custOrgB,
        tenantId,
        organizationId: orgB,
        fieldKey: 'org_notes',
        valueText: 'stakeholder',
      })
      await seedEm.flush()

      const initialKeySet = await resolveSearchTokenWriteKeySet({ tenantId }, { kmsService: kmsHarness.kms })
      const assertOrgCfTokens = async (
        tableName: 'search_tokens_v2' | 'search_tokens',
        keySet: Awaited<ReturnType<typeof resolveSearchTokenWriteKeySet>>,
      ) => {
        const readHashes = async (entityId: string) => {
          const res = await sql<{ token_hash: string }>`
            select token_hash::text as token_hash
            from ${sql.table(tableName)}
            where entity_id = ${entityId}::uuid
          `.execute(db)
          return new Set(res.rows.map((r) => r.token_hash))
        }
        const hashesA = await readHashes(custOrgA)
        const hashesB = await readHashes(custOrgB)

        // OrgA: org-scoped encrypted enum CF MUST be retained under the encrypted HKDF domain;
        // org-scoped multiline CF MUST stay whole-word only under the plaintext HKDF domain.
        expect(hashesA.has(hashSearchToken('classified', keySet.encrypted).hash)).toBe(true)
        expect(hashesA.has(hashSearchToken('classified', keySet.plaintext).hash)).toBe(false)
        expect(hashesA.has(hashSearchToken('stakeholder', keySet.plaintext).hash)).toBe(true)
        expect(hashesA.has(hashSearchToken('stake', keySet.plaintext).hash)).toBe(false)

        // OrgB: must NOT inherit OrgA's org-scoped defs (plaintext enum omitted; non-multiline prefix-expanded).
        expect(hashesB.has(hashSearchToken('classified', keySet.encrypted).hash)).toBe(false)
        expect(hashesB.has(hashSearchToken('classified', keySet.plaintext).hash)).toBe(false)
        expect(hashesB.has(hashSearchToken('stakeholder', keySet.plaintext).hash)).toBe(true)
        expect(hashesB.has(hashSearchToken('stake', keySet.plaintext).hash)).toBe(true)
      }

      // 1. Shadow backfill
      await backfillSearchTokens(orm.em, {
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        batchSize: 10,
        skipIndexes: true,
        kmsService: kmsHarness.kms,
      })
      await assertOrgCfTokens('search_tokens_v2', initialKeySet)

      // 2. Cutover + rotate + rekey must also preserve org-scoped CF defs across both HKDF domains
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      await swapSearchTokensTables(orm.em, { dropLegacy: true })
      kmsHarness.rotate(tenantId)
      const rotatedKeySet = await resolveSearchTokenWriteKeySet({ tenantId }, { kmsService: kmsHarness.kms })
      const rekeyRes = await rekeySearchTokens(orm.em, {
        tenantId,
        entityType: CUSTOMER_ENTITY,
        partitions: 1,
        batchSize: 10,
        kmsService: kmsHarness.kms,
      })
      expect(rekeyRes.remainingStaleRows).toBe(0)
      await assertOrgCfTokens('search_tokens', rotatedKeySet)
    } finally {
      clearSearchFieldPolicyCache()
      await orm.close(true)
    }
  }, 60_000)

  it('M7: backfillSearchTokens and rekeySearchTokens shard cleanly across --partitions N --partition-index i', async () => {
    const { orm, db, kmsHarness, tenantId, orgId } = await initDualWriteCustomerFixture('st_sharded_m7')
    try {
      // Seed 12 records so 2 hash partitions are guaranteed non-empty.
      const recordIds: string[] = []
      const seedEm = orm.em.fork()
      for (let i = 0; i < 12; i += 1) {
        const id = randomUUID()
        recordIds.push(id)
        seedEm.create(CustomerEntity, {
          id,
          kind: 'person',
          displayName: `Sharded Contact ${i + 1}`,
          primaryEmail: `shard-${i + 1}@acme.example`,
          status: 'active',
          tenantId,
          organizationId: orgId,
          isActive: true,
        })
      }
      await seedEm.flush()

      const bucketRes = await sql<{ id: string; bucket: number }>`
        select id::text as id, mod(abs(hashtext(id::text)::bigint), 2)::int as bucket
        from customer_entities
      `.execute(db)
      const shard0Ids = bucketRes.rows.filter((r) => Number(r.bucket) === 0).map((r) => r.id).sort()
      const shard1Ids = bucketRes.rows.filter((r) => Number(r.bucket) === 1).map((r) => r.id).sort()
      expect(shard0Ids.length).toBeGreaterThan(0)
      expect(shard1Ids.length).toBeGreaterThan(0)
      expect(shard0Ids.length + shard1Ids.length).toBe(recordIds.length)

      // 1. Run shard 0 of 2 (unscoped entity/tenant, skipIndexes omitted -> must NOT prematurely build indexes)
      const shard0Res = await backfillSearchTokens(orm.em, {
        partitions: 2,
        partitionIndex: 0,
        batchSize: 3,
        kmsService: kmsHarness.kms,
      })
      expect(shard0Res.indexesBuilt).toBe(false)
      expect(shard0Res.rowsScanned).toBe(shard0Ids.length)

      const shadowAfterShard0 = await sql<{ entity_id: string }>`
        select distinct entity_id::text as entity_id from search_tokens_v2 order by entity_id
      `.execute(db)
      expect(shadowAfterShard0.rows.map((r) => r.entity_id)).toEqual(shard0Ids)

      // Building indexes before shard 1 completes must fail closed.
      await expect(buildSearchTokenIndexes(orm.em, { concurrently: false })).rejects.toThrow(/unscoped backfill has not completed/i)

      // 2. Run shard 1 of 2 -> both shards complete, all 12 records present
      const shard1Res = await backfillSearchTokens(orm.em, {
        partitions: 2,
        partitionIndex: 1,
        batchSize: 3,
        kmsService: kmsHarness.kms,
      })
      expect(shard1Res.indexesBuilt).toBe(false)
      expect(shard1Res.rowsScanned).toBe(shard1Ids.length)

      const shadowAfterBoth = await sql<{ entity_id: string }>`
        select distinct entity_id::text as entity_id from search_tokens_v2 order by entity_id
      `.execute(db)
      expect(shadowAfterBoth.rows.map((r) => r.entity_id)).toEqual([...recordIds].sort())

      // 3. Build indexes + swap succeeds once both partitions are completed
      await buildSearchTokenIndexes(orm.em, { concurrently: false })
      const swapRes = await swapSearchTokensTables(orm.em, { dropLegacy: true })
      expect(swapRes.swapped).toBe(true)

      // 4. Rotate tenant key and rekey shard 0 then shard 1 independently
      const oldKey = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
      kmsHarness.rotate(tenantId)
      const newKey = await resolveSearchTokenWriteKey({ tenantId }, { kmsService: kmsHarness.kms })
      expect(newKey.keyVersion).not.toBe(oldKey.keyVersion)

      const rekeyShard0 = await rekeySearchTokens(orm.em, {
        tenantId,
        partitions: 2,
        partitionIndex: 0,
        batchSize: 2,
        kmsService: kmsHarness.kms,
      })
      expect(rekeyShard0.recordsScanned).toBe(shard0Ids.length)
      expect(rekeyShard0.remainingStaleRows).toBe(0)

      // Shard 0 rows are on newKey, shard 1 rows are still on oldKey
      const versionsShard0 = await sql<{ key_version: number }>`
        select distinct key_version from search_tokens where entity_id = any(${sql.val(shard0Ids)}::uuid[])
      `.execute(db)
      expect(versionsShard0.rows.map((r) => Number(r.key_version))).toEqual([newKey.keyVersion])
      const versionsShard1Before = await sql<{ key_version: number }>`
        select distinct key_version from search_tokens where entity_id = any(${sql.val(shard1Ids)}::uuid[])
      `.execute(db)
      expect(versionsShard1Before.rows.map((r) => Number(r.key_version))).toEqual([oldKey.keyVersion])

      const rekeyShard1 = await rekeySearchTokens(orm.em, {
        tenantId,
        partitions: 2,
        partitionIndex: 1,
        batchSize: 2,
        kmsService: kmsHarness.kms,
      })
      expect(rekeyShard1.recordsScanned).toBe(shard1Ids.length)
      expect(rekeyShard1.remainingStaleRows).toBe(0)

      const versionsAll = await sql<{ key_version: number }>`
        select distinct key_version from search_tokens where tenant_id = ${tenantId}::uuid
      `.execute(db)
      expect(versionsAll.rows.map((r) => Number(r.key_version))).toEqual([newKey.keyVersion])
    } finally {
      await orm.close(true)
    }
  }, 90_000)
})
