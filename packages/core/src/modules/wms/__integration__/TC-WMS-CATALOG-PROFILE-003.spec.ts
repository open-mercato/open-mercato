import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  encodeCatalogInventoryProfileIntent,
  WMS_CATALOG_PROFILE_HEADER,
} from '../lib/catalogInventoryProfileIntent'

export const integrationMeta = {
  dependsOnModules: ['auth', 'wms', 'catalog'],
}

type CatalogProduct = { id: string; sku: string }

async function readProducts(request: APIRequestContext, token: string, search: string) {
  const response = await apiRequest(request, 'GET', `/api/catalog/products?${new URLSearchParams({ search })}`, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<{ items: CatalogProduct[] }>(response))?.items ?? []
}

test('TC-WMS-CATALOG-PROFILE-003: a failed WMS profile sync keeps the committed catalog product write successful', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const sku = `QA-WMS-SYNC-${randomUUID()}`
  const headers = {
    [WMS_CATALOG_PROFILE_HEADER]: encodeCatalogInventoryProfileIntent({
      sourceEntityId: 'catalog:catalog_product',
      manageInventory: true,
      defaultUom: 'pcs',
      defaultStrategy: 'fifo',
      reorderPoint: 1e13,
    }),
  }
  const createdProductIds = new Set<string>()
  const createdProfileIds = new Set<string>()

  try {
    const response = await apiRequest(request, 'POST', '/api/catalog/products', {
      token,
      headers,
      data: { title: `QA WMS profile sync ${sku}`, sku },
    })
    const body = await readJsonSafe<{ id?: string }>(response)
    if (body?.id) createdProductIds.add(body.id)
    const committed = (await readProducts(request, token, sku)).filter((item) => item.sku === sku)
    for (const item of committed) createdProductIds.add(item.id)

    const profilesResponse = await apiRequest(
      request,
      'GET',
      `/api/wms/inventory-profiles?${new URLSearchParams({ catalogProductId: committed[0]?.id ?? randomUUID() })}`,
      { token },
    )
    expect(profilesResponse.status()).toBe(200)
    const profiles = (await readJsonSafe<{ items: Array<{ id: string }> }>(profilesResponse))?.items ?? []
    for (const profile of profiles) createdProfileIds.add(profile.id)

    expect({
      status: response.status(),
      undoable: Boolean(response.headers()['x-om-operation']),
      returnedId: body?.id ?? null,
      committedIds: committed.map((item) => item.id),
      profileCount: profiles.length,
    }).toEqual({
      status: 201,
      undoable: true,
      returnedId: committed[0]?.id ?? 'missing',
      committedIds: [committed[0]?.id ?? 'missing'],
      profileCount: 0,
    })
  } finally {
    for (const profileId of createdProfileIds) {
      await deleteGeneralEntityIfExists(request, token, '/api/wms/inventory-profiles', profileId)
    }
    for (const productId of createdProductIds) {
      await deleteCatalogProductIfExists(request, token, productId)
    }
  }
})
