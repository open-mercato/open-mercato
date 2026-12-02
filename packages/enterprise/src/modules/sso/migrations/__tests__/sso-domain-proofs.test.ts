import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Migration20261202170000_sso_domain_proofs } from '../Migration20261202170000_sso_domain_proofs'

async function migrationSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261202170000_sso_domain_proofs.prototype,
  ) as Migration20261202170000_sso_domain_proofs
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

describe('SSO domain proofs migration', () => {
  it('creates sso_domain_proofs with config+domain uniqueness and verified partial unique index', async () => {
    const statements = await migrationSql('up')
    expect(statements.some((sql) => sql.includes('create table "sso_domain_proofs"'))).toBe(true)
    expect(
      statements.some((sql) =>
        sql.includes('unique ("sso_config_id", "normalized_domain")'),
      ),
    ).toBe(true)
    expect(
      statements.some((sql) =>
        sql.includes(
          'create unique index "sso_domain_proofs_verified_domain_unique" on "sso_domain_proofs" ("normalized_domain") where "verified_at" is not null and "released_at" is null;',
        ),
      ),
    ).toBe(true)
  })

  it('drops the partial unique index and table on rollback without touching sso_configs', async () => {
    const statements = await migrationSql('down')
    expect(statements).toEqual([
      'drop index if exists "sso_domain_proofs_verified_domain_unique";',
      'drop table if exists "sso_domain_proofs" cascade;',
    ])
  })

  it('records sso_domain_proofs columns and unique constraint in the MikroORM snapshot', () => {
    const snapshot = JSON.parse(
      readFileSync(join(__dirname, '../.snapshot-open-mercato.json'), 'utf8'),
    ) as {
      tables: Array<{
        name: string
        columns: Record<string, { name: string; type: string; nullable: boolean }>
        indexes: Array<{ keyName: string; columnNames: string[]; unique: boolean }>
      }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'sso_domain_proofs')
    expect(table).toBeDefined()
    expect(table?.columns.sso_config_id).toMatchObject({ type: 'uuid', nullable: false })
    expect(table?.columns.tenant_id).toMatchObject({ type: 'uuid', nullable: false })
    expect(table?.columns.organization_id).toMatchObject({ type: 'uuid', nullable: false })
    expect(table?.columns.normalized_domain).toMatchObject({ type: 'text', nullable: false })
    expect(table?.columns.challenge_digest).toMatchObject({ type: 'text', nullable: true })
    expect(table?.columns.verified_at).toMatchObject({ type: 'timestamptz', nullable: true })
    expect(table?.columns.released_at).toMatchObject({ type: 'timestamptz', nullable: true })
    expect(table?.columns.updated_at).toMatchObject({ type: 'timestamptz', nullable: false })
    expect(
      table?.indexes.some(
        (idx) =>
          idx.keyName === 'sso_domain_proofs_config_domain_unique' &&
          idx.unique === true &&
          idx.columnNames.join(',') === 'sso_config_id,normalized_domain',
      ),
    ).toBe(true)
  })
})
