import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { deleteTranslationIfExists } from './helpers/translationFixtures'

type Translations = Record<string, Record<string, string | null>>

const ENTITY_TYPE = 'catalog:catalog_product'
const INDEXED_TITLE_KEY = 'l10n:en:title'
const INDEX_TIMEOUT_MS = 30_000
export const integrationMeta = { dependsOnModules: ['translations', 'catalog', 'audit_logs', 'query_index'] }

function translationPath(productId: string): string {
  return `/api/translations/${ENTITY_TYPE}/${productId}`
}

async function saveTranslations(
  request: APIRequestContext,
  token: string,
  productId: string,
  translations: Translations,
) {
  const response = await apiRequest(request, 'PUT', translationPath(productId), { token, data: translations })
  expect(response.status(), 'translation save should succeed').toBe(200)
  return expectOperation(response, `save translations for ${productId}`)
}

async function deleteTranslations(request: APIRequestContext, token: string, productId: string) {
  const response = await apiRequest(request, 'DELETE', translationPath(productId), { token })
  expect(response.status(), 'translation delete should succeed').toBe(204)
  return expectOperation(response, `delete translations for ${productId}`)
}

async function readIndexedTitle(token: string, productId: string): Promise<string | null | undefined> {
  const { tenantId, organizationId } = getTokenContext(token)
  return withClient(async (client) => {
    const result = await client.query<{ title: string | null }>(
      `select doc ->> $3 as title
         from entity_indexes
        where entity_type = $1 and entity_id = $2 and deleted_at is null
          and tenant_id = $4 and organization_id = $5`,
      [ENTITY_TYPE, productId, INDEXED_TITLE_KEY, tenantId, organizationId],
    )
    return result.rows[0]?.title
  })
}

async function expectIndexedTitle(token: string, productId: string, expected: string | null, context: string): Promise<void> {
  await expect
    .poll(() => readIndexedTitle(token, productId), { message: `query index ${INDEXED_TITLE_KEY} ${context}`, timeout: INDEX_TIMEOUT_MS })
    .toBe(expected)
}

async function expectOutboxDrained(token: string, productId: string, context: string): Promise<void> {
  const { tenantId, organizationId } = getTokenContext(token)
  await expect
    .poll(
      () => withClient(async (client) => {
        const result = await client.query<{ count: string }>(
          `select count(*)::text as count
             from entity_translation_reindex_outbox
            where entity_type = $1 and entity_id = $2
              and tenant_id = $3 and organization_id = $4`,
          [ENTITY_TYPE, productId, tenantId, organizationId],
        )
        return Number(result.rows[0]?.count ?? 0)
      }),
      { message: `translation reindex outbox drained ${context}`, timeout: INDEX_TIMEOUT_MS },
    )
    .toBe(0)
}

/**
 * TC-TRANS-026: undoing a translation save or delete reindexes the translated record (#9101).
 *
 * The forward commands emit `translations.translation.updated|deleted`, which the reindex
 * subscribers turn into a query index upsert that attaches `l10n:{locale}:{field}` keys. Each
 * undo must emit the same events, so the index never keeps the translations the undo reverted.
 */
test.describe('TC-TRANS-026: translation undo reindexes the record', () => {
  test.beforeEach(() => {
    skipIfUndoTestsDisabled()
  })

  test('removes indexed translations when undoing the save that created them', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    let productId: string | null = null
    try {
      productId = await createProductFixture(request, adminToken, { title: `QA TC-TRANS-026-1 ${stamp}`, sku: `QA-TRANS-023-1-${stamp}` })
      const created = `Created ${stamp}`

      const createOperation = await saveTranslations(request, adminToken, productId, { en: { title: created } })
      await expectIndexedTitle(adminToken, productId, created, 'after the create')
      await expectOutboxDrained(adminToken, productId, 'after the create')

      await undoOk(request, adminToken, createOperation.undoToken, 'translation create')
      await expectIndexedTitle(adminToken, productId, null, 'after undoing the create')
      await expectOutboxDrained(adminToken, productId, 'after undoing the create')
    } finally {
      await deleteTranslationIfExists(request, adminToken, ENTITY_TYPE, productId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  })

  test('restores the previous indexed translations when undoing an update', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    let productId: string | null = null
    try {
      productId = await createProductFixture(request, adminToken, { title: `QA TC-TRANS-026-2 ${stamp}`, sku: `QA-TRANS-023-2-${stamp}` })
      const original = `Original ${stamp}`
      const updated = `Updated ${stamp}`

      await saveTranslations(request, adminToken, productId, { en: { title: original } })
      const updateOperation = await saveTranslations(request, adminToken, productId, { en: { title: updated } })
      await expectIndexedTitle(adminToken, productId, updated, 'after the update')

      await undoOk(request, adminToken, updateOperation.undoToken, 'translation update')
      await expectIndexedTitle(adminToken, productId, original, 'after undoing the update')
      await expectOutboxDrained(adminToken, productId, 'after undoing the update')
    } finally {
      await deleteTranslationIfExists(request, adminToken, ENTITY_TYPE, productId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  })

  test('re-indexes restored translations when undoing a delete', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    let productId: string | null = null
    try {
      productId = await createProductFixture(request, adminToken, { title: `QA TC-TRANS-026-3 ${stamp}`, sku: `QA-TRANS-023-3-${stamp}` })
      const original = `Original ${stamp}`

      await saveTranslations(request, adminToken, productId, { en: { title: original } })
      await expectIndexedTitle(adminToken, productId, original, 'after the save')
      const deleteOperation = await deleteTranslations(request, adminToken, productId)
      await expectIndexedTitle(adminToken, productId, null, 'after the delete')

      await undoOk(request, adminToken, deleteOperation.undoToken, 'translation delete')
      await expectIndexedTitle(adminToken, productId, original, 'after undoing the delete')
      await expectOutboxDrained(adminToken, productId, 'after undoing the delete')
    } finally {
      await deleteTranslationIfExists(request, adminToken, ENTITY_TYPE, productId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  })

  test('retries the same translation undo when the projection write fails', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const fault = `translation_retry_${stamp.replaceAll('-', '')}`
    let productId: string | null = null
    try {
      productId = await createProductFixture(request, adminToken, { title: `QA TC-TRANS-026 retry ${stamp}`, sku: `QA-TRANS-026-retry-${stamp}` })
      const fixtureId = productId
      expect(fixtureId).toMatch(/^[a-f0-9-]{36}$/)
      const title = `Before retry ${stamp}`
      const operation = await saveTranslations(request, adminToken, fixtureId, { en: { title } })
      await expectIndexedTitle(adminToken, fixtureId, title, 'before the failed projection')

      await withClient(async (client) => {
        await client.query(`
          create sequence ${fault};
          create function ${fault}() returns trigger language plpgsql as $$
          begin
            if nextval('${fault}') = 1 then
              raise exception 'test projection write failure';
            end if;
            return new;
          end;
          $$;
          create trigger ${fault} before insert on entity_indexes for each row
            when (new.entity_id = '${fixtureId}')
            execute function ${fault}();
        `)
        try {
          await undoOk(request, adminToken, operation.undoToken, 'translation create with a transient projection failure')
          await expectIndexedTitle(adminToken, fixtureId, null, 'after the worker retries the failed projection')

          const attempts = await client.query<{ last_value: string }>(`select last_value from ${fault}`)
          expect(Number(attempts.rows[0].last_value)).toBeGreaterThanOrEqual(2)
          const errors = await client.query(
            `select 1 from indexer_error_logs
             where handler = 'event:query_index.upsert_one' and entity_type = $1 and record_id = $2
               and tenant_id = $3 and organization_id = $4`,
            [ENTITY_TYPE, fixtureId, tenantId, organizationId],
          )
          expect(errors.rows).toHaveLength(1)
        } finally {
          await client.query(`
            drop trigger ${fault} on entity_indexes;
            drop function ${fault}();
            drop sequence ${fault};
          `)
          await client.query(
            `delete from indexer_error_logs where entity_type = $1 and record_id = $2
               and tenant_id = $3 and organization_id = $4`,
            [ENTITY_TYPE, fixtureId, tenantId, organizationId],
          )
        }
      })
    } finally {
      await deleteTranslationIfExists(request, adminToken, ENTITY_TYPE, productId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  })
})
