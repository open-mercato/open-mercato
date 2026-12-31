/** @jest-environment node */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Migration20261231120000_customer_accounts_session_scope } from '../Migration20261231120000_customer_accounts_session_scope'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261231120000_customer_accounts_session_scope.prototype,
  ) as Migration20261231120000_customer_accounts_session_scope
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261231120000_customer_accounts_session_scope', () => {
  it('adds nullable tenant_id and organization_id, backfills from customer_users, adds composite index, and reverses cleanly', async () => {
    const up = await collectSql('up')
    expect(up).toHaveLength(3)
    expect(up[0]).toContain('alter table "customer_user_sessions" add column if not exists "tenant_id" uuid null, add column if not exists "organization_id" uuid null;')
    expect(up[1]).toContain('update "customer_user_sessions" as s')
    expect(up[1]).toContain('from "customer_users" as u')
    expect(up[1]).toContain('coalesce(s."tenant_id", u."tenant_id")')
    expect(up[1]).toContain('coalesce(s."organization_id", u."organization_id")')
    expect(up[2]).toContain('create index if not exists "customer_user_sessions_tenant_org_idx" on "customer_user_sessions" ("tenant_id", "organization_id");')

    const down = await collectSql('down')
    expect(down).toHaveLength(2)
    expect(down[0]).toContain('drop index if exists "customer_user_sessions_tenant_org_idx";')
    expect(down[1]).toContain('alter table "customer_user_sessions" drop column if exists "tenant_id", drop column if exists "organization_id";')
  })

  it('matches the module MikroORM snapshot columns and composite index entries', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        columns: Record<string, { type: string; nullable: boolean; mappedType: string }>
        indexes?: Array<{ keyName: string; columnNames: string[]; composite: boolean }>
      }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'customer_user_sessions')
    expect(table).toBeDefined()
    expect(table?.columns.tenant_id).toMatchObject({ type: 'uuid', nullable: true, mappedType: 'uuid' })
    expect(table?.columns.organization_id).toMatchObject({ type: 'uuid', nullable: true, mappedType: 'uuid' })
    expect(table?.indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        keyName: 'customer_user_sessions_tenant_org_idx',
        columnNames: ['tenant_id', 'organization_id'],
        composite: true,
      }),
    ]))
  })
})
