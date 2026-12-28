import { describe, expect, jest, test } from '@jest/globals'
import { Migration20261129120000_communication_channels } from '../Migration20261129120000_communication_channels'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(Migration20261129120000_communication_channels.prototype) as Migration20261129120000_communication_channels
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: jest.fn((sql: string) => statements.push(sql)) })
  await migration[direction]()
  return statements
}

describe('Migration20261129120000_communication_channels', () => {
  test('up() adds both inbound-sources columns as nullable, without defaults or backfill', async () => {
    const statements = await collectSql('up')
    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain('alter table "communication_channels"')
    expect(statements[0]).toContain('add column "inbound_sources" jsonb null')
    expect(statements[0]).toContain('add column "inbound_sources_updated_at" timestamptz null')
    expect(statements[0]).not.toMatch(/default|not null|update /i)
  })

  test('down() refuses while any channel still has selected sources, then drops exactly those columns', async () => {
    const statements = await collectSql('down')
    expect(statements).toHaveLength(2)
    expect(statements[0]).toContain('raise exception')
    expect(statements[0]).toContain('"inbound_sources" is not null')
    expect(statements[1]).toBe(
      'alter table "communication_channels" drop column if exists "inbound_sources", drop column if exists "inbound_sources_updated_at";',
    )
  })
})
