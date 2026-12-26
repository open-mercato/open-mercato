import { Migration20261226164500_business_rules_log_encryption as Backfill } from '../Migration20261226164500_business_rules_log_encryption'

it('adds the new field rules for existing encryption scopes and preserves them on rollback', () => {
  const migration = Object.create(Backfill.prototype) as Backfill
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  migration.up()
  expect(statements[0]).toContain('business_rules:rule_execution_log')
  expect(statements[0]).toContain('input_context')
  expect(statements[0]).toContain('output_context')
  expect(statements[0]).toContain('error_message')
  migration.down()
  expect(statements).toHaveLength(1)
})
