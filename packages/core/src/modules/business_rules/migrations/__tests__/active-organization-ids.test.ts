import { Migration20261226160500_business_rules_active_organization_ids as ActiveIds } from '../Migration20261226160500_business_rules_active_organization_ids'

it.each([['business_rules', 'rule_id'], ['rule_sets', 'set_id']])('scopes live %s identifiers to the organization', (table, field) => {
  const migration = Object.create(ActiveIds.prototype) as ActiveIds
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  migration.up()
  const name = table + '_' + field + '_tenant_id_unique'
  expect(statements).toContain('alter table "' + table + '" drop constraint "' + name + '";')
  expect(statements).toContain('create unique index "' + name + '" on "' + table + '" ("tenant_id", "organization_id", "' + field + '") where "deleted_at" is null;')
  migration.down()
  expect(statements).toContain('alter table "' + table + '" add constraint "' + name + '" unique ("' + field + '", "tenant_id");')
})
