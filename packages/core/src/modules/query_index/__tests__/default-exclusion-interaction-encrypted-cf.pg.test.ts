/** @jest-environment node */
/**
 * Real-PostgreSQL integration test for default query-index exclusions on
 * `customers:customer_interaction` with encrypted custom fields (`cf:*`, #14330 / PR #14332).
 *
 * Exercises the real `HybridQueryEngine`, `BasicQueryEngine`, `TenantDataEncryptionService`,
 * `upsertIndexRow`, and PostgreSQL `entity_indexes` / `search_tokens` tables end-to-end:
 * 1. Under the default exclusion (env unset), `HybridQueryEngine` short-circuits `indexAnyRows`
 *    and falls back to `BasicQueryEngine` even when pre-upgrade `entity_indexes` and
 *    `search_tokens` rows exist. Pre-upgrade encrypted `cf:*` `$ilike` queries continue to
 *    return matching records via `BasicQueryEngine`'s `search_tokens` lookup (until historical
 *    tokens are removed by ordinary maintenance or an explicit purge), raw ciphertext substrings
 *    never match, and new writes do not create `entity_indexes` or `search_tokens` rows.
 * 2. Setting `OM_QUERY_INDEX_ENTITY_BLOCKLIST=-customers:customer_interaction` opts the entity
 *    back into indexing: `upsertIndexRow` writes `entity_indexes` + encrypted `search_tokens`,
 *    and `HybridQueryEngine` serves encrypted `cf:*` `$ilike` queries directly without falling
 *    back to `BasicQueryEngine` while preserving tenant/org isolation and decrypted outputs.
 * 3. Re-excluding via left-to-right override
 *    (`-customers:customer_interaction,customers:customer_interaction`) restores fallback routing
 *    and skips indexing new writes again.
 *
 * Runs in CI under `test:pg-integration` (`OM_PG_INTEGRATION=1`) against a PostgreSQL container
 * started via `testcontainers`, or locally against `OM_QUERY_INDEX_PG_URL` / `OM_SEARCH_TOKENS_PG_URL`.
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { decryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { BasicQueryEngine, clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { clearSearchFieldPolicyCache } from '@open-mercato/shared/lib/search/fieldPolicy'
import { invalidateAllSearchTokenSchemaCaches } from '@open-mercato/shared/lib/search/storageMode'
import { CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { CustomerEntity, CustomerInteraction } from '@open-mercato/core/modules/customers/data/entities'
import * as queryIndexEntities from '../data/entities'
import { buildIndexDoc, upsertIndexRow } from '../lib/indexer'
import { HybridQueryEngine, clearBaseColumnsCache, clearBaseTableExistsCache } from '../lib/engine'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_SEARCH_TOKENS_PG_URL
const describeWithPostgres = PG_URL || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const INTERACTION_ENTITY = 'customers:customer_interaction'

describeWithPostgres('default exclusion on customers:customer_interaction with encrypted cf:* on PostgreSQL (#14330)', () => {
  jest.setTimeout(120_000)

  const originalEnv = { ...process.env }
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>
  let schemaName: string | undefined

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const orgA = randomUUID()
  const orgA2 = randomUUID()
  const orgB = randomUUID()

  const customerAId = randomUUID()
  const customerA2Id = randomUUID()
  const customerBId = randomUUID()

  const legacyMatchId = randomUUID()
  const legacyOtherId = randomUUID()
  const otherOrgId = randomUUID()
  const otherTenantId = randomUUID()
  const postUpgradeId = randomUUID()

  let legacyCiphertext = ''

  async function countIndexRows(entityId: string): Promise<number> {
    const db = orm.em.getKysely<any>()
    const row = await db
      .selectFrom('entity_indexes')
      .select(sql<number>`count(*)::int`.as('cnt'))
      .where('entity_type', '=', INTERACTION_ENTITY)
      .where('entity_id', '=', entityId)
      .executeTakeFirst()
    return Number(row?.cnt ?? 0)
  }

  async function countSearchTokenRows(entityId: string): Promise<number> {
    const db = orm.em.getKysely<any>()
    const row = await db
      .selectFrom('search_tokens')
      .select(sql<number>`count(*)::int`.as('cnt'))
      .where('entity_id', '=', entityId)
      .executeTakeFirst()
    return Number(row?.cnt ?? 0)
  }

  function createEngines() {
    const em = orm.em.fork()
    const encryption = new TenantDataEncryptionService(em, { isolatedKeyCache: true })
    const basic = new BasicQueryEngine(em, undefined, () => encryption)
    const basicQuerySpy = jest.spyOn(basic, 'query')
    const hybrid = new HybridQueryEngine(em, basic, undefined, undefined, () => encryption)
    return { em, encryption, basic, hybrid, basicQuerySpy }
  }

  beforeAll(async () => {
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_KEY = 'test-interaction-default-exclusion-secret'
    delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST

    resetKmsServiceForTests()
    invalidateAllSearchTokenSchemaCaches()
    clearSearchFieldPolicyCache()

    const entityClasses = Object.values(queryIndexEntities).filter(
      (entry) => typeof entry === 'function' && entry.name !== 'SearchToken',
    )

    if (PG_URL) {
      schemaName = `qi_excl_cf_${randomUUID().replaceAll('-', '')}`
      const admin = new Pool({ connectionString: PG_URL })
      await admin.query(`create schema "${schemaName}"`)
      await admin.end()
      orm = await MikroORM.init({
        entities: [
          CustomerEntity,
          CustomerInteraction,
          ...entityClasses,
          CustomFieldDef,
          CustomFieldValue,
          EncryptionMap,
        ],
        clientUrl: PG_URL,
        schema: schemaName,
        driverOptions: {
          options: `-c search_path=${schemaName}`,
        },
      })
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'query_index_excl_test',
          POSTGRES_USER: 'query_index_excl_test',
          POSTGRES_PASSWORD: 'query_index_excl_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()

      orm = await MikroORM.init({
        entities: [
          CustomerEntity,
          CustomerInteraction,
          ...entityClasses,
          CustomFieldDef,
          CustomFieldValue,
          EncryptionMap,
        ],
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'query_index_excl_test',
        user: 'query_index_excl_test',
        password: 'query_index_excl_test',
      })
    }
    await orm.schema.create()

    // Create compact search_tokens table (raw DDL table outside ORM metadata)
    const ddlDb = orm.em.getKysely<any>()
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
    `.execute(ddlDb)
    await sql`
      create index if not exists search_tokens_covering_lookup_idx
        on search_tokens (tenant_id, token_hash, entity_type, field, organization_id)
        include (entity_id)
    `.execute(ddlDb)
    await sql`
      create index if not exists search_tokens_entity_idx
        on search_tokens (entity_type, entity_id)
    `.execute(ddlDb)
    await sql`
      create index if not exists search_tokens_presence_idx
        on search_tokens (entity_type, tenant_id, organization_id)
    `.execute(ddlDb)

    const kms = createKmsService()
    const dekA = (await kms.getTenantDek(tenantA))!
    const dekB = (await kms.getTenantDek(tenantB))!
    expect(dekA?.key).toBeTruthy()
    expect(dekB?.key).toBeTruthy()

    const em = orm.em.fork()

    const customerA = em.create(CustomerEntity, {
      id: customerAId,
      kind: 'person',
      displayName: 'Acme Contact',
      tenantId: tenantA,
      organizationId: orgA,
      isActive: true,
    })
    const customerA2 = em.create(CustomerEntity, {
      id: customerA2Id,
      kind: 'person',
      displayName: 'Same Tenant Other Org Contact',
      tenantId: tenantA,
      organizationId: orgA2,
      isActive: true,
    })
    const customerB = em.create(CustomerEntity, {
      id: customerBId,
      kind: 'person',
      displayName: 'Other Tenant Contact',
      tenantId: tenantB,
      organizationId: orgB,
      isActive: true,
    })

    // Encrypted custom field (`policy_ref`) + plaintext custom field (`category`)
    em.create(CustomFieldDef, {
      entityId: INTERACTION_ENTITY,
      key: 'policy_ref',
      kind: 'text',
      configJson: { encrypted: true },
      tenantId: tenantA,
      organizationId: orgA,
      isActive: true,
    })
    em.create(CustomFieldDef, {
      entityId: INTERACTION_ENTITY,
      key: 'category',
      kind: 'text',
      configJson: {},
      tenantId: tenantA,
      organizationId: orgA,
      isActive: true,
    })
    em.create(CustomFieldDef, {
      entityId: INTERACTION_ENTITY,
      key: 'policy_ref',
      kind: 'text',
      configJson: { encrypted: true },
      tenantId: tenantA,
      organizationId: orgA2,
      isActive: true,
    })
    em.create(CustomFieldDef, {
      entityId: INTERACTION_ENTITY,
      key: 'category',
      kind: 'text',
      configJson: {},
      tenantId: tenantA,
      organizationId: orgA2,
      isActive: true,
    })
    em.create(CustomFieldDef, {
      entityId: INTERACTION_ENTITY,
      key: 'policy_ref',
      kind: 'text',
      configJson: { encrypted: true },
      tenantId: tenantB,
      organizationId: orgB,
      isActive: true,
    })

    em.create(CustomerInteraction, {
      id: legacyMatchId,
      entity: customerA,
      tenantId: tenantA,
      organizationId: orgA,
      interactionType: 'call',
      title: 'Legacy claim follow-up',
      status: 'done',
    })
    em.create(CustomerInteraction, {
      id: legacyOtherId,
      entity: customerA,
      tenantId: tenantA,
      organizationId: orgA,
      interactionType: 'note',
      title: 'Unrelated support note',
      status: 'done',
    })
    em.create(CustomerInteraction, {
      id: otherOrgId,
      entity: customerA2,
      tenantId: tenantA,
      organizationId: orgA2,
      interactionType: 'call',
      title: 'Same tenant different org matching policy',
      status: 'done',
    })
    em.create(CustomerInteraction, {
      id: otherTenantId,
      entity: customerB,
      tenantId: tenantB,
      organizationId: orgB,
      interactionType: 'call',
      title: 'Other tenant matching policy',
      status: 'done',
    })

    legacyCiphertext = encryptWithAesGcm('POL-2026-LEGACY-77', dekA.key).value!
    const otherCiphertext = encryptWithAesGcm('POL-2026-OTHER-11', dekA.key).value!
    const otherOrgCiphertext = encryptWithAesGcm('POL-2026-LEGACY-77', dekA.key).value!
    const otherTenantCiphertext = encryptWithAesGcm('POL-2026-LEGACY-77', dekB.key).value!

    em.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: legacyMatchId,
      fieldKey: 'policy_ref',
      valueText: legacyCiphertext,
      tenantId: tenantA,
      organizationId: orgA,
    })
    em.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: legacyMatchId,
      fieldKey: 'category',
      valueText: 'billing',
      tenantId: tenantA,
      organizationId: orgA,
    })
    em.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: legacyOtherId,
      fieldKey: 'policy_ref',
      valueText: otherCiphertext,
      tenantId: tenantA,
      organizationId: orgA,
    })
    em.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: legacyOtherId,
      fieldKey: 'category',
      valueText: 'support',
      tenantId: tenantA,
      organizationId: orgA,
    })
    em.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: otherOrgId,
      fieldKey: 'policy_ref',
      valueText: otherOrgCiphertext,
      tenantId: tenantA,
      organizationId: orgA2,
    })
    em.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: otherOrgId,
      fieldKey: 'category',
      valueText: 'billing',
      tenantId: tenantA,
      organizationId: orgA2,
    })
    em.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: otherTenantId,
      fieldKey: 'policy_ref',
      valueText: otherTenantCiphertext,
      tenantId: tenantB,
      organizationId: orgB,
    })
    await em.flush()

    // Simulate pre-upgrade indexing: temporarily opt into indexing to populate genuine
    // entity_indexes + search_tokens rows for the 4 pre-upgrade interactions, then restore
    // the default (unset env).
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = `-${INTERACTION_ENTITY}`
    try {
      const seedEm = orm.em.fork()
      for (const seed of [
        { recordId: legacyMatchId, tenantId: tenantA, organizationId: orgA },
        { recordId: legacyOtherId, tenantId: tenantA, organizationId: orgA },
        { recordId: otherOrgId, tenantId: tenantA, organizationId: orgA2 },
        { recordId: otherTenantId, tenantId: tenantB, organizationId: orgB },
      ]) {
        const res = await upsertIndexRow(seedEm, {
          entityType: INTERACTION_ENTITY,
          recordId: seed.recordId,
          tenantId: seed.tenantId,
          organizationId: seed.organizationId,
        })
        expect(res.doc).not.toBeNull()
      }
    } finally {
      delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    }

    // Seed coverage snapshot representing healthy pre-upgrade index coverage
    await sql`
      insert into entity_index_coverage (entity_type, tenant_id, organization_id, with_deleted, base_count, indexed_count, refreshed_at)
      values
        (${INTERACTION_ENTITY}, ${tenantA}::uuid, ${orgA}::uuid, false, 2, 2, now()),
        (${INTERACTION_ENTITY}, ${tenantA}::uuid, ${orgA2}::uuid, false, 1, 1, now()),
        (${INTERACTION_ENTITY}, ${tenantB}::uuid, ${orgB}::uuid, false, 1, 1, now())
    `.execute(ddlDb)

    // Create a post-upgrade interaction (not pre-indexed)
    const postEm = orm.em.fork()
    const postCustomer = await postEm.findOneOrFail(CustomerEntity, { id: customerAId })
    postEm.create(CustomerInteraction, {
      id: postUpgradeId,
      entity: postCustomer,
      tenantId: tenantA,
      organizationId: orgA,
      interactionType: 'call',
      title: 'Post-upgrade encrypted policy call',
      status: 'done',
    })
    postEm.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: postUpgradeId,
      fieldKey: 'policy_ref',
      valueText: encryptWithAesGcm('POL-2026-NEWLY-99', dekA.key).value!,
      tenantId: tenantA,
      organizationId: orgA,
    })
    postEm.create(CustomFieldValue, {
      entityId: INTERACTION_ENTITY,
      recordId: postUpgradeId,
      fieldKey: 'category',
      valueText: 'billing',
      tenantId: tenantA,
      organizationId: orgA,
    })
    await postEm.flush()
  })

  beforeEach(() => {
    clearSearchTokenPresenceCache()
    clearEncryptedLikeFieldsCache()
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
  })

  afterEach(() => {
    delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
  })

  afterAll(async () => {
    process.env = originalEnv
    resetKmsServiceForTests()
    clearSearchFieldPolicyCache()
    invalidateAllSearchTokenSchemaCaches()
    try {
      if (orm) {
        try {
          if (schemaName) {
            const ddlDb = orm.em.getKysely<any>()
            await sql.raw(`drop schema if exists "${schemaName}" cascade`).execute(ddlDb)
          }
        } finally {
          await orm.close(true)
        }
      }
    } finally {
      if (postgres) {
        await postgres.stop()
      }
    }
  })

  it('falls back to BasicQueryEngine by default while preserving pre-upgrade encrypted cf:* token hits and skipping new writes', async () => {
    delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    const { em, encryption, hybrid, basicQuerySpy } = createEngines()

    // 1. Pre-upgrade encrypted cf:policy_ref remains queryable through BasicQueryEngine's
    // search_tokens lookup until ordinary maintenance or an explicit purge removes them.
    const legacyResult = await hybrid.query<{ id: string; cf_policy_ref?: string }>(INTERACTION_ENTITY, {
      tenantId: tenantA,
      organizationId: orgA,
      fields: ['id', 'cf:policy_ref'],
      filters: [{ field: 'cf:policy_ref', op: 'ilike', value: '%LEGACY-77%' }],
      skipAutoReindex: true,
    })
    expect(basicQuerySpy).toHaveBeenCalledTimes(1)
    expect(legacyResult.items.map((row) => row.id)).toEqual([legacyMatchId])
    expect(await decryptCustomFieldValue(legacyResult.items[0].cf_policy_ref, tenantA, encryption)).toBe('POL-2026-LEGACY-77')

    // 2. Raw ciphertext substring must never match via SQL ILIKE on the fallback path.
    const rawCipherProbe = legacyCiphertext.split(':')[1]?.slice(0, 12)
    expect(rawCipherProbe).toBeTruthy()
    expect(rawCipherProbe).not.toBe('ciphertext')
    const cipherResult = await hybrid.query<{ id: string }>(INTERACTION_ENTITY, {
      tenantId: tenantA,
      organizationId: orgA,
      fields: ['id'],
      filters: [{ field: 'cf:policy_ref', op: 'ilike', value: `%${rawCipherProbe}%` }],
      skipAutoReindex: true,
    })
    expect(cipherResult.items).toEqual([])

    // 3. New writes under default exclusion skip indexing (no entity_indexes or search_tokens).
    const writeRes = await upsertIndexRow(em, {
      entityType: INTERACTION_ENTITY,
      recordId: postUpgradeId,
      tenantId: tenantA,
      organizationId: orgA,
    })
    expect(writeRes.doc).toBeNull()
    expect(await countIndexRows(postUpgradeId)).toBe(0)
    expect(await countSearchTokenRows(postUpgradeId)).toBe(0)

    // Un-indexed post-upgrade encrypted cf:* does not match $ilike, while plaintext cf:* still works.
    const postEncrypted = await hybrid.query<{ id: string }>(INTERACTION_ENTITY, {
      tenantId: tenantA,
      organizationId: orgA,
      fields: ['id'],
      filters: [{ field: 'cf:policy_ref', op: 'ilike', value: '%NEWLY-99%' }],
      skipAutoReindex: true,
    })
    expect(postEncrypted.items).toEqual([])

    const plaintextCf = await hybrid.query<{ id: string }>(INTERACTION_ENTITY, {
      tenantId: tenantA,
      organizationId: orgA,
      fields: ['id'],
      filters: [{ field: 'cf:category', op: 'eq', value: 'billing' }],
      skipAutoReindex: true,
    })
    expect(plaintextCf.items.map((row) => row.id).sort()).toEqual([legacyMatchId, postUpgradeId].sort())

    // 4. Ordinary per-record maintenance of a legacy interaction under default exclusion
    // deletes its old projection and search_tokens; opting back in restores both.
    let legacyRestored = false
    try {
      const maintainedLegacy = await upsertIndexRow(em, {
        entityType: INTERACTION_ENTITY,
        recordId: legacyMatchId,
        tenantId: tenantA,
        organizationId: orgA,
      })
      expect(maintainedLegacy.doc).toBeNull()
      expect(await countIndexRows(legacyMatchId)).toBe(0)
      expect(await countSearchTokenRows(legacyMatchId)).toBe(0)

      const afterMaintenance = await hybrid.query<{ id: string }>(INTERACTION_ENTITY, {
        tenantId: tenantA,
        organizationId: orgA,
        fields: ['id'],
        filters: [{ field: 'cf:policy_ref', op: 'ilike', value: '%LEGACY-77%' }],
        skipAutoReindex: true,
      })
      expect(afterMaintenance.items).toEqual([])

      process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = `-${INTERACTION_ENTITY}`
      const restoredLegacy = await upsertIndexRow(em, {
        entityType: INTERACTION_ENTITY,
        recordId: legacyMatchId,
        tenantId: tenantA,
        organizationId: orgA,
      })
      expect(restoredLegacy.doc).not.toBeNull()
      expect(await countIndexRows(legacyMatchId)).toBe(1)
      expect(await countSearchTokenRows(legacyMatchId)).toBeGreaterThan(0)
      legacyRestored = true

      const afterRestore = await hybrid.query<{ id: string; cf_policy_ref?: string }>(INTERACTION_ENTITY, {
        tenantId: tenantA,
        organizationId: orgA,
        fields: ['id', 'cf:policy_ref'],
        filters: [{ field: 'cf:policy_ref', op: 'ilike', value: '%LEGACY-77%' }],
        skipAutoReindex: true,
      })
      expect(afterRestore.items.map((row) => row.id)).toEqual([legacyMatchId])
      expect(afterRestore.items[0].cf_policy_ref).toBe('POL-2026-LEGACY-77')
    } finally {
      if (!legacyRestored) {
        process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = `-${INTERACTION_ENTITY}`
        await upsertIndexRow(em, {
          entityType: INTERACTION_ENTITY,
          recordId: legacyMatchId,
          tenantId: tenantA,
          organizationId: orgA,
        })
      }
      delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    }
  })

  it('re-enables HybridQueryEngine indexing and encrypted cf:* queries when opted back in via -customers:customer_interaction', async () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = `-${INTERACTION_ENTITY}`
    const { em, hybrid, basicQuerySpy } = createEngines()
    const ddlDb = orm.em.getKysely<any>()

    try {
      // Opting back in allows upsertIndexRow to write entity_indexes + encrypted search_tokens
      const writeRes = await upsertIndexRow(em, {
        entityType: INTERACTION_ENTITY,
        recordId: postUpgradeId,
        tenantId: tenantA,
        organizationId: orgA,
      })
      expect(writeRes.doc).not.toBeNull()
      expect(await countIndexRows(postUpgradeId)).toBe(1)
      expect(await countSearchTokenRows(postUpgradeId)).toBeGreaterThan(0)

      // Keep coverage aligned with the 3 indexed rows in (tenantA, orgA), matching a rebuild
      await sql`
        update entity_index_coverage
           set base_count = 3, indexed_count = 3, refreshed_at = now()
         where entity_type = ${INTERACTION_ENTITY}
           and tenant_id = ${tenantA}::uuid
           and organization_id = ${orgA}::uuid
           and with_deleted = false
      `.execute(ddlDb)

      // Querying the newly indexed interaction runs directly on HybridQueryEngine (no fallback)
      const newlyIndexed = await hybrid.query<{ id: string; cf_policy_ref?: string }>(INTERACTION_ENTITY, {
        tenantId: tenantA,
        organizationId: orgA,
        fields: ['id', 'cf:policy_ref'],
        filters: [{ field: 'cf:policy_ref', op: 'ilike', value: '%NEWLY-99%' }],
        skipAutoReindex: true,
      })
      expect(basicQuerySpy).toHaveBeenCalledTimes(0)
      expect(newlyIndexed.items.map((row) => row.id)).toEqual([postUpgradeId])
      expect(newlyIndexed.items[0].cf_policy_ref).toBe('POL-2026-NEWLY-99')

      // Pre-existing interaction resolves on HybridQueryEngine without cross-org or cross-tenant leakage
      const legacyIndexed = await hybrid.query<{ id: string; cf_policy_ref?: string }>(INTERACTION_ENTITY, {
        tenantId: tenantA,
        organizationId: orgA,
        fields: ['id', 'cf:policy_ref'],
        filters: [{ field: 'cf:policy_ref', op: 'ilike', value: '%LEGACY-77%' }],
        skipAutoReindex: true,
      })
      expect(basicQuerySpy).toHaveBeenCalledTimes(0)
      expect(legacyIndexed.items.map((row) => row.id)).toEqual([legacyMatchId])
      expect(legacyIndexed.items[0].cf_policy_ref).toBe('POL-2026-LEGACY-77')
    } finally {
      // Restore unindexed state for postUpgradeId so tests remain order-independent
      await sql`
        delete from entity_indexes
         where entity_type = ${INTERACTION_ENTITY}
           and entity_id = ${postUpgradeId}
      `.execute(ddlDb)
      await sql`
        delete from search_tokens
         where entity_id = ${postUpgradeId}::uuid
      `.execute(ddlDb)
      await sql`
        update entity_index_coverage
           set base_count = 2, indexed_count = 2, refreshed_at = now()
         where entity_type = ${INTERACTION_ENTITY}
           and tenant_id = ${tenantA}::uuid
           and organization_id = ${orgA}::uuid
           and with_deleted = false
      `.execute(ddlDb)
    }
  })

  it('re-excludes customers:customer_interaction when a later positive entry overrides -customers:customer_interaction', async () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = `-${INTERACTION_ENTITY},${INTERACTION_ENTITY}`
    const { em, encryption, hybrid, basicQuerySpy } = createEngines()

    expect(
      await buildIndexDoc(em, {
        entityType: INTERACTION_ENTITY,
        recordId: postUpgradeId,
        tenantId: tenantA,
        organizationId: orgA,
      }),
    ).toBeNull()

    const skippedWrite = await upsertIndexRow(em, {
      entityType: INTERACTION_ENTITY,
      recordId: postUpgradeId,
      tenantId: tenantA,
      organizationId: orgA,
    })
    expect(skippedWrite.doc).toBeNull()
    expect(await countIndexRows(postUpgradeId)).toBe(0)
    expect(await countSearchTokenRows(postUpgradeId)).toBe(0)

    // Pre-existing seeded interaction routes back through BasicQueryEngine fallback with tenant/org isolation
    const fallbackResult = await hybrid.query<{ id: string; cf_policy_ref?: string }>(INTERACTION_ENTITY, {
      tenantId: tenantA,
      organizationId: orgA,
      fields: ['id', 'cf:policy_ref'],
      filters: [{ field: 'cf:policy_ref', op: 'ilike', value: '%LEGACY-77%' }],
      skipAutoReindex: true,
    })
    expect(basicQuerySpy).toHaveBeenCalledTimes(1)
    expect(fallbackResult.items.map((row) => row.id)).toEqual([legacyMatchId])
    expect(await decryptCustomFieldValue(fallbackResult.items[0].cf_policy_ref, tenantA, encryption)).toBe('POL-2026-LEGACY-77')
  })
})
