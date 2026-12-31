/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import type { Migration } from '@mikro-orm/migrations'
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
import { buildEncryptionAad, decryptWithAesGcm, generateDek, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import encryptLegacySecretsAndReindex from '../modules/entities/upgrades/0.12.0-encrypt-legacy-secrets-and-reindex'

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
type MigrationClass = { prototype: Migration }

describePostgres('rule identifiers and encryption map upgrades against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const database = 'module_migrations'
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: database, POSTGRES_USER: database, POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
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

    // Verify persisted legacy-secret upgrade action encrypts plaintext rows in PostgreSQL and decrypts cleanly.
    const prevEnc = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    try {
      await client.query(`
        create table if not exists inbox_settings (
          id uuid primary key,
          tenant_id uuid not null,
          organization_id uuid not null,
          webhook_secret text
        )
      `)
      await client.query(`
        create table if not exists entity_indexes (
          id uuid primary key default gen_random_uuid(),
          entity_type text not null,
          entity_id uuid not null,
          tenant_id uuid not null,
          organization_id uuid,
          doc jsonb not null,
          deleted_at timestamptz
        )
      `)
      await client.query(`
        create table if not exists search_tokens (
          id uuid primary key default gen_random_uuid(),
          entity_type text not null,
          entity_id uuid not null,
          tenant_id uuid not null,
          organization_id uuid,
          token text not null
        )
      `)
      const rowId = randomUUID()
      const plaintextSecret = 'whsec_legacy_pg_plaintext_secret_98765'
      await client.query(
        'insert into inbox_settings (id, tenant_id, organization_id, webhook_secret) values ($1, $2, $3, $4)',
        [rowId, tenant, org, plaintextSecret],
      )
      await client.query(
        `insert into entity_indexes (entity_type, entity_id, tenant_id, organization_id, doc) values ('webhooks:webhook_entity', $1, $2, $3, '{"secret":"leak"}'::jsonb)`,
        [rowId, tenant, org],
      )
      await client.query(
        `insert into search_tokens (entity_type, entity_id, tenant_id, organization_id, token) values ('webhooks:webhook_entity', $1, $2, $3, 'leak')`,
        [rowId, tenant, org],
      )

      const dekKey = generateDek()
      const pgEm = {
        getConnection: () => ({
          execute: async (sql: string, params: unknown[] = []) => {
            let idx = 0
            const pgSql = sql.replace(/\?/g, () => `$${++idx}`)
            const res = await client.query(pgSql, params)
            return res.rows
          },
        }),
      }
      const fakeEncryptionService = {
        isEnabled: () => true,
        encryptEntityPayload: async (entityId: string, payload: Record<string, unknown>, tenantId: string) => {
          const { encryptWithAesGcm } = await import('@open-mercato/shared/lib/encryption/aes')
          const out: Record<string, unknown> = { ...payload }
          for (const [k, v] of Object.entries(payload)) {
            if (typeof v === 'string' && v.length > 0 && !isEncryptedPayloadShape(v)) {
              const aad = buildEncryptionAad({ keyId: tenantId, entityId, field: k })
              out[k] = encryptWithAesGcm(v, dekKey, { aad }).value
            }
          }
          return out
        },
      }
      const fakeContainer = {
        hasRegistration: (key: string) => key === 'tenantEncryptionService',
        resolve: (key: string) => (key === 'tenantEncryptionService' ? fakeEncryptionService : undefined),
      }

      registerModules([])
      const result = await encryptLegacySecretsAndReindex.run({
        em: pgEm as never,
        container: fakeContainer as never,
        tenantId: tenant,
        organizationId: org,
        version: '0.12.0',
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      } as never)
      expect(result?.counts?.encryptedRows ?? 1).toBeGreaterThanOrEqual(1)

      const persisted = (await client.query<{ webhook_secret: string }>(
        'select webhook_secret from inbox_settings where id = $1',
        [rowId],
      )).rows[0].webhook_secret
      expect(persisted).not.toContain(plaintextSecret)
      expect(isEncryptedPayloadShape(persisted)).toBe(true)
      const aad = buildEncryptionAad({ keyId: tenant, entityId: 'inbox_ops:inbox_settings', field: 'webhook_secret' })
      expect(decryptWithAesGcm(persisted, dekKey, { aad })).toBe(plaintextSecret)

      const remainingIdx = (await client.query(
        `select count(*)::int as c from entity_indexes where entity_type = 'webhooks:webhook_entity' and tenant_id = $1`,
        [tenant],
      )).rows[0].c
      const remainingTokens = (await client.query(
        `select count(*)::int as c from search_tokens where entity_type = 'webhooks:webhook_entity' and tenant_id = $1`,
        [tenant],
      )).rows[0].c
      expect(remainingIdx).toBe(0)
      expect(remainingTokens).toBe(0)
    } finally {
      if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = prevEnc
    }
  })
})
