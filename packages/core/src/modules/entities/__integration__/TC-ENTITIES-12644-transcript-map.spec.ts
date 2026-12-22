import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { Migration20261215090000_phone_call_transcript_encryption_map as TranscriptMapMigration } from '../migrations/Migration20261215090000_phone_call_transcript_encryption_map'

test('TC-ENTITIES-12644: upgrading and rolling back preserves custom and backfilled transcript maps', async () => {
  await withClient(async (client) => {
    const run = async (direction: 'up' | 'down') => {
      const statements: string[] = []
      const migration: TranscriptMapMigration = Object.create(TranscriptMapMigration.prototype)
      Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
      await migration[direction]()
      for (const statement of statements) await client.query(statement)
    }
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const customId = randomUUID()
    const entityId = 'phone_calls:phone_call_transcript_version'
    await client.query('begin')
    try {
      await client.query('create temporary table encryption_maps (like public.encryption_maps including defaults) on commit drop')
      await client.query(
        `insert into encryption_maps (id, tenant_id, organization_id, entity_id, fields_json, is_active, created_at, updated_at)
         values ($1, $2, null, $3, '[{"field":"custom"}]', true, now(), now()),
                (gen_random_uuid(), $2, $4, 'test:record', '[]', true, now(), now())`,
        [customId, tenantId, entityId, organizationId],
      )
      const readMaps = async () => (await client.query(
        'select id, organization_id, fields_json, is_active from encryption_maps where tenant_id = $1 and entity_id = $2 order by organization_id nulls first',
        [tenantId, entityId],
      )).rows
      await run('up')
      const upgraded = await readMaps()
      expect(upgraded).toEqual([
        { id: customId, organization_id: null, fields_json: [{ field: 'custom' }], is_active: true },
        { id: expect.any(String), organization_id: organizationId, fields_json: [{ field: 'segments' }, { field: 'text' }, { field: 'metadata' }], is_active: true },
      ])
      await run('down')
      expect(await readMaps()).toEqual(upgraded)
      await run('up')
      expect(await readMaps()).toEqual(upgraded)
    } finally {
      await client.query('rollback')
    }
  })
})
