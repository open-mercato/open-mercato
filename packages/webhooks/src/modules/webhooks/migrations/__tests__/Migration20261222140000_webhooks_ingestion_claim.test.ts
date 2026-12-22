import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { WebhookIngestionEntity } from '../../data/entities'
import { Migration20261222140000_webhooks_ingestion_claim } from '../Migration20261222140000_webhooks_ingestion_claim'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261222140000_webhooks_ingestion_claim.prototype,
  ) as Migration20261222140000_webhooks_ingestion_claim
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261222140000_webhooks_ingestion_claim', () => {
  it('adds nullable processing_claim_token and processing_claim_expires_at columns in up()', () => {
    const statements = collectSql('up')
    expect(statements).toEqual([
      'alter table "webhook_ingestions" add column if not exists "processing_claim_token" uuid null, add column if not exists "processing_claim_expires_at" timestamptz null;',
    ])
  })

  it('drops processing_claim_token and processing_claim_expires_at columns in down()', () => {
    const statements = collectSql('down')
    expect(statements).toEqual([
      'alter table "webhook_ingestions" drop column if exists "processing_claim_token", drop column if exists "processing_claim_expires_at";',
    ])
  })

  it('matches MikroORM entity metadata and the module snapshot columns for webhook_ingestions', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const ingestionMeta = metadataEntries.find((entry) => entry.className === WebhookIngestionEntity.name)
    expect(ingestionMeta).toBeDefined()
    expect(ingestionMeta?.properties.processingClaimToken).toMatchObject({
      fieldName: 'processing_claim_token',
      type: 'uuid',
      nullable: true,
    })
    expect(ingestionMeta?.properties.processingClaimExpiresAt).toMatchObject({
      fieldName: 'processing_claim_expires_at',
      nullable: true,
    })

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ name: string; columns: Record<string, { type: string; nullable: boolean; mappedType: string }> }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'webhook_ingestions')
    expect(table).toBeDefined()
    expect(table?.columns.processing_claim_token).toMatchObject({
      type: 'uuid',
      nullable: true,
      mappedType: 'uuid',
    })
    expect(table?.columns.processing_claim_expires_at).toMatchObject({
      type: 'timestamptz(6)',
      nullable: true,
      mappedType: 'datetime',
    })
  })
})
