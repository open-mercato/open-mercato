/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { EntitySchema } from '@mikro-orm/core'
import type { Migration } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20251102070555 as CreateRules } from '../modules/business_rules/migrations/Migration20251102070555'
import { Migration20251102200432 as CreateSets } from '../modules/business_rules/migrations/Migration20251102200432'
import { Migration20251209080326 as CreateMaps } from '../modules/entities/migrations/Migration20251209080326'
import { Migration20261004120000_encryption_map_scope_uniqueness as UniqueMaps } from '../modules/entities/migrations/Migration20261004120000_encryption_map_scope_uniqueness'
import { Migration20261226160500_business_rules_active_organization_ids as ActiveIds } from '../modules/business_rules/migrations/Migration20261226160500_business_rules_active_organization_ids'
import { Migration20261226164500_business_rules_log_encryption as LogMaps } from '../modules/business_rules/migrations/Migration20261226164500_business_rules_log_encryption'
import { Migration20261226050000_ai_assistant_execution_result_encryption as ActionMaps } from '@open-mercato/ai-assistant/modules/ai_assistant/migrations/Migration20261226050000_ai_assistant_execution_result_encryption'
import { Migration20261226164600_webhooks_delivery_encryption as WebhookMaps } from '@open-mercato/webhooks/modules/webhooks/migrations/Migration20261226164600_webhooks_delivery_encryption'
import { Migration20261231120000_backfill_declared_encryption_maps as DeclaredBackfillMaps } from '../modules/entities/migrations/Migration20261231120000_backfill_declared_encryption_maps'
import { Migration20251030150038 as CreateQueryIndex } from '../modules/query_index/migrations/Migration20251030150038'
import { Migration20261208000000_query_index_compact_search_tokens as CompactSearchTokens } from '../modules/query_index/migrations/Migration20261208000000_query_index_compact_search_tokens'
import { EncryptionMap } from '../modules/entities/data/entities'
import { buildEncryptionAad, decryptWithAesGcm, encryptWithAesGcm, generateDek, hashForLookup, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { invalidateSearchTokenStorageModeCache } from '@open-mercato/shared/lib/search/storageMode'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import encryptLegacySecretsAndReindex from '../modules/entities/upgrades/0.12.0-encrypt-legacy-secrets-and-reindex'

const hostedPostgresJob = process.env.GITHUB_ACTIONS === 'true'
  && process.env.GITHUB_WORKFLOW === 'CI for Main & Release Lines'
  && process.env.GITHUB_JOB === 'test'
const describePostgres = process.env.OM_PG_INTEGRATION === '1' || hostedPostgresJob ? describe : describe.skip
type MigrationClass = { prototype: Migration }

describePostgres('rule identifiers and encryption map upgrades against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client
  let connectionUrl = ''

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const database = 'module_migrations'
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: database, POSTGRES_USER: database, POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    connectionUrl = `postgresql://${database}:${password}@${postgres.getHost()}:${postgres.getMappedPort(5432)}/${database}`
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432), database, user: database, password,
    })
    await client.connect()
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  })

  beforeEach(async () => { await client.query('begin') })
  afterEach(async () => { await client.query('rollback') })

  async function migrate(ctor: MigrationClass, direction: 'up' | 'down' = 'up') {
    const migration = Object.create(ctor.prototype) as Migration
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    for (const sql of statements) await client.query(sql)
  }

  async function expectDuplicate(operation: () => Promise<unknown>) {
    await client.query('savepoint duplicate')
    await expect(operation()).rejects.toMatchObject({ code: '23505' })
    await client.query('rollback to savepoint duplicate')
    await client.query('release savepoint duplicate')
  }

  it.each([
    {
      table: 'business_rules',
      insert: "insert into business_rules (tenant_id, organization_id, rule_id, rule_name, rule_type, entity_type, condition_expression, created_at, updated_at) values ($1, $2, 'LIMIT', 'Limit', 'GUARD', 'order', '{}', now(), now()) returning id",
    },
    {
      table: 'rule_sets',
      insert: "insert into rule_sets (tenant_id, organization_id, set_id, set_name, created_at, updated_at) values ($1, $2, 'LIMIT', 'Limit', now(), now()) returning id",
    },
  ])('enforces live $table identifiers per organization and restores tenant uniqueness on downgrade', async ({ table, insert }) => {
    await migrate(CreateRules)
    await migrate(CreateSets)
    const tenant = randomUUID()
    const org = randomUUID()
    const sibling = randomUUID()
    const add = (tenantId: string, organizationId: string) => client.query<{ id: string }>(insert, [tenantId, organizationId])
    const original = (await add(tenant, org)).rows[0]
    await expectDuplicate(() => add(tenant, sibling))

    await migrate(ActiveIds)
    await expectDuplicate(() => add(tenant, org))
    await client.query('savepoint compatible')
    await add(tenant, sibling)
    await add(randomUUID(), org)
    await client.query('update ' + table + ' set deleted_at = now() where id = $1', [original.id])
    await add(tenant, org)
    await expectDuplicate(() => client.query('update ' + table + ' set deleted_at = null where id = $1', [original.id]))

    // A tenant-wide constraint cannot be restored until new duplicate keys are reconciled.
    await expectDuplicate(() => migrate(ActiveIds, 'down'))
    await expectDuplicate(() => add(tenant, org))
    await client.query('rollback to savepoint compatible')
    await migrate(ActiveIds, 'down')
    expect((await client.query('select id from ' + table)).rows).toEqual([original])
    await expectDuplicate(() => add(tenant, sibling))
    await client.query('update ' + table + ' set deleted_at = now()')
    await expectDuplicate(() => add(tenant, org))
    await add(randomUUID(), org)
  })

  it.each([
    {
      name: 'AI pending actions',
      migration: ActionMaps,
      maps: [
        { entity: 'ai_assistant:ai_pending_action', legacy: ['normalized_input', 'field_diff', 'records'], added: ['execution_result'] },
      ],
    },
    {
      name: 'business rule execution logs',
      migration: LogMaps,
      maps: [
        { entity: 'business_rules:rule_execution_log', legacy: [], added: ['input_context', 'output_context', 'error_message'] },
      ],
    },
    {
      name: 'webhooks and deliveries',
      migration: WebhookMaps,
      maps: [
        { entity: 'webhooks:webhook_entity', legacy: ['secret', 'previous_secret'], added: ['custom_headers'] },
        { entity: 'webhooks:webhook_delivery_entity', legacy: [], added: ['payload', 'response_body', 'response_headers'] },
      ],
    },
  ])('upgrades $name once and retains administrator rules and keys on rollback', async ({ migration, maps }) => {
    await migrate(CreateMaps)
    await migrate(UniqueMaps)
    const tenant = randomUUID()
    const org = randomUUID()
    const seed = async (entity: string, organization: string | null, fields: Array<{ field: string; hashField?: string }>) =>
      (await client.query<{ id: string }>(
        'insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, created_at, updated_at) values ($1, $2, $3, $4, now(), now()) returning id',
        [tenant, organization, entity, JSON.stringify(fields)],
      )).rows[0].id
    const rows = async () => (await client.query('select * from encryption_maps order by id')).rows
    const rules = (names: string[]) => names.map((field) => ({ field }))
    const custom = { field: 'custom_value', hashField: 'custom_hash' }
    const sentinel = await seed('other:existing', null, [custom])
    const expected = [expect.objectContaining({ id: sentinel, entity_id: 'other:existing', fields_json: [custom] })]

    for (const { entity, legacy, added } of maps) {
      // Only entities that shipped encryption before this upgrade have tenant-wide defaults.
      const id = legacy.length ? await seed(entity, null, rules(legacy)) : expect.any(String)
      expected.push(expect.objectContaining({
        id, tenant_id: tenant, organization_id: null, entity_id: entity, is_active: true,
        fields_json: rules([...legacy, ...added]),
      }))
      const existing = { field: added[0], hashField: 'custom_lookup' }
      const scopedId = await seed(entity, org, [custom, existing])
      expected.push(expect.objectContaining({
        id: scopedId, tenant_id: tenant, organization_id: org, entity_id: entity, is_active: true,
        fields_json: [custom, existing, ...rules(added.slice(1))],
      }))
    }

    await migrate(migration)
    const upgraded = await rows()
    expect(upgraded).toHaveLength(expected.length)
    expect(upgraded).toEqual(expect.arrayContaining(expected))
    await migrate(migration)
    expect(await rows()).toEqual(upgraded)

    await client.query('update encryption_maps set fields_json = fields_json || $1::jsonb where organization_id = $2', [
      JSON.stringify([{ field: 'admin_added_after_upgrade' }]), org,
    ])
    const edited = await rows()
    await migrate(migration, 'down')
    expect(await rows()).toEqual(edited)
  })

  it('backfills all declared encryption maps idempotently across tenant/org policies, preserves custom/disabled/deleted rows, stays safe on down(), and encrypts legacy plaintext secrets via upgrade action', async () => {
    await migrate(CreateMaps)
    await migrate(UniqueMaps)
    const tenant = randomUUID()
    const org = randomUUID()

    // Seed a mix of existing active tenant-wide & org-scoped maps, custom fields, disabled, and soft-deleted policies.
    const sentinelTenantId = (await client.query<{ id: string }>(
      `insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, is_active, created_at, updated_at)
       values ($1, null, 'other:existing', $2, true, now(), now()) returning id`,
      [tenant, JSON.stringify([{ field: 'custom_sentinel' }])],
    )).rows[0].id
    const activeOrgId = (await client.query<{ id: string }>(
      `insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, is_active, created_at, updated_at)
       values ($1, $2, 'webhooks:webhook_entity', $3, true, now(), now()) returning id`,
      [tenant, org, JSON.stringify([{ field: 'custom_field', hashField: 'custom_hash' }, { field: 'secret', hashField: 'secret_hash' }])],
    )).rows[0].id
    const disabledId = (await client.query<{ id: string }>(
      `insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, is_active, created_at, updated_at)
       values ($1, null, 'integrations:integration_log', $2, false, now(), now()) returning id`,
      [tenant, JSON.stringify([{ field: 'custom_disabled_field' }])],
    )).rows[0].id
    const deletedId = (await client.query<{ id: string }>(
      `insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, is_active, deleted_at, created_at, updated_at)
       values ($1, $2, 'sso:sso_config', $3, true, now(), now(), now()) returning id`,
      [tenant, org, JSON.stringify([{ field: 'deleted_custom_field' }])],
    )).rows[0].id

    // Apply migration twice to prove strict idempotency.
    await migrate(DeclaredBackfillMaps)
    const afterFirst = (await client.query('select * from encryption_maps order by id')).rows
    await migrate(DeclaredBackfillMaps)
    const afterSecond = (await client.query('select * from encryption_maps order by id')).rows
    expect(afterSecond).toEqual(afterFirst)

    // Verify sentinel row untouched and active org map kept custom fields & hashField while merging declared fields.
    const sentinelRow = afterFirst.find((row) => row.id === sentinelTenantId)
    expect(sentinelRow?.fields_json).toEqual([{ field: 'custom_sentinel' }])
    const activeOrgRow = afterFirst.find((row) => row.id === activeOrgId)
    expect(activeOrgRow?.fields_json).toEqual(expect.arrayContaining([
      { field: 'custom_field', hashField: 'custom_hash' },
      { field: 'secret', hashField: 'secret_hash' },
      { field: 'url' },
      { field: 'strategy_config' },
    ]))
    // Verify newly backfilled tenant maps exist for newly hardened entities.
    const backfilledEntityIds = new Set(
      afterFirst.filter((row) => row.tenant_id === tenant && row.organization_id === null && row.deleted_at === null).map((row) => row.entity_id),
    )
    expect(backfilledEntityIds.has('webhooks:webhook_ingestion_entity')).toBe(true)
    expect(backfilledEntityIds.has('workflows:workflow_instance')).toBe(true)
    expect(backfilledEntityIds.has('inbox_ops:inbox_proposal_action')).toBe(true)
    // Verify disabled row stayed disabled while preserving its custom field, and soft-deleted row was not resurrected.
    const disabledRow = afterFirst.find((row) => row.id === disabledId)
    expect(disabledRow?.is_active).toBe(false)
    expect(disabledRow?.fields_json).toEqual(expect.arrayContaining([{ field: 'custom_disabled_field' }]))
    const deletedRow = afterFirst.find((row) => row.id === deletedId)
    expect(deletedRow?.deleted_at).not.toBeNull()
    expect(deletedRow?.fields_json).toEqual([{ field: 'deleted_custom_field' }])

    // Verify down() is a non-destructive no-op retaining all rows.
    await migrate(DeclaredBackfillMaps, 'down')
    const afterDown = (await client.query('select * from encryption_maps order by id')).rows
    expect(afterDown).toEqual(afterFirst)
  })

  it('runs entities.encrypt-legacy-secrets-and-reindex in a real MikroORM transaction on compact search_tokens while preserving custom policies and repairing nested ciphertext', async () => {
    // End the outer client transaction so the real MikroORM EntityManager sees committed DDL/rows.
    await client.query('rollback')
    const prevEnc = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    invalidateSearchTokenStorageModeCache()
    clearSearchTokenDictionaryCache()

    const testSchema = `om_enc_upgrade_${randomUUID().replace(/-/g, '')}`
    await client.query(`create schema "${testSchema}"`)
    await client.query(`alter database module_migrations set search_path to "${testSchema}", public`)
    await client.query(`set search_path to "${testSchema}", public`)

    const customerSchema = new EntitySchema<{
      id: string
      tenantId: string
      organizationId: string
      displayName: string
      primaryEmail: string | null
      primaryEmailHash: string | null
      updatedAt: Date
    }>({
      name: 'CustomerEntity',
      tableName: 'customer_entities',
      properties: {
        id: { type: 'uuid', primary: true },
        tenantId: { type: 'uuid', fieldName: 'tenant_id' },
        organizationId: { type: 'uuid', fieldName: 'organization_id' },
        displayName: { type: 'text', fieldName: 'display_name' },
        primaryEmail: { type: 'text', fieldName: 'primary_email', nullable: true },
        primaryEmailHash: { type: 'text', fieldName: 'primary_email_hash', nullable: true },
        updatedAt: { type: Date, fieldName: 'updated_at' },
      },
    })

    const orm = await MikroORM.init({
      clientUrl: connectionUrl,
      schema: testSchema,
      entities: [EncryptionMap, customerSchema],
      driverOptions: { options: '-c lock_timeout=2000 -c statement_timeout=5000' },
    })
    const tenant = randomUUID()
    const org = randomUUID()
    try {
      await migrate(CreateMaps)
      await migrate(UniqueMaps)
      await migrate(CreateQueryIndex)
      await migrate(CompactSearchTokens)
      await client.query(`
        create table if not exists inbox_settings (
          id uuid primary key,
          tenant_id uuid not null,
          organization_id uuid not null,
          webhook_secret text,
          updated_at timestamptz default now()
        )
      `)

      // Seed an existing custom org map + tenant map to prove non-destructive merge preserves custom rules.
      await client.query(
        `insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, is_active, created_at, updated_at)
         values ($1, null, 'inbox_ops:inbox_settings', $2::jsonb, true, now(), now())`,
        [tenant, JSON.stringify([{ field: 'custom_tenant_field', hashField: 'custom_tenant_hash' }])],
      )
      await client.query(
        `insert into encryption_maps (tenant_id, organization_id, entity_id, fields_json, is_active, created_at, updated_at)
         values ($1, $2, 'inbox_ops:inbox_settings', $3::jsonb, true, now(), now())`,
        [tenant, org, JSON.stringify([{ field: 'custom_org_field' }])],
      )

      const dekKey = generateDek()
      const plainRowId = randomUUID()
      const nestedRowId = randomUUID()
      const plaintextSecret = 'whsec_legacy_pg_plaintext_secret_98765'
      const nestedPlaintext = 'whsec_nested_double_encrypted_secret_42'
      const innerCipher = encryptWithAesGcm(nestedPlaintext, dekKey).raw
      const doubleCipher = encryptWithAesGcm(innerCipher, dekKey).raw

      await client.query(
        'insert into inbox_settings (id, tenant_id, organization_id, webhook_secret) values ($1, $2, $3, $4), ($5, $2, $3, $6)',
        [plainRowId, tenant, org, plaintextSecret, nestedRowId, doubleCipher],
      )

      await client.query(`
        create table customer_entities (
          id uuid primary key,
          tenant_id uuid not null,
          organization_id uuid not null,
          display_name text not null,
          primary_email text,
          primary_email_hash text,
          updated_at timestamptz not null default now()
        );
        create table custom_field_defs (
          id uuid primary key default gen_random_uuid(),
          tenant_id uuid,
          organization_id uuid,
          entity_id text not null,
          key text not null,
          config_json jsonb,
          is_active boolean not null default true,
          deleted_at timestamptz
        );
        create table custom_field_values (
          id uuid primary key,
          tenant_id uuid,
          organization_id uuid,
          entity_id text not null,
          field_key text not null,
          value_text text,
          value_multiline text
        );
        create table custom_entities_storage (
          id uuid primary key,
          tenant_id uuid,
          organization_id uuid,
          entity_type text not null,
          entity_id text not null,
          doc jsonb not null,
          updated_at timestamptz not null default now()
        )
      `)
      const customerId = randomUUID()
      const otherTenant = randomUUID()
      const otherCustomerId = randomUUID()
      const customerName = 'Legacy nested customer'
      const customerEmail = 'legacy-nested@example.test'
      const nested = (value: string) => encryptWithAesGcm(encryptWithAesGcm(value, dekKey).raw, dekKey).raw
      const otherCiphertext = nested('Untouched foreign customer')
      await client.query(
        'insert into customer_entities (id, tenant_id, organization_id, display_name, primary_email, primary_email_hash) values ($1,$2,$3,$4,$5,$6),($7,$8,$3,$9,null,null)',
        [customerId, tenant, org, nested(customerName), nested(customerEmail), 'legacy-invalid-hash', otherCustomerId, otherTenant, otherCiphertext],
      )
      const customType = 'example:repair_fixture'
      const customDocumentId = randomUUID()
      const customValueId = randomUUID()
      await client.query(
        `insert into custom_field_defs (tenant_id, organization_id, entity_id, key, config_json) values ($1,$2,$3,'nickname','{"encrypted":true}'::jsonb),($1,$2,$4,'name','{"encrypted":true}'::jsonb),($1,$2,$4,'tags','{"encrypted":true}'::jsonb)`,
        [tenant, org, 'customers:customer_entity', customType],
      )
      await client.query(
        `insert into custom_field_values (id, tenant_id, organization_id, entity_id, field_key, value_text) values ($1,$2,$3,'customers:customer_entity','nickname',$4)`,
        [customValueId, tenant, org, nested('Legacy nickname')],
      )
      await client.query(
        'insert into custom_entities_storage (id, tenant_id, organization_id, entity_type, entity_id, doc) values ($1,$2,$3,$4,$5,$6::jsonb)',
        [customDocumentId, tenant, org, customType, customDocumentId, JSON.stringify({ name: nested('Custom document'), 'cf:tags': [nested('First tag'), 'plaintext tag'] })],
      )
      await client.query(
        `insert into entity_indexes (id, entity_type, entity_id, tenant_id, organization_id, doc, created_at, updated_at) values (gen_random_uuid(),'customers:customer_entity',$1,$2,$3,$4::jsonb,now(),now())`,
        [customerId, tenant, org, JSON.stringify({ display_name: nested(customerName), 'cf:nickname': nested('Indexed nickname') })],
      )
      registerEntityIds({ customers: { customer_entity: 'customers:customer_entity' }, entities: { encryption_map: 'entities:encryption_map' } })

      // Seed excluded entity in entity_indexes + compact smallint search_tokens.
      await client.query(
        `insert into entity_indexes (id, entity_type, entity_id, tenant_id, organization_id, doc, created_at, updated_at) values (gen_random_uuid(), 'webhooks:webhook_entity', $1, $2, $3, '{"secret":"leak"}'::jsonb, now(), now())`,
        [plainRowId, tenant, org],
      )
      const entityTypeRow = (await client.query<{ id: number }>(
        `insert into search_token_entity_types (name) values ('webhooks:webhook_entity') on conflict (name) do update set name = excluded.name returning id`,
      )).rows[0]
      const fieldRow = (await client.query<{ id: number }>(
        `insert into search_token_fields (name) values ('secret') on conflict (name) do update set name = excluded.name returning id`,
      )).rows[0]
      await client.query(
        `insert into search_tokens (entity_type, entity_id, field, token_hash, tenant_id, organization_id) values ($1, $2, $3, 12345, $4, $5)`,
        [entityTypeRow.id, plainRowId, fieldRow.id, tenant, org],
      )

      // Seed a non-excluded entity_indexes row containing a nested secretKey to verify scrub + token rebuild.
      const scrubbedRecordId = randomUUID()
      await client.query(
        `insert into entity_indexes (id, entity_type, entity_id, tenant_id, organization_id, doc, created_at, updated_at)
         values (gen_random_uuid(), 'sales:payment_method', $1, $2, $3, '{"name":"Stripe Checkout","providerSettings":{"secretKey":"sk_live_must_strip","publicMode":"live"}}'::jsonb, now(), now())`,
        [scrubbedRecordId, tenant, org],
      )

      const prevEnvelope = process.env.OM_ENCRYPTION_ENVELOPE_VERSION
      process.env.OM_ENCRYPTION_ENVELOPE_VERSION = 'v2'
      const em = orm.em.fork()
      const realEncryptionService = new TenantDataEncryptionService(em as never, {
        isolatedKeyCache: true,
        kms: {
          isHealthy: () => true,
          getTenantDek: async (tid: string) => ({ tenantId: tid, key: dekKey, fetchedAt: Date.now() }),
          createTenantDek: async (tid: string) => ({ tenantId: tid, key: dekKey, fetchedAt: Date.now() }),
        } as never,
      })
      const realContainer = {
        hasRegistration: (key: string) => key === 'tenantEncryptionService',
        resolve: (key: string) => (key === 'tenantEncryptionService' ? realEncryptionService : undefined),
      }

      registerModules([
        {
          id: 'inbox_ops',
          defaultEncryptionMaps: [{ entityId: 'inbox_ops:inbox_settings', fields: [{ field: 'webhook_secret' }] }],
        } as never,
        {
          id: 'customers',
          defaultEncryptionMaps: [{ entityId: 'customers:customer_entity', fields: [{ field: 'display_name' }, { field: 'primary_email', hashField: 'primary_email_hash' }] }],
        } as never,
      ])

      try {
        await em.transactional(async (transactionEm) => {
          await encryptLegacySecretsAndReindex.run({
            em: transactionEm,
            container: realContainer as never,
            tenantId: tenant,
            organizationId: null,
            version: '0.12.0',
            logger: { info: () => {}, warn: () => {}, error: () => {} },
          } as never)
        })
      } finally {
        if (prevEnvelope === undefined) delete process.env.OM_ENCRYPTION_ENVELOPE_VERSION
        else process.env.OM_ENCRYPTION_ENVELOPE_VERSION = prevEnvelope
      }

      // 1. Custom fields on both tenant and org encryption maps survived non-destructive merge.
      const mergedMaps = (await client.query<{ organization_id: string | null; fields_json: Array<{ field: string; hashField?: string | null }> }>(
        `select organization_id, fields_json from encryption_maps where tenant_id = $1 and entity_id = 'inbox_ops:inbox_settings'`,
        [tenant],
      )).rows
      const tenantMap = mergedMaps.find((row) => row.organization_id === null)
      const orgMap = mergedMaps.find((row) => row.organization_id === org)
      expect(tenantMap?.fields_json).toEqual(expect.arrayContaining([
        { field: 'custom_tenant_field', hashField: 'custom_tenant_hash' },
        { field: 'webhook_secret' },
      ]))
      expect(orgMap?.fields_json).toEqual(expect.arrayContaining([
        { field: 'custom_org_field' },
        { field: 'webhook_secret' },
      ]))

      // 2. Legacy plaintext row encrypted with v2 AAD and decrypts cleanly.
      const aad = buildEncryptionAad({ keyId: tenant, entityId: 'inbox_ops:inbox_settings', field: 'webhook_secret' })
      const persistedPlain = (await client.query<{ webhook_secret: string }>(
        'select webhook_secret from inbox_settings where id = $1',
        [plainRowId],
      )).rows[0].webhook_secret
      expect(persistedPlain).not.toContain(plaintextSecret)
      expect(isEncryptedPayloadShape(persistedPlain)).toBe(true)
      expect(decryptWithAesGcm(persistedPlain, dekKey, { aad })).toBe(plaintextSecret)

      // 3. Double-encrypted row unwrapped and re-sealed once.
      const persistedNested = (await client.query<{ webhook_secret: string }>(
        'select webhook_secret from inbox_settings where id = $1',
        [nestedRowId],
      )).rows[0].webhook_secret
      expect(isEncryptedPayloadShape(persistedNested)).toBe(true)
      expect(decryptWithAesGcm(persistedNested, dekKey, { aad })).toBe(nestedPlaintext)

      const customerAad = buildEncryptionAad({ keyId: tenant, entityId: 'customers:customer_entity', field: 'display_name' })
      const emailAad = buildEncryptionAad({ keyId: tenant, entityId: 'customers:customer_entity', field: 'primary_email' })
      const repairedCustomer = (await client.query<{ display_name: string; primary_email: string; primary_email_hash: string }>(
        'select display_name, primary_email, primary_email_hash from customer_entities where id = $1 and tenant_id = $2',
        [customerId, tenant],
      )).rows[0]
      expect(decryptWithAesGcm(repairedCustomer.display_name, dekKey, { aad: customerAad })).toBe(customerName)
      expect(decryptWithAesGcm(repairedCustomer.primary_email, dekKey, { aad: emailAad })).toBe(customerEmail)
      expect(repairedCustomer.primary_email_hash).toBe(hashForLookup(customerEmail))
      expect((await client.query<{ display_name: string }>('select display_name from customer_entities where id = $1', [otherCustomerId])).rows[0].display_name).toBe(otherCiphertext)
      const repairedValue = (await client.query<{ value_text: string }>(
        'select value_text from custom_field_values where id = $1 and tenant_id = $2', [customValueId, tenant],
      )).rows[0].value_text
      expect(decryptWithAesGcm(repairedValue, dekKey)).toBe('Legacy nickname')
      const repairedCustomDoc = (await client.query<{ doc: { name: string; 'cf:tags': string[] } }>(
        'select doc from custom_entities_storage where id = $1 and tenant_id = $2', [customDocumentId, tenant],
      )).rows[0].doc
      expect(decryptWithAesGcm(repairedCustomDoc.name, dekKey)).toBe('Custom document')
      expect(decryptWithAesGcm(repairedCustomDoc['cf:tags'][0], dekKey)).toBe('First tag')
      expect(repairedCustomDoc['cf:tags'][1]).toBe('plaintext tag')
      const repairedIndexDoc = (await client.query<{ doc: { display_name: string; 'cf:nickname': string } }>(
        `select doc from entity_indexes where entity_type = 'customers:customer_entity' and entity_id = $1 and tenant_id = $2`,
        [customerId, tenant],
      )).rows[0].doc
      expect(decryptWithAesGcm(repairedIndexDoc.display_name, dekKey, { aad: customerAad })).toBe(customerName)
      expect(decryptWithAesGcm(repairedIndexDoc['cf:nickname'], dekKey)).toBe('Indexed nickname')
      await encryptLegacySecretsAndReindex.run({
        em,
        container: realContainer as never,
        tenantId: tenant,
        organizationId: null,
        version: '0.12.0',
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      } as never)
      expect((await client.query<{ display_name: string; primary_email: string; primary_email_hash: string }>(
        'select display_name, primary_email, primary_email_hash from customer_entities where id = $1 and tenant_id = $2',
        [customerId, tenant],
      )).rows[0]).toEqual(repairedCustomer)
      expect((await client.query<{ doc: unknown }>('select doc from custom_entities_storage where id = $1', [customDocumentId])).rows[0].doc).toEqual(repairedCustomDoc)
      expect((await client.query<{ value_text: string }>('select value_text from custom_field_values where id = $1', [customValueId])).rows[0].value_text).toBe(repairedValue)

      // 4. Excluded entity rows purged from BOTH entity_indexes AND compact smallint search_tokens.
      const remainingIdx = (await client.query(
        `select count(*)::int as c from entity_indexes where entity_type = 'webhooks:webhook_entity' and tenant_id = $1`,
        [tenant],
      )).rows[0].c
      const remainingTokens = (await client.query(
        `select count(*)::int as c from search_tokens where entity_type = $1 and tenant_id = $2`,
        [entityTypeRow.id, tenant],
      )).rows[0].c
      expect(remainingIdx).toBe(0)
      expect(remainingTokens).toBe(0)

      // 5. Scrubbed non-excluded document stripped secretKey and rebuilt search tokens.
      const scrubbedDoc = (await client.query<{ doc: Record<string, unknown> }>(
        `select doc from entity_indexes where entity_type = 'sales:payment_method' and entity_id = $1`,
        [scrubbedRecordId],
      )).rows[0].doc
      expect(JSON.stringify(scrubbedDoc)).not.toContain('sk_live_must_strip')
      expect(JSON.stringify(scrubbedDoc)).toContain('Stripe Checkout')
      const rebuiltTokens = (await client.query(
        `select count(*)::int as c from search_tokens where entity_id = $1 and tenant_id = $2`,
        [scrubbedRecordId, tenant],
      )).rows[0].c
      expect(rebuiltTokens).toBeGreaterThan(0)
    } finally {
      await orm.close(true)
      await client.query('alter database module_migrations reset search_path')
      await client.query('set search_path to public')
      await client.query(`drop schema if exists "${testSchema}" cascade`)
      await client.query('begin')
      if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = prevEnc
      invalidateSearchTokenStorageModeCache()
      clearSearchTokenDictionaryCache()
    }
  })
})
