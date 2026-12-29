import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { Migration20261228205050_agent_orchestrator } from '../Migration20261228205050_agent_orchestrator'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261228205050_agent_orchestrator.prototype,
  ) as Migration20261228205050_agent_orchestrator
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  return statements
}

describe('Migration20261228205050_agent_orchestrator', () => {
  it('up() creates agent_definitions with all four indexes/constraints and seeds encryption_maps', () => {
    const statements = collectSql('up')

    expect(statements).toHaveLength(6)
    expect(statements[0]).toContain('create table "agent_definitions"')
    expect(statements[0]).toContain('"outcome_schema" jsonb not null')
    expect(statements[0]).toContain('"allowed_actions" jsonb null')
    expect(statements[0]).toContain('"instructions" text not null')
    expect(statements[0]).toContain('"sample_input" jsonb null')
    expect(statements[1]).toContain('create index "agent_definitions_org_lifecycle_idx"')
    expect(statements[2]).toContain('create unique index "agent_definitions_one_draft_uq"')
    expect(statements[3]).toContain('create unique index "agent_definitions_one_published_uq"')
    expect(statements[4]).toContain('add constraint "agent_definitions_scope_agent_version_uq" unique')
    expect(statements[5]).toBe(
      buildEncryptionMapBackfillSql({
        entityId: 'agent_orchestrator:agent_definition',
        fields: [{ field: 'instructions' }, { field: 'sample_input' }],
      }),
    )
  })

  it('down() drops agent_definitions idempotently and soft-deletes live encryption_maps rows', () => {
    const statements = collectSql('down')

    expect(statements).toHaveLength(2)
    expect(statements[0]).toBe('drop table if exists "agent_definitions" cascade;')
    expect(statements[1]).toContain(`to_regclass('encryption_maps') is not null`)
    expect(statements[1]).toContain('update "encryption_maps"')
    expect(statements[1]).toContain(`where "entity_id" = 'agent_orchestrator:agent_definition'`)
    expect(statements[1]).toContain('and "deleted_at" is null;')
  })
})
