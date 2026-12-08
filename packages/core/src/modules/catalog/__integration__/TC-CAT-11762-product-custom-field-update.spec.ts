import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const PRODUCTS_PATH = '/api/catalog/products'
const DEFINITIONS_PATH = '/api/entities/definitions'
const PRODUCT_ENTITY_ID = 'catalog:catalog_product'

async function readProduct(request: APIRequestContext, token: string, id: string) {
  const response = await apiRequest(request, 'GET', `${PRODUCTS_PATH}?id=${id}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(response)
  const product = body?.items.find((item) => item.id === id)
  expect(product?.updated_at).toEqual(expect.any(String))
  return product
}

test('TC-CAT-11762: product updates preserve both values on custom field rejection', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
  const key = `qa_product_label_${stamp}`
  const field = `cf_${key}`
  const title = `QA product ${stamp}`
  const message = 'Choose a label other than Reserved'
  let productId: string | null = null
  let createdDefinition = false

  try {
    const definition = await apiRequest(request, 'POST', DEFINITIONS_PATH, {
      token,
      data: {
        entityId: PRODUCT_ENTITY_ID,
        key,
        kind: 'text',
        configJson: { label: 'Product label', validation: [{ rule: 'ne', param: 'Reserved', message }] },
      },
    })
    expect(definition.status()).toBe(200)
    createdDefinition = true
    productId = await createProductFixture(request, token, { title, sku: `QA-${stamp}` })
    const initialUpdate = await apiRequest(request, 'PUT', PRODUCTS_PATH, {
      token,
      data: { id: productId, [field]: 'Original label' },
    })
    expect(initialUpdate.status()).toBe(200)
    const before = await readProduct(request, token, productId)
    expect(before).toMatchObject({ title, [field]: 'Original label' })

    const rejected = await apiRequest(request, 'PUT', PRODUCTS_PATH, {
      token,
      data: { id: productId, title: `${title} rejected`, [field]: 'Reserved' },
    })
    expect(rejected.status()).toBe(400)
    expect(await readJsonSafe(rejected)).toMatchObject({ fields: { [field]: message } })
    expect(await readProduct(request, token, productId)).toMatchObject({
      title,
      updated_at: before?.updated_at,
      [field]: 'Original label',
    })

    const acceptedTitle = `${title} updated`
    const accepted = await apiRequest(request, 'PUT', PRODUCTS_PATH, {
      token,
      data: { id: productId, title: acceptedTitle, [field]: 'Updated label' },
    })
    expect(accepted.status()).toBe(200)
    const after = await readProduct(request, token, productId)
    expect(after).toMatchObject({ title: acceptedTitle, [field]: 'Updated label' })
    expect(after?.updated_at).not.toBe(before?.updated_at)
  } finally {
    await deleteCatalogProductIfExists(request, token, productId)
    if (createdDefinition) {
      const deleted = await apiRequest(request, 'DELETE', DEFINITIONS_PATH, {
        token,
        data: { entityId: PRODUCT_ENTITY_ID, key },
      })
      expect(deleted.ok()).toBe(true)
    }
  }
})
