import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { offerChangesHeader, offerChangesProtocol, offerChangesResultSchema } from '../lib/offerChangesProtocol'

export const integrationMeta = { dependsOnModules: ['sales', 'translations'] }

const OFFER_ENTITY_TYPE = 'catalog:catalog_offer'

async function createChannel(
  request: APIRequestContext,
  token: string,
  name: string,
  code: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/channels', {
    token,
    data: { name, code },
  })
  expect(response.status(), `POST /api/sales/channels should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, 'channel id')
}

async function createOffer(
  request: APIRequestContext,
  token: string,
  data: { productId: string; channelId: string; title: string },
): Promise<{ id: string }> {
  const created = await apiRequest(request, 'POST', '/api/catalog/offers', { token, data })
  expect(created.status(), 'POST /api/catalog/offers should return 201').toBe(201)
  const createdBody = await readJsonSafe<{ id?: string }>(created)
  const id = expectId(createdBody?.id, 'offer id')
  return { id }
}

async function readProductRecord(
  request: APIRequestContext,
  token: string,
  productId: string,
): Promise<{
  updatedAt: string
  offers: Array<{ id: string; channelId: string; title: string; updatedAt: string }>
}> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/catalog/products?id=${encodeURIComponent(productId)}&page=1&pageSize=1`,
    { token },
  )
  expect(response.status(), 'GET /api/catalog/products should return 200').toBe(200)
  const payload = await readJsonSafe<{
    items?: Array<{
      id?: string
      updatedAt?: string
      updated_at?: string
      offers?: Array<{ id: string; channelId?: string; channel_id?: string; title: string; updatedAt?: string; updated_at?: string }>
    }>
  }>(response)
  const item = (payload?.items ?? []).find((entry) => entry.id === productId)
  expect(item, 'product should be present').toBeTruthy()
  const updatedAt = item?.updatedAt ?? item?.updated_at
  expect(typeof updatedAt, 'product updatedAt should be present').toBe('string')
  return {
    updatedAt: updatedAt as string,
    offers: (item?.offers ?? []).map((offer) => ({
      id: offer.id,
      channelId: (offer.channelId ?? offer.channel_id) as string,
      title: offer.title,
      updatedAt: (offer.updatedAt ?? offer.updated_at) as string,
    })),
  }
}

test.describe('TC-CAT-14236: removing a sales channel offer with versioned offer writes enabled', () => {
  test('product edit page removes a sales channel via offerChanges.deletes and cleans up its translations', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const runId = randomUUID().slice(0, 8)
    const keptChannelName = `Kept Channel ${runId}`
    const removedChannelName = `Removed Channel ${runId}`

    let keptChannelId: string | null = null
    let removedChannelId: string | null = null
    let productId: string | null = null

    try {
      keptChannelId = await createChannel(request, token, keptChannelName, `kept-${runId}`)
      removedChannelId = await createChannel(request, token, removedChannelName, `removed-${runId}`)
      productId = await createProductFixture(request, token, {
        title: `Channel Remove Product ${runId}`,
        sku: `SKU-CHREM-${runId}`,
      })
      const keptOffer = await createOffer(request, token, {
        productId,
        channelId: keptChannelId,
        title: `Kept Offer ${runId}`,
      })
      const removedOffer = await createOffer(request, token, {
        productId,
        channelId: removedChannelId,
        title: `Removed Offer ${runId}`,
      })

      const putKeptTrans = await apiRequest(request, 'PUT', `/api/translations/${OFFER_ENTITY_TYPE}/${keptOffer.id}`, {
        token,
        data: { pl: { title: `Zachowana oferta ${runId}` } },
      })
      expect(putKeptTrans.ok(), `kept offer translation PUT failed: ${putKeptTrans.status()}`).toBeTruthy()
      const putRemovedTrans = await apiRequest(request, 'PUT', `/api/translations/${OFFER_ENTITY_TYPE}/${removedOffer.id}`, {
        token,
        data: { pl: { title: `Usunięta oferta ${runId}` } },
      })
      expect(putRemovedTrans.ok(), `removed offer translation PUT failed: ${putRemovedTrans.status()}`).toBeTruthy()

      await login(page, 'admin')

      // Works both when OM_CATALOG_OFFER_CHANGES_ADVERTISE=true is already set on the
      // server and when running in default CI where the capability is not advertised.
      await page.route(/\/api\/catalog\/products\?/, async (route) => {
        const response = await route.fetch()
        const payload = (await response.json()) as { items?: Array<Record<string, unknown>> }
        for (const item of payload.items ?? []) {
          if (item.id === productId && !item.offerChangesProtocol) {
            item.offerChangesProtocol = offerChangesProtocol
          }
        }
        await route.fulfill({ response, json: payload })
      })

      let separateDeletes = 0
      page.on('request', (outbound) => {
        if (outbound.method() === 'DELETE' && new URL(outbound.url()).pathname === '/api/catalog/offers') {
          separateDeletes += 1
        }
      })

      await page.goto(`/backend/catalog/products/${productId}`)
      const removeRemovedChannelBtn = page.getByRole('button', { name: `Remove ${removedChannelName}` })
      const removeKeptChannelBtn = page.getByRole('button', { name: `Remove ${keptChannelName}` })
      await expect(removeKeptChannelBtn).toBeVisible()
      await expect(removeRemovedChannelBtn).toBeVisible()

      await removeRemovedChannelBtn.click()
      await expect(removeRemovedChannelBtn).toHaveCount(0)

      const saveButton = page.getByRole('button', { name: /save changes/i }).first()
      await expect(saveButton).toBeEnabled()
      const putResponsePromise = page.waitForResponse((response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/catalog/products',
      )
      await saveButton.click()
      const putResponse = await putResponsePromise

      expect(putResponse.request().headers()[offerChangesHeader]).toBe(offerChangesProtocol)
      const sentBody = putResponse.request().postDataJSON() as {
        offers?: unknown
        offerChanges?: { upserts: Array<{ id?: string }>; deletes: Array<{ id: string; updatedAt: string }> }
      }
      expect(sentBody).not.toHaveProperty('offers')
      expect(sentBody.offerChanges?.deletes).toEqual([
        expect.objectContaining({ id: removedOffer.id }),
      ])
      expect(putResponse.status(), 'PUT /api/catalog/products should succeed instead of 500').toBe(200)

      const parsedResult = offerChangesResultSchema.parse(await putResponse.json())
      expect(parsedResult.offers.map((offer) => offer.id)).toEqual([keptOffer.id])
      expect(separateDeletes).toBe(0)

      await page.reload()
      await expect(page.getByRole('button', { name: `Remove ${keptChannelName}` })).toBeVisible()
      await expect(page.getByRole('button', { name: `Remove ${removedChannelName}` })).toHaveCount(0)

      const removedOfferGet = await apiRequest(
        request,
        'GET',
        `/api/catalog/offers?id=${encodeURIComponent(removedOffer.id)}`,
        { token },
      )
      expect(removedOfferGet.status()).toBe(200)
      const removedOfferList = await readJsonSafe<{ items?: Array<{ id?: string }> }>(removedOfferGet)
      expect((removedOfferList?.items ?? []).some((item) => item.id === removedOffer.id)).toBe(false)

      const removedTransGet = await apiRequest(
        request,
        'GET',
        `/api/translations/${OFFER_ENTITY_TYPE}/${removedOffer.id}`,
        { token },
      )
      expect(removedTransGet.status()).toBe(404)

      const keptTransGet = await apiRequest(
        request,
        'GET',
        `/api/translations/${OFFER_ENTITY_TYPE}/${keptOffer.id}`,
        { token },
      )
      expect(keptTransGet.status()).toBe(200)
      const keptTransBody = await readJsonSafe<{ translations?: { pl?: { title?: string } } }>(keptTransGet)
      expect(keptTransBody?.translations?.pl?.title).toBe(`Zachowana oferta ${runId}`)
    } finally {
      await deleteCatalogProductIfExists(request, token, productId)
      await deleteGeneralEntityIfExists(request, token, '/api/sales/channels', keptChannelId)
      await deleteGeneralEntityIfExists(request, token, '/api/sales/channels', removedChannelId)
    }
  })

  test('preserves optimistic locking on stale offerChanges.deletes and keeps legacy offers writes working', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const runId = randomUUID().slice(0, 8)

    let firstChannelId: string | null = null
    let secondChannelId: string | null = null
    let productId: string | null = null

    try {
      firstChannelId = await createChannel(request, token, `API First ${runId}`, `api-first-${runId}`)
      secondChannelId = await createChannel(request, token, `API Second ${runId}`, `api-second-${runId}`)
      productId = await createProductFixture(request, token, {
        title: `API Offer Delete ${runId}`,
        sku: `SKU-APIDEL-${runId}`,
      })
      const firstOffer = await createOffer(request, token, {
        productId,
        channelId: firstChannelId,
        title: `First Offer ${runId}`,
      })
      const secondOffer = await createOffer(request, token, {
        productId,
        channelId: secondChannelId,
        title: `Second Offer ${runId}`,
      })
      const putTrans = await apiRequest(request, 'PUT', `/api/translations/${OFFER_ENTITY_TYPE}/${secondOffer.id}`, {
        token,
        data: { pl: { title: `Druga oferta ${runId}` } },
      })
      expect(putTrans.ok(), `offer translation PUT failed: ${putTrans.status()}`).toBeTruthy()

      const initialProduct = await readProductRecord(request, token, productId)
      const secondOfferSnapshot = initialProduct.offers.find((offer) => offer.id === secondOffer.id)
      expect(secondOfferSnapshot, 'second offer should be present on product').toBeTruthy()
      const staleResponse = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token,
        headers: {
          [offerChangesHeader]: offerChangesProtocol,
          [OPTIMISTIC_LOCK_HEADER_NAME]: initialProduct.updatedAt,
        },
        data: {
          id: productId,
          offerChanges: {
            upserts: [],
            deletes: [{ id: secondOffer.id, updatedAt: '2020-01-01T00:00:00.000Z' }],
          },
        },
      })
      expect(staleResponse.status()).toBe(409)
      const staleBody = await readJsonSafe<{ code?: string }>(staleResponse)
      expect(staleBody?.code).toBe('optimistic_lock_conflict')

      const transStillPresent = await apiRequest(
        request,
        'GET',
        `/api/translations/${OFFER_ENTITY_TYPE}/${secondOffer.id}`,
        { token },
      )
      expect(transStillPresent.status()).toBe(200)

      const versionedDelete = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token,
        headers: {
          [offerChangesHeader]: offerChangesProtocol,
          [OPTIMISTIC_LOCK_HEADER_NAME]: initialProduct.updatedAt,
        },
        data: {
          id: productId,
          offerChanges: {
            upserts: [],
            deletes: [{ id: secondOffer.id, updatedAt: secondOfferSnapshot!.updatedAt }],
          },
        },
      })
      const versionedText = await versionedDelete.text()
      expect(versionedDelete.status(), `versioned delete failed: ${versionedText}`).toBe(200)
      const versionedBody = offerChangesResultSchema.parse(JSON.parse(versionedText))
      expect(versionedBody.offers.map((offer) => offer.id)).toEqual([firstOffer.id])

      const transRemoved = await apiRequest(
        request,
        'GET',
        `/api/translations/${OFFER_ENTITY_TYPE}/${secondOffer.id}`,
        { token },
      )
      expect(transRemoved.status()).toBe(404)

      const afterDeleteProduct = await readProductRecord(request, token, productId)
      const legacyWrite = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token,
        headers: {
          [OPTIMISTIC_LOCK_HEADER_NAME]: afterDeleteProduct.updatedAt,
        },
        data: {
          id: productId,
          offers: [],
        },
      })
      expect(legacyWrite.status()).toBe(200)
      const afterLegacy = await readProductRecord(request, token, productId)
      expect(afterLegacy.offers).toHaveLength(0)
    } finally {
      await deleteCatalogProductIfExists(request, token, productId)
      await deleteGeneralEntityIfExists(request, token, '/api/sales/channels', firstChannelId)
      await deleteGeneralEntityIfExists(request, token, '/api/sales/channels', secondChannelId)
    }
  })
})
