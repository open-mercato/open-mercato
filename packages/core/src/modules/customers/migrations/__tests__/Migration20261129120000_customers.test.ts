import { describe, expect, it } from '@jest/globals'
import snapshot from '../.snapshot-open-mercato.json'
import { Migration20261129120000_customers } from '../Migration20261129120000_customers'

async function migrationSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(Migration20261129120000_customers.prototype) as Migration20261129120000_customers
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

describe('company hierarchy migration', () => {
  it('adds a nullable entity reference protected by a restrict FK and a scoped parent index', async () => {
    expect(await migrationSql('up')).toEqual([
      'alter table "customer_companies" add "parent_company_id" uuid null;',
      'alter table "customer_companies" add constraint "customer_companies_parent_company_id_foreign" foreign key ("parent_company_id") references "customer_entities" ("id") on update cascade on delete restrict;',
      'create index "customer_companies_parent_company_idx" on "customer_companies" ("parent_company_id", "tenant_id", "organization_id");',
    ])
  })

  it('removes exactly the foreign key, index and column', async () => {
    expect(await migrationSql('down')).toEqual([
      'alter table "customer_companies" drop constraint if exists "customer_companies_parent_company_id_foreign";',
      'drop index if exists "customer_companies_parent_company_idx";',
      'alter table "customer_companies" drop column "parent_company_id";',
    ])
  })

  it('records the same parent reference in the module snapshot', () => {
    const table = snapshot.tables.find(({ name }) => name === 'customer_companies')
    expect(table).toMatchObject({
      columns: { parent_company_id: { type: 'uuid', nullable: true } },
      indexes: expect.arrayContaining([
        expect.objectContaining({ keyName: 'customer_companies_parent_company_idx', columnNames: ['parent_company_id', 'tenant_id', 'organization_id'], composite: true }),
      ]),
      foreignKeys: {
        customer_companies_parent_company_id_foreign: {
          columnNames: ['parent_company_id'],
          referencedTableName: 'public.customer_entities',
          referencedColumnNames: ['id'],
          deleteRule: 'restrict',
          updateRule: 'cascade',
        },
      },
    })
  })
})
