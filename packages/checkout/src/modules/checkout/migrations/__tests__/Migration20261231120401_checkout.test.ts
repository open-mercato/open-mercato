import { Migration20261231120401_checkout } from '../Migration20261231120401_checkout'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(Migration20261231120401_checkout.prototype) as Migration20261231120401_checkout
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql.replace(/\s+/g, ' ').trim()),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261231120401_checkout (checkout_session_attempts, §4.5)', () => {
  it('creates only the attempt table with its two unique keys', async () => {
    const statements = await collectSql('up')
    expect(statements).toHaveLength(3)
    expect(statements[0]).toMatch(/^create table "checkout_session_attempts"/)
    expect(statements[0]).toContain('"outcome" text not null default \'in_flight\'')
    expect(statements[0]).toContain('"terminal_result" jsonb null')
    expect(statements[1]).toContain('unique ("tenant_id", "session_id", "attempt")')
    expect(statements[2]).toContain('unique ("tenant_id", "organization_id", "session_id", "idempotency_key")')
  })

  it('drops the table on down()', async () => {
    await expect(collectSql('down')).resolves.toEqual(['drop table if exists "checkout_session_attempts" cascade;'])
  })
})
