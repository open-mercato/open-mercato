import fs from 'node:fs'
import path from 'node:path'
import { Migration20261230180000_agent_definition_attachments } from '../Migration20261230180000_agent_definition_attachments'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261230180000_agent_definition_attachments.prototype,
  ) as Migration20261230180000_agent_definition_attachments
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  return statements
}

describe('Migration20261230180000_agent_definition_attachments', () => {
  it('up() adds both nullable jsonb columns idempotently', () => {
    expect(collectSql('up')).toEqual([
      'alter table "agent_definitions" add column if not exists "accepted_media_types" jsonb null;',
      'alter table "agent_definitions" add column if not exists "attachment_limits" jsonb null;',
    ])
  })

  it('down() drops both columns idempotently in reverse order', () => {
    expect(collectSql('down')).toEqual([
      'alter table "agent_definitions" drop column if exists "attachment_limits";',
      'alter table "agent_definitions" drop column if exists "accepted_media_types";',
    ])
  })

  it('keeps .snapshot-open-mercato.json aligned with the other nullable jsonb columns', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ name: string; columns: Record<string, Record<string, unknown>> }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'agent_definitions')
    expect(table).toBeDefined()
    for (const name of ['accepted_media_types', 'attachment_limits']) {
      expect(table!.columns[name]).toEqual({ ...table!.columns.allowed_actions, name })
      expect(table!.columns[name]).toMatchObject({ type: 'jsonb', nullable: true })
    }
  })
})
