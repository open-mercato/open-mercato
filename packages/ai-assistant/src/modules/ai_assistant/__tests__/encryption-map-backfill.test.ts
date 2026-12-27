import { Migration20261226050000_ai_assistant_execution_result_encryption } from '../migrations/Migration20261226050000_ai_assistant_execution_result_encryption'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { Client } from 'pg'
import { defaultEncryptionMaps } from '../encryption'
import { Migration20261108000000_ai_assistant_encryption_backfill } from '../migrations/Migration20261108000000_ai_assistant_encryption_backfill'

const BACKFILLED_ENTITY_IDS = new Set([
  'ai_assistant:ai_chat_message',
  'ai_assistant:ai_chat_conversation',
  'ai_assistant:ai_pending_action',
])

const backfilledMaps = defaultEncryptionMaps.filter((map) => BACKFILLED_ENTITY_IDS.has(map.entityId))

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261108000000_ai_assistant_encryption_backfill.prototype,
  ) as Migration20261108000000_ai_assistant_encryption_backfill
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  const resultMigration = Object.create(Migration20261226050000_ai_assistant_execution_result_encryption.prototype) as Migration20261226050000_ai_assistant_execution_result_encryption
  Object.defineProperty(resultMigration, 'addSql', { value: (sql: string) => statements.push(sql) })
  resultMigration[direction]()
  return statements
}

describe('AI assistant encryption upgrade', () => {
  it('backfills every shipped legacy map for pre-existing encryption scopes', () => {
    const legacy = backfilledMaps.map(map => ({
      ...map, fields: map.fields.filter(rule => rule.field !== 'execution_result'),
    }))
    expect(collectSql('up')).toEqual([
      ...legacy.map(buildEncryptionMapBackfillSql),
      buildEncryptionMapBackfillSql({ entityId: 'ai_assistant:ai_pending_action', fields: [{ field: 'execution_result' }] }),
    ])
    expect(backfilledMaps.find(map => map.entityId === 'ai_assistant:ai_pending_action')?.fields)
      .toContainEqual({ field: 'execution_result' })
    expect(collectSql('up')).toHaveLength(4)
  })

  it('uses guarded SQL that preserves scoped custom rules and supports repeated upgrades', () => {
    for (const sql of collectSql('up')) {
      expect(sql).toContain("to_regclass('encryption_maps') is null")
      expect(sql).toContain('where "is_active" = true and "deleted_at" is null')
      expect(sql).toContain('src."tenant_id", src."organization_id"')
      expect(sql).toContain('not exists')
      expect(sql).toContain('coalesce(nullif("fields_json", \'null\'::jsonb), \'[]\'::jsonb) ||')
      expect(sql).not.toMatch(/delete from|drop table/i)
    }
  })

  it('never removes encryption maps on downgrade', () => {
    expect(collectSql('down')).toEqual([])
  })
})

const postgresTest = process.env.OM_ENCRYPTION_BACKFILL_TEST_URL ? it : it.skip

postgresTest('upgrades existing PostgreSQL scopes idempotently without removing custom rules', async () => {
  const client = new Client({ connectionString: process.env.OM_ENCRYPTION_BACKFILL_TEST_URL })
  await client.connect()
  try {
    await client.query('begin')
    await client.query('set local search_path to pg_temp')
    await client.query(`create temporary table encryption_maps (
      id uuid primary key default gen_random_uuid(), entity_id text not null,
      tenant_id uuid, organization_id uuid, fields_json jsonb, is_active boolean not null,
      created_at timestamptz default now(), updated_at timestamptz default now(), deleted_at timestamptz
    )`)
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const disabledTenantId = '33333333-3333-4333-8333-333333333333'
    const scopedTenantId = '44444444-4444-4444-8444-444444444444'
    const scopedOrganizationId = '55555555-5555-4555-8555-555555555555'
    await client.query(`insert into encryption_maps (entity_id, tenant_id, organization_id, fields_json, is_active)
      values ('existing:entity', $1, $2, '[]', true),
        ('existing:entity', $1, null, '[]', true),
        ('existing:entity', $3, null, '[]', false),
        ('existing:entity', $4, $5, '[]', true),
        ('ai_assistant:ai_chat_message', $1, $2, '[{"field":"content","hashField":"custom_hash"},{"field":"custom"}]', true)`,
    [tenantId, organizationId, disabledTenantId, scopedTenantId, scopedOrganizationId])

    for (const sql of collectSql('up')) await client.query(sql)
    const first = await client.query<{ tenant_id: string; organization_id: string | null; entity_id: string; fields_json: Array<{ field: string; hashField?: string }> }>(
      "select tenant_id, organization_id, entity_id, fields_json from encryption_maps where entity_id like 'ai_assistant:%' order by tenant_id, entity_id, organization_id nulls first",
    )
    // Each tenant-wide map covers the first organization, except for its existing
    // message override. A tenant with only organization maps needs explicit rows.
    expect(first.rows.some(row => row.tenant_id === disabledTenantId)).toBe(false)
    expect(first.rows).toHaveLength(backfilledMaps.length * 2 + 1)
    for (const map of backfilledMaps) {
      const rows = first.rows.filter((row) => row.entity_id === map.entityId)
      const scopes = [[tenantId, null]]
      if (map.entityId === 'ai_assistant:ai_chat_message') scopes.push([tenantId, organizationId])
      scopes.push([scopedTenantId, scopedOrganizationId])
      expect(rows.map(row => [row.tenant_id, row.organization_id])).toEqual(scopes)
      for (const row of rows) expect(row.fields_json).toEqual(expect.arrayContaining(map.fields.map((rule) => expect.objectContaining(rule))))
    }
    const customized = first.rows.find((row) => row.entity_id === 'ai_assistant:ai_chat_message' && row.organization_id === organizationId)
    expect(customized?.fields_json).toContainEqual({ field: 'content', hashField: 'custom_hash' })
    expect(customized?.fields_json).toContainEqual({ field: 'custom' })
    for (const sql of collectSql('up')) await client.query(sql)
    const repeated = await client.query("select tenant_id, organization_id, entity_id, fields_json from encryption_maps where entity_id like 'ai_assistant:%' order by tenant_id, entity_id, organization_id nulls first")
    expect(repeated.rows).toEqual(first.rows)
  } finally {
    await client.query('rollback')
    await client.end()
  }
})
