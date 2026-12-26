/** @jest-environment node */
import fs from 'node:fs'
import path from 'node:path'
import { Migration20261223163000_auth_role_seeded_key } from '../Migration20261223163000_auth_role_seeded_key'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261223163000_auth_role_seeded_key.prototype,
  ) as Migration20261223163000_auth_role_seeded_key
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => {
      statements.push(sql)
    },
  })
  migration[direction]()
  return statements
}

describe('Migration20261223163000_auth_role_seeded_key (#13885)', () => {
  it('adds roles.seeded_key, backfills only previously reserved superadmin/admin roles, and adds the partial unique index', () => {
    const up = collectSql('up')
    expect(up).toEqual([
      'alter table "roles" add column if not exists "seeded_key" text null;',
      `update "roles" set "seeded_key" = "name" where "name" in ('superadmin', 'admin') and "deleted_at" is null and "seeded_key" is null;`,
      'create unique index if not exists "roles_tenant_seeded_key_unique" on "roles" ("tenant_id", "seeded_key") where "seeded_key" is not null and "deleted_at" is null;',
    ])
    expect(up.join('\n')).not.toContain(`'employee'`)
    const down = collectSql('down')
    expect(down).toEqual([
      'drop index if exists "roles_tenant_seeded_key_unique";',
      'alter table "roles" drop column if exists "seeded_key";',
    ])
  })

  it('keeps Role entity metadata and .snapshot-open-mercato.json aligned on seeded_key', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        columns: Record<string, { name: string; type: string; nullable: boolean }>
        indexes: Array<{ keyName: string; expression?: string }>
      }>
    }
    const rolesTable = snapshot.tables.find((table) => table.name === 'roles')
    expect(rolesTable).toBeDefined()
    expect(rolesTable?.columns.seeded_key).toMatchObject({
      name: 'seeded_key',
      type: 'text',
      nullable: true,
    })
    expect(
      rolesTable?.indexes.find((idx) => idx.keyName === 'roles_tenant_seeded_key_unique')?.expression,
    ).toBe(
      'create unique index "roles_tenant_seeded_key_unique" on "roles" ("tenant_id", "seeded_key") where "seeded_key" is not null and "deleted_at" is null',
    )
  })
})
