import { Migration20261224120000_sso_client_secret_encryption } from '../Migration20261224120000_sso_client_secret_encryption'

async function migrationSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261224120000_sso_client_secret_encryption.prototype,
  ) as Migration20261224120000_sso_client_secret_encryption
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

describe('SSO client secret encryption map migration', () => {
  it('backfills the sso:sso_config client_secret_enc map for existing tenants', async () => {
    const statements = await migrationSql('up')
    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain("'sso:sso_config'")
    expect(statements[0]).toContain('client_secret_enc')
    expect(statements[0]).toContain('encryption_maps')
  })

  it('leaves encryption maps in place on rollback', async () => {
    expect(await migrationSql('down')).toEqual([])
  })
})
