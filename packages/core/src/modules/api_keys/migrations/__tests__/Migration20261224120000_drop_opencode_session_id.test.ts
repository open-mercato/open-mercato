import { Migration20261224120000_drop_opencode_session_id } from '../Migration20261224120000_drop_opencode_session_id'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261224120000_drop_opencode_session_id.prototype,
  ) as Migration20261224120000_drop_opencode_session_id
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261224120000_drop_opencode_session_id', () => {
  it('up() drops the partial unique index before dropping the column, both idempotently', async () => {
    const statements = await collectSql('up')

    expect(statements).toEqual([
      'drop index if exists "api_keys_opencode_session_id_uq";',
      'alter table "api_keys" drop column if exists "opencode_session_id";',
    ])
  })

  it('down() restores the nullable column before recreating the partial unique index, both idempotently', async () => {
    const statements = await collectSql('down')

    expect(statements).toEqual([
      'alter table "api_keys" add column if not exists "opencode_session_id" text null;',
      'create unique index if not exists "api_keys_opencode_session_id_uq" on "api_keys" ("opencode_session_id") where "opencode_session_id" is not null and "deleted_at" is null;',
    ])
  })
})
