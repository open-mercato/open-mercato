import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { Migration20261224120000_drop_agent_run_sessions } from '../Migration20261224120000_drop_agent_run_sessions'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261224120000_drop_agent_run_sessions.prototype,
  ) as Migration20261224120000_drop_agent_run_sessions
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  return statements
}

describe('Migration20261224120000_drop_agent_run_sessions', () => {
  it('up() drops agent_run_sessions idempotently and soft-deletes live encryption_maps rows when the table exists', () => {
    const statements = collectSql('up')

    expect(statements).toHaveLength(2)
    expect(statements[0]).toBe('drop table if exists "agent_run_sessions";')
    expect(statements[1]).toContain(`to_regclass('encryption_maps') is not null`)
    expect(statements[1]).toContain('update "encryption_maps"')
    expect(statements[1]).toContain(`set "deleted_at" = now(), "is_active" = false, "updated_at" = now()`)
    expect(statements[1]).toContain(`where "entity_id" = 'agent_orchestrator:agent_run_session'`)
    expect(statements[1]).toContain('and "deleted_at" is null;')
  })

  it('down() recreates agent_run_sessions, its indexes, and re-seeds the outcome encryption map', () => {
    const statements = collectSql('down')

    expect(statements).toHaveLength(4)
    expect(statements[0]).toContain('create table if not exists "agent_run_sessions"')
    expect(statements[0]).toContain('constraint "agent_run_sessions_session_token_unique" unique ("session_token")')
    expect(statements[1]).toBe(
      'create index if not exists "agent_run_sessions_tenant_org_idx" on "agent_run_sessions" ("tenant_id", "organization_id");',
    )
    expect(statements[2]).toBe(
      'create index if not exists "agent_run_sessions_expires_at_idx" on "agent_run_sessions" ("expires_at") where "expires_at" is not null;',
    )
    expect(statements[3]).toBe(
      buildEncryptionMapBackfillSql({
        entityId: 'agent_orchestrator:agent_run_session',
        fields: [{ field: 'outcome' }],
      }),
    )
  })
})
