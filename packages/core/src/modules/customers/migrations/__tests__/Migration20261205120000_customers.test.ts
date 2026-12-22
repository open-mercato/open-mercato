import { describe, expect, it } from '@jest/globals'
import snapshot from '../.snapshot-open-mercato.json'
import { Migration20261205120000_customers } from '../Migration20261205120000_customers'

async function migrationSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(Migration20261205120000_customers.prototype) as Migration20261205120000_customers
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

describe('company relationship type migration', () => {
  it('creates only the scoped assignment table, the token filter index, unique token per company and cascading reference', async () => {
    expect(await migrationSql('up')).toEqual([
      'create table "customer_company_relationship_types" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "company_entity_id" uuid not null, "relationship_type" text not null, "created_at" timestamptz(6) not null default now(), constraint "customer_company_relationship_types_pkey" primary key ("id"));',
      'create index "customer_company_relationship_types_scope_value_idx" on "customer_company_relationship_types" ("tenant_id", "organization_id", "relationship_type");',
      'alter table "customer_company_relationship_types" add constraint "customer_company_relationship_types_company_value_uq" unique ("company_entity_id", "relationship_type");',
      'alter table "customer_company_relationship_types" add constraint "customer_company_relationship_types_company_entity_id_foreign" foreign key ("company_entity_id") references "customer_entities" ("id") on update cascade on delete cascade;',
    ])
    expect(await migrationSql('down')).toEqual(['drop table if exists "customer_company_relationship_types";'])
  })

  it('records the assignment columns and keys in the customers snapshot', () => {
    const table = snapshot.tables.find(({ name }) => name === 'customer_company_relationship_types')
    expect(table).toMatchObject({
      columns: {
        id: { type: 'uuid', primary: true, default: 'gen_random_uuid()' },
        organization_id: { type: 'uuid', nullable: false },
        tenant_id: { type: 'uuid', nullable: false },
        company_entity_id: { type: 'uuid', nullable: false },
        relationship_type: { type: 'text', nullable: false },
        created_at: { type: 'timestamptz(6)', default: 'now()', nullable: false },
      },
      indexes: [
        { keyName: 'customer_company_relationship_types_company_value_uq', columnNames: ['company_entity_id', 'relationship_type'], unique: true, constraint: true },
        { keyName: 'customer_company_relationship_types_pkey', columnNames: ['id'], primary: true },
        { keyName: 'customer_company_relationship_types_scope_value_idx', columnNames: ['tenant_id', 'organization_id', 'relationship_type'], unique: false, constraint: false },
      ],
      foreignKeys: {
        customer_company_relationship_types_company_entity_id_foreign: {
          columnNames: ['company_entity_id'], referencedTableName: 'public.customer_entities', referencedColumnNames: ['id'],
          deleteRule: 'cascade', updateRule: 'cascade',
        },
      },
      checks: [],
    })
  })
})
