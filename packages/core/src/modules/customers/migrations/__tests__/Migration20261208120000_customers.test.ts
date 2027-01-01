import { describe, expect, it, jest } from '@jest/globals'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import snapshot from '../.snapshot-open-mercato.json'
import { Migration20261208120000_customers } from '../Migration20261208120000_customers'

const tableLookup = "select to_regclass('public.customer_contact_points')"
const lockTable = 'lock table "customer_contact_points" in access exclusive mode'
const countRows = 'select count(*)::int as count from "customer_contact_points"'
const indexes = {
  customer_contact_points_entity_all_idx: 'create index "customer_contact_points_entity_all_idx" on "customer_contact_points" ("entity_id", "kind", "deleted_at")',
  customer_contact_points_entity_idx: 'create index "customer_contact_points_entity_idx" on "customer_contact_points" ("tenant_id", "organization_id", "entity_id", "kind") where "deleted_at" is null',
  customer_contact_points_primary_uniq: 'create unique index "customer_contact_points_primary_uniq" on "customer_contact_points" ("tenant_id", "organization_id", "entity_id", "kind") where "deleted_at" is null and "is_primary"',
}

function migrationHarness() {
  const migration = Object.create(Migration20261208120000_customers.prototype) as Migration20261208120000_customers
  const statements: string[] = []
  const execute = jest.fn<(sql: string) => Promise<Record<string, unknown>[]>>()
  Object.defineProperties(migration, {
    addSql: { value: (sql: string) => statements.push(sql) },
    execute: { value: execute },
  })
  return { migration, statements, execute }
}

describe('contact points migration', () => {
  it('creates the table, three indexes and restrictive parent FK, then backfills only the PII fields', () => {
    const { migration, statements } = migrationHarness()
    migration.up()

    expect(statements[0]).toMatch(/^create table "customer_contact_points" .*primary key \("id"\)\);$/)
    expect(statements.filter((sql) => /^create (unique )?index/.test(sql)).sort())
      .toEqual(Object.values(indexes).map((expression) => expression + ';').sort())
    expect(statements).toContain('alter table "customer_contact_points" add constraint "customer_contact_points_entity_id_foreign" foreign key ("entity_id") references "customer_entities" ("id") on update cascade on delete restrict;')
    expect(statements.at(-1)).toBe(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_contact_point',
      fields: [{ field: 'value' }, { field: 'normalized_value' }, { field: 'delivery_source' }],
    }))
    expect(statements.join('\n')).not.toMatch(/\bdrop\b/i)
  })

  it('does nothing when the table does not exist', async () => {
    const { migration, execute, statements } = migrationHarness()
    execute.mockResolvedValueOnce([{ to_regclass: null }])
    await migration.down()
    expect(execute.mock.calls).toEqual([[tableLookup]])
    expect(statements).toEqual([])
  })

  it.each([0, 3])('locks before counting and preserves populated tables (%i rows)', async (count) => {
    const { migration, execute, statements } = migrationHarness()
    execute.mockResolvedValueOnce([{ to_regclass: 'customer_contact_points' }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([{ count }])

    if (count === 0) {
      await migration.down()
      expect(statements).toEqual(['drop table if exists "customer_contact_points" restrict;'])
    } else {
      await expect(migration.down()).rejects.toThrow(/^\[internal\].*3 rows/)
      expect(statements).toEqual([])
    }
    expect(execute.mock.calls).toEqual([[tableLookup], [lockTable], [countRows]])
  })

  it('records the columns, defaults, expression indexes and restrictive FK in the snapshot', () => {
    const table = snapshot.tables.find(({ name }) => name === 'customer_contact_points')
    expect(Object.keys(table?.columns ?? {}).sort()).toEqual([
      'created_at', 'deleted_at', 'delivery_source', 'delivery_status', 'delivery_status_at', 'entity_id',
      'id', 'is_primary', 'kind', 'normalization_state', 'normalized_value', 'organization_id', 'tenant_id',
      'type', 'updated_at', 'value',
    ])
    expect(table).toMatchObject({
      columns: {
        id: { type: 'uuid', primary: true, default: 'gen_random_uuid()' },
        normalization_state: { default: "'valid'" },
        is_primary: { default: 'false' },
        delivery_status: { default: "'unknown'" },
        normalized_value: { nullable: true },
        updated_at: { type: 'timestamptz(6)', nullable: false },
      },
      foreignKeys: {
        customer_contact_points_entity_id_foreign: {
          columnNames: ['entity_id'],
          referencedTableName: 'public.customer_entities',
          referencedColumnNames: ['id'],
          deleteRule: 'restrict',
          updateRule: 'cascade',
        },
      },
    })
    expect(table?.indexes.filter((index) => !index.primary)).toEqual(
      Object.entries(indexes).map(([keyName, expression]) => expect.objectContaining({ keyName, expression })),
    )
  })
})
