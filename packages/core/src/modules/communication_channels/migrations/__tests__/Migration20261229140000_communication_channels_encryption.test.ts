import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { findEncryptionBackfillGaps, readDeclaredEncryptionMaps } from '@open-mercato/cli/lib/db/encryption-backfill-check'
import * as channelsEncryptionModule from '../../encryption'
import { ExternalMessage } from '../../data/entities'
import { Migration20261229140000_communication_channels_encryption } from '../Migration20261229140000_communication_channels_encryption'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261229140000_communication_channels_encryption.prototype,
  ) as Migration20261229140000_communication_channels_encryption
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261229140000_communication_channels_encryption', () => {
  it('adds nullable sender_identifier_hash, creates tenant-scoped partial index, backfills all 3 encryption maps, and purges derived indexes', () => {
    const statements = collectSql('up')
    expect(statements).toHaveLength(6)

    expect(statements[0]).toBe(
      'alter table "external_messages" add column if not exists "sender_identifier_hash" text null;',
    )
    expect(statements[1]).toBe(
      'create index if not exists "external_messages_tenant_sender_identifier_hash_idx" on "external_messages" ("tenant_id", "sender_identifier_hash") where "sender_identifier_hash" is not null;',
    )

    expect(statements[2]).toContain('communication_channels:message_channel_link')
    expect(statements[2]).toContain('channel_payload')
    expect(statements[3]).toContain('communication_channels:external_conversation')
    expect(statements[3]).toContain('subject')
    expect(statements[4]).toContain('communication_channels:external_message')
    expect(statements[4]).toContain('sender_display_name')
    expect(statements[4]).toContain('sender_identifier')
    expect(statements[4]).toContain('sender_identifier_hash')

    const purgeSql = statements[5]
    expect(purgeSql).toContain('entity_indexes')
    expect(purgeSql).toContain('entity_index_coverage')
    expect(purgeSql).toContain('search_tokens')
    expect(purgeSql).toContain('search_tokens_v2')
    expect(purgeSql).toContain('search_tokens_legacy')
    expect(purgeSql).toContain('search_token_entity_types')
    expect(purgeSql).toContain('communication_channels:message_channel_link')
    expect(purgeSql).toContain('communication_channels:external_conversation')
    expect(purgeSql).toContain('communication_channels:external_message')
  })

  it('is forward-only (down emits no SQL)', () => {
    expect(collectSql('down')).toEqual([])
  })

  it('matches ExternalMessage entity metadata and module migration snapshot', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const extMsgMeta = metadataEntries.find((meta) => meta.className === ExternalMessage.name)
    expect(extMsgMeta?.properties?.senderIdentifierHash).toMatchObject({
      fieldName: 'sender_identifier_hash',
      nullable: true,
    })
    expect(extMsgMeta?.indexes?.some((idx) => idx.name === 'external_messages_tenant_sender_identifier_hash_idx')).toBe(
      true,
    )

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        columns: Record<string, { type: string; nullable: boolean }>
        indexes?: Array<{ keyName: string; expression?: string }>
      }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'external_messages')
    expect(table?.columns.sender_identifier_hash).toMatchObject({
      type: 'text',
      nullable: true,
    })
    const idx = table?.indexes?.find((index) => index.keyName === 'external_messages_tenant_sender_identifier_hash_idx')
    expect(idx?.expression).toBe(
      'create index "external_messages_tenant_sender_identifier_hash_idx" on "external_messages" ("tenant_id", "sender_identifier_hash") where "sender_identifier_hash" is not null',
    )
  })

  it('satisfies checkEncryptionMapBackfills with zero gaps for the 3 newly encrypted entities', () => {
    const migrationPath = path.resolve(
      __dirname,
      '..',
      'Migration20261229140000_communication_channels_encryption.ts',
    )
    const migrationSource = readFileSync(migrationPath, 'utf8')
    const declared = readDeclaredEncryptionMaps('communication_channels', channelsEncryptionModule).filter((entry) =>
      [
        'communication_channels:message_channel_link',
        'communication_channels:external_conversation',
        'communication_channels:external_message',
      ].includes(entry.entityId),
    )
    expect(declared).toHaveLength(3)

    const gaps = findEncryptionBackfillGaps({
      declared,
      rows: [
        {
          tenantId: '11111111-1111-4111-8111-111111111111',
          organizationId: '22222222-2222-4222-8222-222222222222',
          entityId: 'customers:customer_entity',
          fieldsJson: [{ field: 'display_name' }],
          isActive: true,
        },
      ],
      migrationSources: [migrationSource],
    })
    expect(gaps).toEqual([])
  })
})
