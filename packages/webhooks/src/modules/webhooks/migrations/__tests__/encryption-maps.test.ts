import { Migration20261226164600_webhooks_delivery_encryption as Backfill } from '../Migration20261226164600_webhooks_delivery_encryption'

it('adds the new field rules for existing encryption scopes and preserves them on rollback', () => {
  const migration = Object.create(Backfill.prototype) as Backfill
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  migration.up()
  expect(statements[0]).toContain('webhooks:webhook_entity')
  expect(statements[0]).toContain('custom_headers')
  expect(statements[1]).toContain('webhooks:webhook_delivery_entity')
  expect(statements[1]).toContain('payload')
  expect(statements[1]).toContain('response_body')
  expect(statements[1]).toContain('response_headers')
  migration.down()
  expect(statements).toHaveLength(2)
})
