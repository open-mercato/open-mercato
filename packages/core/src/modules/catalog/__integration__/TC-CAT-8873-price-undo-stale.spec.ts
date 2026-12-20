import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['catalog', 'audit_logs'] }

const DESCRIPTION =
  'Long enough description for the catalog price undo stale-guard integration test.'

type Item = Record<string, unknown>

async function createEntity(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Item,
  label: string,
) {
  const response = await apiRequest(request, 'POST', path, { token, data })
  const body = await readJsonSafe<Item>(response)
  expect(response.ok(), `Failed to create ${label}: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return { id: expectId(body?.id, `${label} id`), response }
}

async function listProductPrices(request: APIRequestContext, token: string, productId: string): Promise<Item[]> {
  const res = await apiRequest(
    request,
    'GET',
    `/api/catalog/prices?productId=${encodeURIComponent(productId)}&page=1&pageSize=50`,
    { token },
  )
  expect(res.status()).toBe(200)
  return (await readJsonSafe<{ items?: Item[] }>(res))?.items ?? []
}

async function cleanupFixtures(
  request: APIRequestContext,
  token: string | null,
  productId: string | null,
  priceKindId: string | null,
): Promise<void> {
  if (productId && token) {
    await apiRequest(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, { token }).catch(() => undefined)
  }
  if (priceKindId && token) {
    await apiRequest(request, 'DELETE', `/api/catalog/price-kinds?id=${encodeURIComponent(priceKindId)}`, { token }).catch(() => undefined)
  }
}

/**
 * TC-CAT-8873: price create/update undo must refuse with 409 when the price was
 * removed along with its variant or edited afterwards (#8873).
 */
test.describe('TC-CAT-8873: catalog price undo stale and removed guards', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('refuses create-price undo with 409 after the variant deletion removed the price', async ({ request }) => {
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    let token: string | null = null
    let productId: string | null = null
    let priceKindId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      priceKindId = (
        await createEntity(
          request,
          token,
          '/api/catalog/price-kinds',
          { title: `QA 8873 Kind ${stamp}`, code: `qa_8873_${stamp}`, displayMode: 'including-tax', currencyCode: 'USD' },
          'price kind',
        )
      ).id
      productId = (
        await createEntity(
          request,
          token,
          '/api/catalog/products',
          { title: `QA 8873 Prod ${stamp}`, sku: `QA-8873-${stamp}`, description: DESCRIPTION },
          'product',
        )
      ).id
      const variant = await createEntity(
        request,
        token,
        '/api/catalog/variants',
        { productId, name: 'Delta', sku: `QA-8873-V-${stamp}`, isDefault: false, isActive: true },
        'variant',
      )
      const price = await createEntity(
        request,
        token,
        '/api/catalog/prices',
        { productId, variantId: variant.id, priceKindId, currencyCode: 'USD', minQuantity: 1, unitPriceGross: 15 },
        'variant price',
      )
      const priceCreateOp = expectOperation(price.response, 'catalog.prices.create')

      const deleteVariant = await apiRequest(request, 'DELETE', `/api/catalog/variants?id=${encodeURIComponent(variant.id)}`, { token })
      expect(deleteVariant.status(), 'deleting the variant must return 200').toBe(200)
      expect((await listProductPrices(request, token, productId)).find((row) => row.id === price.id)).toBeUndefined()

      const undoRes = await undoByToken(request, token, priceCreateOp.undoToken)
      expect(undoRes.status(), 'undoing a removed price create must return 409').toBe(409)
      const undoBody = await readJsonSafe<{ code?: string }>(undoRes)
      expect(undoBody?.code).toBe('catalog.prices.errors.undoRemoved')
      expect((await listProductPrices(request, token, productId)).find((row) => row.id === price.id)).toBeUndefined()
    } finally {
      await cleanupFixtures(request, token, productId, priceKindId)
    }
  })

  test('refuses update-price undo with 409 after a later edit or deletion', async ({ request }) => {
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    let actorAToken: string | null = null
    let actorBToken: string | null = null
    let productId: string | null = null
    let priceKindId: string | null = null

    try {
      actorAToken = await getAuthToken(request, 'admin')
      actorBToken = await getAuthToken(request, 'superadmin')
      const { organizationId } = getTokenContext(actorAToken)
      priceKindId = (
        await createEntity(
          request,
          actorAToken,
          '/api/catalog/price-kinds',
          { title: `QA 8873 Upd ${stamp}`, code: `qa_8873u_${stamp}`, displayMode: 'including-tax', currencyCode: 'USD' },
          'price kind',
        )
      ).id
      productId = (
        await createEntity(
          request,
          actorAToken,
          '/api/catalog/products',
          { title: `QA 8873 Upd Prod ${stamp}`, sku: `QA-8873U-${stamp}`, description: DESCRIPTION },
          'product',
        )
      ).id
      const price = await createEntity(
        request,
        actorAToken,
        '/api/catalog/prices',
        { productId, priceKindId, currencyCode: 'USD', minQuantity: 1, unitPriceGross: 10 },
        'price',
      )

      const firstUpdate = await apiRequest(request, 'PUT', '/api/catalog/prices', {
        token: actorAToken,
        data: { id: price.id, productId, unitPriceGross: 20 },
      })
      expect(firstUpdate.status()).toBe(200)
      const firstOp = expectOperation(firstUpdate, 'first catalog.prices.update')

      const secondUpdate = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/prices', {
        token: actorBToken,
        selectedOrgId: organizationId,
        data: { id: price.id, productId, unitPriceGross: 30 },
      })
      expect(secondUpdate.status()).toBe(200)

      const staleUndo = await undoByToken(request, actorAToken, firstOp.undoToken)
      expect(staleUndo.status(), 'stale price update undo must return 409').toBe(409)
      expect((await readJsonSafe<{ code?: string }>(staleUndo))?.code).toBe('catalog.prices.errors.undoStale')

      const deleteRes = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/catalog/prices?id=${encodeURIComponent(price.id)}`,
        { token: actorBToken, selectedOrgId: organizationId },
      )
      expect(deleteRes.status()).toBe(200)

      const removedUndo = await undoByToken(request, actorAToken, firstOp.undoToken)
      expect(removedUndo.status(), 'update undo on removed price must return 409').toBe(409)
      expect((await readJsonSafe<{ code?: string }>(removedUndo))?.code).toBe('catalog.prices.errors.undoRemoved')
      expect((await listProductPrices(request, actorAToken, productId)).find((row) => row.id === price.id)).toBeUndefined()
    } finally {
      await cleanupFixtures(request, actorAToken, productId, priceKindId)
    }
  })
})
