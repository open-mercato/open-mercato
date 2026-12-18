import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { deleteTranslationIfExists } from './helpers/translationFixtures'

const entityType = 'catalog:catalog_product'
const indexedTitleKey = 'l10n:en:title'

type ProductFixture = {
  id: string
  token: string
  tenantId: string
  organizationId: string
}

const test = base.extend<{ product: ProductFixture }>({
  product: async ({ request }, provideProduct) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(token)
    expect(tenantId, 'the fixture has a tenant').toBeTruthy()
    expect(organizationId, 'the fixture has an organization').toBeTruthy()
    const stamp = randomUUID()
    const id = await createProductFixture(request, token, { title: `Undo reindex ${stamp}`, sku: `QA-UNDO-${stamp}` })
    try {
      await provideProduct({ id, token, tenantId, organizationId })
    } finally {
      await deleteTranslationIfExists(request, token, entityType, id)
      await deleteCatalogProductIfExists(request, token, id)
    }
  },
})

function translationPath(product: ProductFixture): string {
  return `/api/translations/${entityType}/${product.id}`
}

async function saveTitle(request: APIRequestContext, product: ProductFixture, title: string) {
  const response = await apiRequest(request, 'PUT', translationPath(product), {
    token: product.token,
    data: { en: { title } },
  })
  expect(response.status(), 'translation save should succeed').toBe(200)
  return expectOperation(response, 'translation save')
}

async function expectIndexedTitle(product: ProductFixture, title: string | null, context: string) {
  await expect.poll(() => withClient(async (client) => {
    const result = await client.query<{ title: string | null }>(
      `select doc ->> $5::text as title from entity_indexes
        where entity_type = $1 and entity_id = $2 and tenant_id = $3 and organization_id = $4
          and deleted_at is null`,
      [entityType, product.id, product.tenantId, product.organizationId, indexedTitleKey],
    )
    return result.rows[0]?.title
  }), { message: `query index ${indexedTitleKey} ${context}`, timeout: 30_000 }).toBe(title)
}

test.describe('TC-TRANS-023: translation undo reindexes the record (#9101)', () => {
  test.describe.configure({ timeout: 120_000 })
  test.beforeEach(() => skipIfUndoTestsDisabled())

  test('removes the indexed title when undoing the save that created it', async ({ request, product }) => {
    const createOperation = await saveTitle(request, product, 'Created title')
    await expectIndexedTitle(product, 'Created title', 'after the create')

    await undoOk(request, product.token, createOperation.undoToken, 'translation create')
    await expectIndexedTitle(product, null, 'after undoing the create')
  })

  test('restores the previous indexed title when undoing an update', async ({ request, product }) => {
    await saveTitle(request, product, 'Original title')
    await expectIndexedTitle(product, 'Original title', 'after the initial save')
    const updateOperation = await saveTitle(request, product, 'Updated title')
    await expectIndexedTitle(product, 'Updated title', 'after the update')

    await undoOk(request, product.token, updateOperation.undoToken, 'translation update')
    await expectIndexedTitle(product, 'Original title', 'after undoing the update')
  })

  test('reindexes the restored title when undoing a delete', async ({ request, product }) => {
    await saveTitle(request, product, 'Original title')
    await expectIndexedTitle(product, 'Original title', 'after the save')
    const response = await apiRequest(request, 'DELETE', translationPath(product), { token: product.token })
    expect(response.status(), 'translation delete should succeed').toBe(204)
    const deleteOperation = expectOperation(response, 'translation delete')
    await expectIndexedTitle(product, null, 'after the delete')

    await undoOk(request, product.token, deleteOperation.undoToken, 'translation delete')
    await expectIndexedTitle(product, 'Original title', 'after undoing the delete')
  })
})
