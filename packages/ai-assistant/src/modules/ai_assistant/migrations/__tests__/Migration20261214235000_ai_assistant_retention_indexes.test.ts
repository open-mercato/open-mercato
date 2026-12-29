import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import {
  AiChatConversation,
  AiChatMessage,
  AiModerationFlag,
  AiPendingAction,
} from '../../data/entities'
import {
  AI_ASSISTANT_RETENTION_INDEXES,
  Migration20261214235000_ai_assistant_retention_indexes,
} from '../Migration20261214235000_ai_assistant_retention_indexes'

function collectMigrationSql(direction: 'up' | 'down'): string[] {
  const instance = Object.create(
    Migration20261214235000_ai_assistant_retention_indexes.prototype,
  ) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

describe('Migration20261214235000_ai_assistant_retention_indexes', () => {
  it('runs non-transactionally and drops invalid stubs before CREATE INDEX CONCURRENTLY', () => {
    const instance = Object.create(
      Migration20261214235000_ai_assistant_retention_indexes.prototype,
    ) as Migration20261214235000_ai_assistant_retention_indexes

    expect(instance.isTransactional()).toBe(false)

    const upSql = collectMigrationSql('up')
    expect(upSql).toHaveLength(AI_ASSISTANT_RETENTION_INDEXES.length * 2)

    AI_ASSISTANT_RETENTION_INDEXES.forEach((index, idx) => {
      expect(upSql[idx * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(upSql[idx * 2 + 1]).toBe(index.createSql)
      expect(index.createSql.toLowerCase()).toContain('create index concurrently')
    })

    const downSql = collectMigrationSql('down')
    expect(downSql).toEqual(
      [...AI_ASSISTANT_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('keeps entity @Index declarations and .snapshot-open-mercato.json aligned', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        indexes?: Array<{ keyName: string; columnNames: string[]; expression?: string }>
      }>
    }

    const tableByName = new Map(snapshot.tables.map((t) => [t.name, t] as const))
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const entityClassByTable: Array<[string, string]> = [
      ['ai_chat_conversations', AiChatConversation.name],
      ['ai_chat_messages', AiChatMessage.name],
      ['ai_pending_actions', AiPendingAction.name],
      ['ai_moderation_flags', AiModerationFlag.name],
    ]
    const metadataByTable = new Map<string, Set<string>>()

    for (const [tableName, className] of entityClassByTable) {
      const meta = metadataEntries.find((entry) => entry.className === className)
      expect(meta).toBeDefined()
      metadataByTable.set(
        tableName,
        new Set((meta?.indexes ?? []).map((idx) => idx.name).filter(Boolean) as string[]),
      )
    }

    for (const index of AI_ASSISTANT_RETENTION_INDEXES) {
      const entityIndexes = metadataByTable.get(index.table)
      expect(entityIndexes?.has(index.name)).toBe(true)

      const snapshotTable = tableByName.get(index.table)
      expect(snapshotTable).toBeDefined()
      const snapshotIndex = (snapshotTable?.indexes ?? []).find(
        (entry) => entry.keyName === index.name,
      )
      expect(snapshotIndex).toBeDefined()
      if (index.name === 'ai_moderation_flags_created_at_idx') {
        expect(snapshotIndex?.columnNames).toEqual(['created_at'])
      } else {
        expect(snapshotIndex?.expression).toBe(
          index.createSql.replace('create index concurrently ', 'create index ').replace(/;$/, ''),
        )
      }
    }
  })
})
