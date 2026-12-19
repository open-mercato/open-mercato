import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { WMS_CATALOG_PROFILE_HEADER } from '../lib/catalogInventoryProfileIntent'

export const integrationMeta = {
  dependsOnModules: ['auth', 'wms', 'catalog'],
}

type CatalogProduct = { id: string; title: string; sku: string }

const PRODUCTS_PATH = '/api/catalog/products'
const DESCRIPTION = 'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.'

async function readProducts(request: APIRequestContext, token: string, query: Record<string, string>) {
  const params = new URLSearchParams(query)
  const response = await apiRequest(request, 'GET', `${PRODUCTS_PATH}?${params}`, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<{ items: CatalogProduct[] }>(response))?.items ?? []
}

test('TC-WMS-CATALOG-PROFILE-004: a malformed WMS profile header is refused with 400 before the catalog write', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const suffix = randomUUID()
  const title = `QA malformed profile header ${suffix}`
  const refusedSku = `QA-WMS-BAD-HEADER-${suffix}`
  const formIntentHeaders = {
    [WMS_CATALOG_PROFILE_HEADER]: encodeURIComponent(JSON.stringify({
      sourceEntityId: 'catalog:catalog_product',
      manageInventory: true,
      defaultUom: 'u'.repeat(33),
      defaultStrategy: 'fifo',
    })),
    'Accept-Language': 'pl',
  }
  const unreadableHeaders = {
    [WMS_CATALOG_PROFILE_HEADER]: encodeURIComponent(JSON.stringify({ sourceEntityId: 123, manageInventory: false })),
  }
  let productId: string | null = null
  let unexpectedProductId: string | null = null

  try {
    const created = await apiRequest(request, 'POST', PRODUCTS_PATH, {
      token,
      data: { title, sku: `QA-WMS-HEADER-CONTROL-${suffix}`, description: DESCRIPTION },
    })
    expect(created.ok()).toBe(true)
    productId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'control product id')

    const refusedCreate = await apiRequest(request, 'POST', PRODUCTS_PATH, {
      token,
      headers: formIntentHeaders,
      data: { title, sku: refusedSku, description: DESCRIPTION },
    })
    const refusedCreateBody = await readJsonSafe<{ error?: string; code?: string }>(refusedCreate)
    const candidates = await readProducts(request, token, { search: refusedSku })
    unexpectedProductId = candidates.find((item) => item.sku === refusedSku)?.id ?? null

    const refusedUpdate = await apiRequest(request, 'PUT', PRODUCTS_PATH, {
      token,
      headers: unreadableHeaders,
      data: { id: productId, title: `${title} refused` },
    })
    const refusedUpdateBody = await readJsonSafe<{ error?: string; code?: string }>(refusedUpdate)
    const [savedProduct] = await readProducts(request, token, { id: productId })

    expect({
      createStatus: refusedCreate.status(),
      createError: refusedCreateBody?.error,
      createCode: refusedCreateBody?.code,
      committedCreate: unexpectedProductId,
      updateStatus: refusedUpdate.status(),
      updateCode: refusedUpdateBody?.code,
      savedTitle: savedProduct?.title,
    }).toEqual({
      createStatus: 400,
      createError: 'Użyj domyślnej JM o długości maksymalnie 32 znaków.',
      createCode: 'invalid_inventory_profile_intent',
      committedCreate: null,
      updateStatus: 400,
      updateCode: 'invalid_inventory_profile_intent',
      savedTitle: title,
    })
  } finally {
    await deleteGeneralEntityIfExists(request, token, PRODUCTS_PATH, unexpectedProductId)
    await deleteGeneralEntityIfExists(request, token, PRODUCTS_PATH, productId)
  }
})
