import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { hashSearchToken, resolveSearchTokenWriteKey } from '@open-mercato/shared/lib/search/tokenKey'
import {
  createCustomEntity,
  createRecord,
  deleteCustomEntityIfExists,
  deleteRecordIfExists,
  expectUuid,
  listRecords,
  saveFieldDefinitions,
  uniqueEntityId,
} from '../../entities/__integration__/helpers/entitiesApi'

export const integrationMeta = { dependsOnModules: ['entities'] }

/**
 * Search token availability routing (.ai/specs/2026-07-31-search-token-probe-index.md).
 *
 * The records list API's server-side search builds an $or of $ilike clauses that route
 * through the query engine's token-availability decision. This exercises both routings:
 *  1. while the first record has indexed tokens, search finds it through
 *     the token-backed route, and
 *  2. after the second scope's tokens are removed (what a purge does), search still
 *     finds that record via the plain-column fallback — the observable difference
 *     between the availability answers `true` and `false`.
 *
 * The two independent entity scopes avoid coupling this routing test to the process-wide
 * availability cache. Tokens are seeded explicitly because custom-entity record writes
 * use document storage directly and do not own the query-index token pipeline.
 */
test.describe('TC-QIDX-4731: token presence routing', () => {
  test('search uses tokens when present and plain columns after a scope purge', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const tokenEntityId = uniqueEntityId('token_presence_item')
    const fallbackEntityId = uniqueEntityId('fallback_presence_item')
    const tokenMarker = `tokenpresence${Date.now().toString(36)}`
    const fallbackMarker = `fallbackpresence${Date.now().toString(36)}`
    let tokenRecordId: string | null = null
    let fallbackRecordId: string | null = null

    try {
      for (const entity of [
        { id: tokenEntityId, label: 'Token presence probe item' },
        { id: fallbackEntityId, label: 'Fallback presence probe item' },
      ]) {
        const created = await createCustomEntity(request, token, {
          entityId: entity.id,
          label: entity.label,
        })
        expect(created.ok(), `entity create failed: ${created.status()}`).toBeTruthy()

        const fields = await saveFieldDefinitions(request, token, entity.id, [
          { key: 'title', kind: 'text' },
        ])
        expect(fields.ok(), `field definitions failed: ${fields.status()}`).toBeTruthy()
      }

      const tokenRecord = await createRecord(request, token, tokenEntityId, {
        title: 'The token-routed record',
      })
      expect(tokenRecord.ok(), `token record create failed: ${tokenRecord.status()}`).toBeTruthy()
      const tokenRecordBody = await readJsonSafe<{ item?: { recordId?: string } }>(tokenRecord)
      tokenRecordId = expectUuid(tokenRecordBody?.item?.recordId, 'token record id')

      const fallbackRecord = await createRecord(request, token, fallbackEntityId, {
        title: `The ${fallbackMarker} record`,
      })
      expect(fallbackRecord.ok(), `fallback record create failed: ${fallbackRecord.status()}`).toBeTruthy()
      const fallbackRecordBody = await readJsonSafe<{ item?: { recordId?: string } }>(fallbackRecord)
      fallbackRecordId = expectUuid(fallbackRecordBody?.item?.recordId, 'fallback record id')

      const seedTokens = async (entityId: string, recordId: string, marker: string): Promise<void> => {
        const tokens = tokenizeText(marker).tokens
        expect(tokens.length, 'marker should produce search tokens').toBeGreaterThan(0)
        await withClient(async (client) => {
          const storageRow = (
            await client.query<{ organization_id: string | null; tenant_id: string | null }>(
              `select organization_id, tenant_id from custom_entities_storage where entity_type = $1 and entity_id = $2`,
              [entityId, recordId],
            )
          ).rows[0]
          expect(storageRow, 'custom entity storage row should exist').toBeDefined()
          const writeKey = await resolveSearchTokenWriteKey({ tenantId: storageRow.tenant_id })
          const keyedHashes = tokens.map((tok) => hashSearchToken(tok, writeKey))
          await client.query(
            `insert into search_token_entity_types (name) values ($1) on conflict (name) do nothing`,
            [entityId],
          )
          await client.query(
            `insert into search_token_fields (name) values ('title') on conflict (name) do nothing`,
          )
          const entityTypeId = (
            await client.query<{ id: number }>(
              `select id from search_token_entity_types where name = $1`,
              [entityId],
            )
          ).rows[0].id
          const fieldId = (
            await client.query<{ id: number }>(
              `select id from search_token_fields where name = 'title'`,
            )
          ).rows[0].id
          let insertedCount = 0
          for (const { hash, keyVersion } of keyedHashes) {
            const inserted = await client.query(
              `insert into search_tokens
                 (token_hash, created_at, tenant_id, organization_id, entity_id, entity_type, field, key_version)
               values ($1::bigint, now(), $2::uuid, $3::uuid, $4::uuid, $5::smallint, $6::smallint, $7::smallint)`,
              [hash, storageRow.tenant_id, storageRow.organization_id, recordId, entityTypeId, fieldId, keyVersion],
            )
            insertedCount += inserted.rowCount ?? 0
          }
          expect(insertedCount, 'fixture should seed every marker hash').toBe(tokens.length)
        })
      }

      await seedTokens(tokenEntityId, tokenRecordId, tokenMarker)
      await seedTokens(fallbackEntityId, fallbackRecordId, fallbackMarker)

      const findRecord = async (entityId: string, marker: string, recordId: string): Promise<boolean> => {
        const searchQuery = `&search=${encodeURIComponent(marker)}&searchFields=title`
        const response = await listRecords(request, token, entityId, searchQuery)
        if (!response.ok()) return false
        const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
        return (body?.items ?? []).some((item) => item.id === recordId)
      }

      expect(
        await findRecord(tokenEntityId, tokenMarker, tokenRecordId),
        'record should be found through its seeded search tokens',
      ).toBe(true)

      await withClient(async (client) => {
        await client.query(
          `delete from search_tokens st
             using search_token_entity_types et
            where st.entity_type = et.id and et.name = $1`,
          [fallbackEntityId],
        )
      })

      expect(
        await findRecord(fallbackEntityId, fallbackMarker, fallbackRecordId),
        'record should remain findable via the plain-column fallback after purge',
      ).toBe(true)
    } finally {
      await withClient(async (client) => {
        await client.query(
          `delete from search_tokens st
             using search_token_entity_types et
            where st.entity_type = et.id and et.name = any($1::text[])`,
          [[tokenEntityId, fallbackEntityId]],
        )
      }).catch(() => undefined)
      await deleteRecordIfExists(request, token, tokenEntityId, tokenRecordId)
      await deleteRecordIfExists(request, token, fallbackEntityId, fallbackRecordId)
      await deleteCustomEntityIfExists(request, token, tokenEntityId)
      await deleteCustomEntityIfExists(request, token, fallbackEntityId)
    }
  })
})
