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
})
