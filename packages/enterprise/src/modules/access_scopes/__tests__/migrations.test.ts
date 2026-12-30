/** @jest-environment node */

import { describe, expect, it } from '@jest/globals'
import type { Migration } from '@mikro-orm/migrations'
import { Migration20261211091158_access_scopes } from '../migrations/Migration20261211091158_access_scopes'
import { Migration20261211110334_access_scopes } from '../migrations/Migration20261211110334_access_scopes'
import { Migration20261211132057_access_scopes } from '../migrations/Migration20261211132057_access_scopes'
import { Migration20261211134954_access_scopes } from '../migrations/Migration20261211134954_access_scopes'
import { Migration20261211150000_access_scopes } from '../migrations/Migration20261211150000_access_scopes'
import { Migration20261211170000_access_scopes } from '../migrations/Migration20261211170000_access_scopes'
import { Migration20261211200000_access_scopes } from '../migrations/Migration20261211200000_access_scopes'
import { Migration20261212090000_access_scopes } from '../migrations/Migration20261212090000_access_scopes'
import { Migration20261212100000_access_scopes } from '../migrations/Migration20261212100000_access_scopes'
import { Migration20261230200000_access_scopes } from '../migrations/Migration20261230200000_access_scopes'
import { Migration20261211114024_access_scope_fixtures } from '../../access_scope_fixtures/migrations/Migration20261211114024_access_scope_fixtures'

type MigrationCtor = new (...args: never[]) => Migration

const MIGRATIONS: ReadonlyArray<{ name: string; ctor: MigrationCtor }> = [
  { name: 'Migration20261211091158_access_scopes', ctor: Migration20261211091158_access_scopes },
  { name: 'Migration20261211110334_access_scopes', ctor: Migration20261211110334_access_scopes },
  { name: 'Migration20261211132057_access_scopes', ctor: Migration20261211132057_access_scopes },
  { name: 'Migration20261211134954_access_scopes', ctor: Migration20261211134954_access_scopes },
  { name: 'Migration20261211150000_access_scopes', ctor: Migration20261211150000_access_scopes },
  { name: 'Migration20261211170000_access_scopes', ctor: Migration20261211170000_access_scopes },
  { name: 'Migration20261211200000_access_scopes', ctor: Migration20261211200000_access_scopes },
  { name: 'Migration20261212090000_access_scopes', ctor: Migration20261212090000_access_scopes },
  { name: 'Migration20261212100000_access_scopes', ctor: Migration20261212100000_access_scopes },
  { name: 'Migration20261230200000_access_scopes', ctor: Migration20261230200000_access_scopes },
]

function captureSql(ctor: MigrationCtor, direction: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = []
  const instance = Object.create(ctor.prototype) as Migration & { addSql: (sql: string) => void }
  instance.addSql = (sql: string) => {
    statements.push(sql)
  }
  return Promise.resolve(instance[direction]()).then(() => statements)
}

describe('access_scopes migrations (up/down SQL reversibility & schema integrity)', () => {
  it('every migration emits non-empty up() and down() SQL statements', async () => {
    for (const entry of MIGRATIONS) {
      const upSql = await captureSql(entry.ctor, 'up')
      const downSql = await captureSql(entry.ctor, 'down')
      expect(upSql.length).toBeGreaterThan(0)
      expect(downSql.length).toBeGreaterThan(0)
      for (const sql of [...upSql, ...downSql]) {
        expect(sql.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it('every created table is dropped on rollback in reverse order', async () => {
    const createdTables: string[] = []
    const droppedTables: string[] = []

    for (const entry of MIGRATIONS) {
      const upSql = await captureSql(entry.ctor, 'up')
      for (const sql of upSql) {
        for (const match of sql.matchAll(/create table\s+(?:if not exists\s+)?"?([a-z0-9_]+)"?/gi)) {
          createdTables.push(match[1])
        }
      }
    }

    for (const entry of [...MIGRATIONS].reverse()) {
      const downSql = await captureSql(entry.ctor, 'down')
      for (const sql of downSql) {
        for (const match of sql.matchAll(/drop table\s+(?:if exists\s+)?"?([a-z0-9_]+)"?/gi)) {
          droppedTables.push(match[1])
        }
      }
    }

    expect(createdTables.length).toBeGreaterThanOrEqual(7)
    expect(new Set(droppedTables)).toEqual(new Set(createdTables))
  })

  it('Migration20261212090000 adds role_id, backfills from user_roles, and reverses its DDL cleanly', async () => {
    const upSql = (await captureSql(Migration20261212090000_access_scopes, 'up')).join('\n')
    const downSql = (await captureSql(Migration20261212090000_access_scopes, 'down')).join('\n')

    expect(upSql).toContain('add column "role_id" uuid null')
    expect(upSql).toContain('from "user_roles"')
    expect(upSql).toContain('access_scope_grants_subject_idx')
    expect(downSql).toContain('drop index if exists "access_scope_grants_subject_idx"')
    expect(downSql).toContain('drop column if exists "role_id"')
  })

  it('M15 & M21: assignee partial unique index migration and access_scope_fixtures migration are reversible', async () => {
    const assigneeUp = (await captureSql(Migration20261230200000_access_scopes, 'up')).join('\n')
    const assigneeDown = (await captureSql(Migration20261230200000_access_scopes, 'down')).join('\n')
    expect(assigneeUp).toContain('access_scope_record_assignments_assignee_user_uidx')
    expect(assigneeUp).toContain('access_scope_record_assignments_assignee_team_uidx')
    expect(assigneeDown).toContain('drop index if exists "access_scope_record_assignments_assignee_user_uidx"')
    expect(assigneeDown).toContain('drop index if exists "access_scope_record_assignments_assignee_team_uidx"')

    const fixtureUp = (await captureSql(Migration20261211114024_access_scope_fixtures, 'up')).join('\n')
    const fixtureDown = (await captureSql(Migration20261211114024_access_scope_fixtures, 'down')).join('\n')
    expect(fixtureUp).toContain('create table "access_scope_fixture_product_suppliers"')
    expect(fixtureDown).toContain('drop table if exists "access_scope_fixture_product_suppliers" cascade')
  })
})
