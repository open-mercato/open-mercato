/** @jest-environment node */
/**
 * Real PostgreSQL `pool.max = 1` liveness regression tests for #11996.
 *
 * Proves that callers holding the sole connection of a `pool.max = 1` PostgreSQL pool
 * inside an open Kysely transaction (`trx`) complete cold-cache `upsertIndexRow(..., { trx })`,
 * `shouldIndexDocumentSection`, and `backfillSearchTokens` (`backfillLockedCandidateBatch`)
 * without checking out a nested connection or deadlocking.
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { invalidateEncryptionPolicyMemos } from '@open-mercato/shared/lib/encryption/policyMemo'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { clearSearchTokenKeyCache } from '@open-mercato/shared/lib/search/tokenKey'
import {
  clearSearchTokenDictionaryCache,
  lookupSearchTokenEntityTypeId,
  lookupSearchTokenFieldId,
} from '@open-mercato/shared/lib/search/dictionary'
import { clearSearchFieldPolicyCache } from '@open-mercato/shared/lib/search/fieldPolicy'
import { invalidateAllSearchTokenSchemaCaches } from '@open-mercato/shared/lib/search/storageMode'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import {
  AttachmentDocumentExtraction,
  AttachmentDocumentSection,
  AttachmentPartition,
} from '@open-mercato/core/modules/attachments/data/entities'
import {
  DOCUMENT_SECTION_SEARCH_ENTITY_ID,
  shouldIndexDocumentSection,
} from '@open-mercato/core/modules/attachments/search'
import { CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import customersSearchConfig from '@open-mercato/core/modules/customers/search'
import * as queryIndexEntities from '../data/entities'
import { Migration20261208000000_query_index_compact_search_tokens } from '../migrations/Migration20261208000000_query_index_compact_search_tokens'
import { upsertIndexRow } from '../lib/indexer'
import { replaceSearchTokensForRecord } from '../lib/search-tokens'
import { createSearchTokenGateQueryEngine, passesSearchTokenIndexGates } from '../lib/search-entity-policy'
import { backfillSearchTokens, loadBackfillDocsForChunk } from '../lib/search-tokens-backfill'
import { createTokenDocDecryptor } from '../lib/decrypt-for-tokens'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_SEARCH_TOKENS_PG_URL
const useContainer = !PG_URL && process.env.OM_PG_INTEGRATION === '1'
const describePostgres = PG_URL || useContainer ? describe : describe.skip

const CUSTOMER_ENTITY = 'customers:customer_entity'
const FIXTURE_ENTITY_IDS = {
  customers: {
    customer_entity: CUSTOMER_ENTITY,
  },
  attachments: {
    attachment_document_section: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
    attachment_document_extraction: 'attachments:attachment_document_extraction',
    attachment_partition: 'attachments:attachment_partition',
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
  const migration = new Migration20261208000000_query_index_compact_search_tokens(null as any, null as any)
  const queries: string[] = []
  ;(migration as any).addSql = (statement: string) => {
    queries.push(statement)
  }
  await migration.up()
  for (const statement of queries) {
    await sql.raw(statement).execute(db)
  }
}

function createStaticKms(dekByTenant: Map<string, string>): KmsService {
  const getOrCreate = (tenantId: string): string => {
    const existing = dekByTenant.get(tenantId)
    if (existing) return existing
    const created = generateDek()
    dekByTenant.set(tenantId, created)
    return created
  }
  return {
    isHealthy: () => true,
    async getTenantDek(tenantId: string): Promise<TenantDek | null> {
      const key = dekByTenant.get(tenantId)
      return key ? { tenantId, key, fetchedAt: Date.now() } : null
    },
    async createTenantDek(tenantId: string): Promise<TenantDek | null> {
      return { tenantId, key: getOrCreate(tenantId), fetchedAt: Date.now() }
    },
    async getTenantReadDeks(tenantId: string): Promise<TenantDek[]> {
      const key = dekByTenant.get(tenantId)
      return key ? [{ tenantId, key, fetchedAt: Date.now() }] : []
    },
  }
}

describePostgres('PostgreSQL pool.max = 1 transactional liveness (#11996)', () => {
  jest.setTimeout(120_000)

  const originalEnv = { ...process.env }
  let previousSearchConfigs: ReturnType<typeof getSearchModuleConfigs>
  let previousEntityIds: ReturnType<typeof getEntityIds>
  let postgres: StartedTestContainer | undefined
  let connectionString: string | undefined
  const createdSchemas: string[] = []

  beforeAll(async () => {
    previousSearchConfigs = getSearchModuleConfigs()
    previousEntityIds = getEntityIds(false)
    registerSearchModuleConfigs([
      customersSearchConfig,
      {
        entities: [
          {
            entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
            shouldIndex: shouldIndexDocumentSection,
          },
        ],
      },
    ])
    registerEntityIds(FIXTURE_ENTITY_IDS)
    clearSearchFieldPolicyCache()

    if (PG_URL) {
      connectionString = PG_URL
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'trx_liveness_test',
          POSTGRES_USER: 'trx_liveness_test',
          POSTGRES_PASSWORD: 'trx_liveness_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      connectionString = `postgres://trx_liveness_test:trx_liveness_test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/trx_liveness_test`
    }
  }, 120_000)

  afterAll(async () => {
    process.env = { ...originalEnv }
    registerSearchModuleConfigs(previousSearchConfigs)
    registerEntityIds(previousEntityIds)
    clearSearchFieldPolicyCache()
    clearSearchTokenKeyCache()
    clearSearchTokenDictionaryCache()
    invalidateAllSearchTokenSchemaCaches()
    invalidateEncryptionPolicyMemos()
    clearEncryptedLikeFieldsCache()
    try {
      if (connectionString && createdSchemas.length) {
        const admin = new Pool({ connectionString })
        try {
          for (const schemaName of createdSchemas) {
            await admin.query(`drop schema if exists "${schemaName}" cascade`)
          }
        } finally {
          await admin.end()
        }
      }
    } finally {
      await postgres?.stop()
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
    invalidateEncryptionPolicyMemos()
    clearEncryptedLikeFieldsCache()
  })

  async function initSingleConnectionOrm(prefix: string) {
    if (!connectionString) throw new Error('[internal] PostgreSQL connection string not initialized')
    const schemaName = `${prefix}_${randomUUID().replaceAll('-', '')}`
    createdSchemas.push(schemaName)
    const admin = new Pool({ connectionString })
    try {
      await admin.query(`create schema "${schemaName}"`)
    } finally {
      await admin.end()
    }

    const entityClasses = Object.values(queryIndexEntities).filter(
      (entry) => typeof entry === 'function' && entry.name !== 'SearchToken',
    )
    const orm = await MikroORM.init({
      entities: [
        CustomerEntity,
        AttachmentPartition,
        AttachmentDocumentExtraction,
        AttachmentDocumentSection,
        ...entityClasses,
        CustomFieldDef,
        CustomFieldValue,
        EncryptionMap,
      ],
      clientUrl: connectionString,
      schema: schemaName,
      pool: { min: 0, max: 1, acquireTimeoutMillis: 2_000 },
      driverOptions: {
        connectionTimeoutMillis: 2_000,
        options: `-c search_path=${schemaName}`,
      },
    })
    await orm.schema.create()
    return { orm, schemaName }
  }

  test('proves cold-cache upsertIndexRow(..., { trx }), shouldIndexDocumentSection, and backfillLockedCandidateBatch complete on pool.max = 1 without deadlocking', async () => {
    const { orm } = await initSingleConnectionOrm('trx_liveness')
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const customerId = randomUUID()
    const unTrxCustomerId = randomUUID()
    const partitionId = randomUUID()
    const attachmentId = randomUUID()
    const extractionId = randomUUID()
    const sectionId = randomUUID()
    const tenantDek = generateDek()
    const kms = createStaticKms(new Map([[tenantId, tenantDek]]))

    try {
      const em = orm.em.fork({ clear: true, disableContextResolution: true })
      const db = em.getKysely<any>()
      for (const stmt of createLegacySearchTokensDdl()) {
        await sql.raw(stmt).execute(db)
      }
      await runCompactMigration(db)

      const encryption = new TenantDataEncryptionService(em as any, { kms })
      // Bind our deterministic KMS-backed encryption service to `em` via resolveTenantEncryptionService cache
      // by monkey-patching em's cached resolution through `resolveTenantEncryptionService` override on em.
      const originalResolve = resolveTenantEncryptionService(em as any)
      if (originalResolve) {
        Object.assign(originalResolve, {
          kms,
          isEnabled: () => true,
        })
      }

      // Seed encryption_maps for customer_entity, attachment_document_section, extraction, and partition.
      const seedMaps = [
        { entityId: CUSTOMER_ENTITY, fields: [{ field: 'display_name' }] },
        { entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID, fields: [{ field: 'text' }] },
        { entityId: 'attachments:attachment_document_extraction', fields: [{ field: 'normalized_text' }] },
        { entityId: 'attachments:attachment_partition', fields: [{ field: 'description' }] },
      ]
      for (const item of seedMaps) {
        await db.insertInto('encryption_maps' as any).values({
          id: randomUUID(),
          entity_id: item.entityId,
          tenant_id: tenantId,
          organization_id: organizationId,
          fields_json: JSON.stringify(item.fields),
          is_active: true,
          created_at: new Date(),
          updated_at: new Date(),
        }).execute()
      }

      // Seed customer row (encrypted display_name) for transactional upsertIndexRow + backfill.
      const sealedDisplayName = encryptWithAesGcm('Zoe Transactional Liveness', tenantDek).value
      await db.insertInto('customer_entities' as any).values({
        id: customerId,
        tenant_id: tenantId,
        organization_id: organizationId,
        kind: 'person',
        display_name: sealedDisplayName,
        is_active: true,
        created_at: new Date(),
        updated_at: new Date(),
      }).execute()

      // Seed second customer row for non-transactional control (no regression when trx is omitted).
      const sealedControlName = encryptWithAesGcm('Liam Control Outside Trx', tenantDek).value
      await db.insertInto('customer_entities' as any).values({
        id: unTrxCustomerId,
        tenant_id: tenantId,
        organization_id: organizationId,
        kind: 'person',
        display_name: sealedControlName,
        is_active: true,
        created_at: new Date(),
        updated_at: new Date(),
      }).execute()

      // Seed attachment partition + extraction + document section for shouldIndexDocumentSection gate.
      await db.insertInto('attachment_partitions' as any).values({
        id: partitionId,
        code: 'docs-liveness',
        title: 'Liveness Partition',
        description: encryptWithAesGcm('Confidential partition notes', tenantDek).value,
        storage_driver: 'local',
        is_public: false,
        requires_ocr: false,
        extract_document_structure: true,
        index_document_sections: true,
        tenant_id: tenantId,
        organization_id: organizationId,
        created_at: new Date(),
        updated_at: new Date(),
      }).execute()

      await db.insertInto('attachment_document_extractions' as any).values({
        id: extractionId,
        tenant_id: tenantId,
        organization_id: organizationId,
        attachment_id: attachmentId,
        partition_code: 'docs-liveness',
        content_sha256: 'a'.repeat(64),
        engine: 'pdf',
        engine_version: 1,
        status: 'completed',
        normalized_text: encryptWithAesGcm('Extracted confidential text', tenantDek).value,
        created_at: new Date(),
        updated_at: new Date(),
      }).execute()

      const sealedSectionText = encryptWithAesGcm('Quarterly treasury liveness memo', tenantDek).value
      await db.insertInto('attachment_document_sections' as any).values({
        id: sectionId,
        tenant_id: tenantId,
        organization_id: organizationId,
        extraction_id: extractionId,
        attachment_id: attachmentId,
        ordinal: 0,
        depth: 1,
        kind: 'section',
        heading: 'Treasury',
        heading_path: JSON.stringify(['Treasury']),
        text: sealedSectionText,
        char_start: 0,
        char_end: 32,
        anchor_key: 'sec-0',
        text_sha256: 'b'.repeat(64),
        token_estimate: 6,
        source: 'native',
        created_at: new Date(),
      }).execute()

      // 0. Harness sanity check: confirm pool.max = 1 genuinely rejects nested em.execute checkouts
      //    while a Kysely trx holds the single pool connection.
      invalidateEncryptionPolicyMemos()
      await db.transaction().execute(async (trx) => {
        await expect(
          encryption.getEncryptedFieldNames(CUSTOMER_ENTITY, tenantId, organizationId),
        ).rejects.toThrow()
        // Same cold lookup WITH trx succeeds immediately on the held connection.
        await expect(
          encryption.getEncryptedFieldNames(CUSTOMER_ENTITY, tenantId, organizationId, { trx }),
        ).resolves.toEqual(['display_name'])
      })

      // 1. Cold-cache `upsertIndexRow(..., { trx })` on `customers:customer_entity` inside open Kysely trx.
      invalidateEncryptionPolicyMemos()
      clearEncryptedLikeFieldsCache()
      clearSearchTokenDictionaryCache()
      await db.transaction().execute(async (trx) => {
        const result = await upsertIndexRow(em, {
          entityType: CUSTOMER_ENTITY,
          recordId: customerId,
          tenantId,
          organizationId,
          trx,
        })
        expect(result.created).toBe(true)
        expect(result.doc).toBeTruthy()
      })

      const customerTokens = await db
        .selectFrom('search_tokens' as any)
        .selectAll()
        .where('entity_id' as any, '=', customerId)
        .execute()
      expect(customerTokens.length).toBeGreaterThan(0)

      // 2. Cold-cache `shouldIndexDocumentSection` + `upsertIndexRow(..., { trx })` on document section
      //    inside open Kysely trx with pool.max = 1.
      invalidateEncryptionPolicyMemos()
      clearEncryptedLikeFieldsCache()
      clearSearchTokenDictionaryCache()
      await db.transaction().execute(async (trx) => {
        const gateEngine = createSearchTokenGateQueryEngine(em, trx, encryption)
        const allowed = await passesSearchTokenIndexGates(
          DOCUMENT_SECTION_SEARCH_ENTITY_ID,
          [shouldIndexDocumentSection],
          {
            recordId: sectionId,
            record: {
              id: sectionId,
              extraction_id: extractionId,
              attachment_id: attachmentId,
              text: 'Quarterly treasury liveness memo',
            },
            tenantId,
            organizationId,
            queryEngine: gateEngine,
            executor: trx,
          },
        )
        expect(allowed).toBe(true)

        // Reset policy memos again so `upsertIndexRow` also starts cold inside the same trx.
        invalidateEncryptionPolicyMemos()
        clearEncryptedLikeFieldsCache()
        const sectionResult = await upsertIndexRow(em, {
          entityType: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
          recordId: sectionId,
          tenantId,
          organizationId,
          trx,
        })
        expect(sectionResult.created).toBe(true)
      })

      const sectionTokens = await db
        .selectFrom('search_tokens' as any)
        .selectAll()
        .where('entity_id' as any, '=', sectionId)
        .execute()
      expect(sectionTokens.length).toBeGreaterThan(0)

      // 3. Cold-cache `backfillSearchTokens` (which runs `backfillLockedCandidateBatch` under advisory
      //    locks inside `db.transaction().setIsolationLevel('read committed')`) on pool.max = 1.
      await db.deleteFrom('search_tokens' as any).execute()
      invalidateEncryptionPolicyMemos()
      clearEncryptedLikeFieldsCache()
      clearSearchTokenDictionaryCache()
      const customerBackfill = await backfillSearchTokens(em, {
        entityType: CUSTOMER_ENTITY,
        batchSize: 10,
        partitions: 1,
        skipIndexes: true,
        force: true,
        kmsService: kms,
        encryptionService: encryption as any,
      })
      expect(customerBackfill.rowsWritten).toBeGreaterThanOrEqual(2)

      invalidateEncryptionPolicyMemos()
      clearEncryptedLikeFieldsCache()
      clearSearchTokenDictionaryCache()
      const sectionBackfill = await backfillSearchTokens(em, {
        entityType: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
        batchSize: 10,
        partitions: 1,
        skipIndexes: true,
        force: true,
        kmsService: kms,
        encryptionService: encryption as any,
      })
      expect(sectionBackfill.rowsWritten).toBeGreaterThanOrEqual(1)

      // Also prove cold-cache inner-trx fallback inside `loadBackfillDocsForChunk` (zero pre-warmed
      // scopes and cold policy memos) completes cleanly on pool.max = 1 without deadlocking.
      invalidateEncryptionPolicyMemos()
      clearEncryptedLikeFieldsCache()
      await db.transaction().setIsolationLevel('read committed').execute(async (trx) => {
        const freshRows = await trx
          .selectFrom('attachment_document_sections' as any)
          .selectAll()
          .where('id' as any, '=', sectionId)
          .execute() as Array<Record<string, unknown>>
        const { decryptDoc, ciphertextGuard } = createTokenDocDecryptor(encryption)
        const prepared = await loadBackfillDocsForChunk({
          em,
          db: trx,
          target: {
            entityType: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
            tableName: 'attachment_document_sections',
            isGlobal: false,
            idIsUuid: true,
            hasTenantColumn: true,
            tenantNullable: true,
            hasOrganizationColumn: true,
            hasDeletedColumn: false,
          } as any,
          rows: freshRows,
          optionalTables: {
            hasCustomFieldValues: true,
            hasCustomFieldDefs: true,
            hasEntityTranslations: false,
          },
          inTransaction: true,
          encryptedFieldsByTenant: new Map(),
          encryption,
          decryptDoc,
          ciphertextGuard,
          gateQueryEngine: createSearchTokenGateQueryEngine(em, trx, encryption),
        })
        expect(prepared).toHaveLength(1)
        expect(prepared[0]?.doc.text).toBe('Quarterly treasury liveness memo')
        expect(prepared[0]?.encryptedFields?.has('text')).toBe(true)

        // Also verify getEncryptedFieldNamesBatch resolves policies on the active Kysely trx on pool.max = 1.
        invalidateEncryptionPolicyMemos()
        const batchFields = await encryption.getEncryptedFieldNamesBatch(
          [CUSTOMER_ENTITY, DOCUMENT_SECTION_SEARCH_ENTITY_ID],
          tenantId,
          organizationId,
          { ignoreRuntimeHealth: true, em, trx },
        )
        expect(batchFields.get(CUSTOMER_ENTITY)).toEqual(['display_name'])
        expect(batchFields.get(DOCUMENT_SECTION_SEARCH_ENTITY_ID)).toEqual(['text'])
      })

      const backfilledCustomerTokens = await db
        .selectFrom('search_tokens' as any)
        .selectAll()
        .where('entity_id' as any, '=', customerId)
        .execute()
      expect(backfilledCustomerTokens.length).toBeGreaterThan(0)

      const backfilledSectionTokens = await db
        .selectFrom('search_tokens' as any)
        .selectAll()
        .where('entity_id' as any, '=', sectionId)
        .execute()
      expect(backfilledSectionTokens.length).toBeGreaterThan(0)

      // 4. Regression check: omitting `trx` outside a transaction still works identically.
      invalidateEncryptionPolicyMemos()
      const controlResult = await upsertIndexRow(em, {
        entityType: CUSTOMER_ENTITY,
        recordId: unTrxCustomerId,
        tenantId,
        organizationId,
      })
      expect(controlResult.created).toBe(true)
      const controlTokens = await db
        .selectFrom('search_tokens' as any)
        .selectAll()
        .where('entity_id' as any, '=', unTrxCustomerId)
        .execute()
      expect(controlTokens.length).toBeGreaterThan(0)

      // 5. Delta invariant (#12074): a rolled-back transactional token write allocating brand-new
      // dictionary IDs on the caller trx rolls back both rows and dictionary entries without
      // poisoning the process-global dictionary cache.
      clearSearchTokenDictionaryCache()
      const rollbackEntityType = `customers:rollback_probe_${randomUUID().slice(0, 8)}`
      const rollbackField = `rollback_field_${randomUUID().slice(0, 8)}`
      const rollbackRecordId = randomUUID()
      const rollbackError = new Error('intentional rollback for dictionary cache isolation')
      await expect(
        db.transaction().setIsolationLevel('read committed').execute(async (trx) => {
          await replaceSearchTokensForRecord(
            db,
            {
              entityType: rollbackEntityType,
              recordId: rollbackRecordId,
              tenantId,
              organizationId,
              doc: { [rollbackField]: 'ephemeral rollback token value' },
              encryptedFields: new Set(),
              keyDeps: { encryptionService: encryption as any, kmsService: kms },
            },
            { trx },
          )
          // Verify dictionary IDs were genuinely allocated on trx before rolling back.
          expect(await lookupSearchTokenEntityTypeId(trx, rollbackEntityType)).not.toBeNull()
          expect(await lookupSearchTokenFieldId(trx, rollbackField)).not.toBeNull()
          throw rollbackError
        }),
      ).rejects.toThrow(rollbackError)

      expect(await lookupSearchTokenEntityTypeId(db, rollbackEntityType)).toBeNull()
      expect(await lookupSearchTokenFieldId(db, rollbackField)).toBeNull()
      const rolledBackTokens = await db
        .selectFrom('search_tokens' as any)
        .selectAll()
        .where('entity_id' as any, '=', rollbackRecordId)
        .execute()
      expect(rolledBackTokens).toHaveLength(0)
    } finally {
      await orm.close(true)
    }
  })
})
