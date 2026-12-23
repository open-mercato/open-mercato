import { Migration20261222150136_checkout } from '../Migration20261222150136_checkout'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(Migration20261222150136_checkout.prototype) as Migration20261222150136_checkout
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql.replace(/\s+/g, ' ').trim()),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261222150136_checkout (checkout_sessions.invalidation_reason)', () => {
  it('adds only the nullable invalidation_reason column', async () => {
    await expect(collectSql('up')).resolves.toEqual([
      'alter table "checkout_sessions" add "invalidation_reason" text null;',
    ])
  })

  it('drops the column on down()', async () => {
    await expect(collectSql('down')).resolves.toEqual([
      'alter table "checkout_sessions" drop column "invalidation_reason";',
    ])
  })
})
