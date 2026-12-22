import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CAT-UOM-003: updating a product unit conversion checks the default sales
 * unit guard against the unit code the conversion will have after the update.
 */

const CONVERSIONS_PATH = '/api/catalog/product-unit-conversions'

type ConversionRow = Record<string, unknown>

async function createConversion(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', CONVERSIONS_PATH, { token, data })
  expect(response.status(), `Failed to create conversion: ${response.status()}`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, 'Conversion id is required')
}

async function readConversion(
  request: APIRequestContext,
  token: string,
  productId: string,
  conversionId: string,
): Promise<ConversionRow | null> {
  const response = await apiRequest(
    request,
    'GET',
    `${CONVERSIONS_PATH}?productId=${encodeURIComponent(productId)}&page=1&pageSize=50`,
    { token },
  )
  expect(response.ok(), `Failed to list conversions: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: ConversionRow[] }>(response)
  return (body?.items ?? []).find((row) => row.id === conversionId) ?? null
}

test.describe('TC-CAT-UOM-003: default sales unit guard on conversion update', () => {
  test('evaluates the guard against the post-update unit code', async ({ request }) => {
    const suffix = Date.now()
    let token: string | null = null
    let productId: string | null = null
    const conversionIds: string[] = []

    try {
      token = await getAuthToken(request)

      const productRes = await apiRequest(request, 'POST', '/api/catalog/products', {
        token,
        data: {
          title: `QA UoM Guard ${suffix}`,
          sku: `QA-CAT-UOM-003-${suffix}`,
          defaultUnit: 'pc',
          defaultSalesUnit: 'box',
          defaultSalesUnitQuantity: 1,
        },
      })
      expect(productRes.ok(), `Failed to create product: ${productRes.status()}`).toBeTruthy()
      productId = expectId((await readJsonSafe<{ id?: string }>(productRes))?.id, 'Product id is required')

      const activeId = await createConversion(request, token, {
        productId,
        unitCode: 'pkg',
        toBaseFactor: 6,
        isActive: true,
      })
      conversionIds.push(activeId)

      const inactiveId = await createConversion(request, token, {
        productId,
        unitCode: 'set',
        toBaseFactor: 4,
        isActive: false,
      })
      conversionIds.push(inactiveId)

      const moveAndDeactivate = await apiRequest(request, 'PUT', CONVERSIONS_PATH, {
        token,
        data: { id: activeId, unitCode: 'box', isActive: false },
      })
      expect(moveAndDeactivate.status()).toBe(409)
      expect((await readJsonSafe<{ error?: string }>(moveAndDeactivate))?.error).toBe(
        'uom.default_sales_unit_conversion_required',
      )
      const activeRow = await readConversion(request, token, productId, activeId)
      expect(activeRow?.unit_code ?? activeRow?.unitCode).toBe('pkg')
      expect(activeRow?.is_active ?? activeRow?.isActive).toBe(true)

      const moveInactive = await apiRequest(request, 'PUT', CONVERSIONS_PATH, {
        token,
        data: { id: inactiveId, unitCode: 'box' },
      })
      expect(moveInactive.status()).toBe(409)
      expect((await readJsonSafe<{ error?: string }>(moveInactive))?.error).toBe(
        'uom.default_sales_unit_conversion_required',
      )
      const inactiveRow = await readConversion(request, token, productId, inactiveId)
      expect(inactiveRow?.unit_code ?? inactiveRow?.unitCode).toBe('set')

      const moveAndActivate = await apiRequest(request, 'PUT', CONVERSIONS_PATH, {
        token,
        data: { id: inactiveId, unitCode: 'box', isActive: true },
      })
      expect(moveAndActivate.status(), `Moving an active conversion onto the default unit should succeed: ${moveAndActivate.status()}`).toBe(200)

      const moveOffDefaultWithoutDeactivating = await apiRequest(request, 'PUT', CONVERSIONS_PATH, {
        token,
        data: { id: inactiveId, unitCode: 'dozen' },
      })
      expect(moveOffDefaultWithoutDeactivating.status()).toBe(409)
      expect((await readJsonSafe<{ error?: string }>(moveOffDefaultWithoutDeactivating))?.error).toBe(
        'uom.default_sales_unit_conversion_required',
      )

      const moveOffDefault = await apiRequest(request, 'PUT', CONVERSIONS_PATH, {
        token,
        data: { id: inactiveId, unitCode: 'dozen', isActive: false },
      })
      expect(moveOffDefault.status()).toBe(409)
      expect((await readJsonSafe<{ error?: string }>(moveOffDefault))?.error).toBe(
        'uom.default_sales_unit_conversion_required',
      )
      const defaultUnitRow = await readConversion(request, token, productId, inactiveId)
      expect(defaultUnitRow?.unit_code ?? defaultUnitRow?.unitCode).toBe('box')
      expect(defaultUnitRow?.is_active ?? defaultUnitRow?.isActive).toBe(true)
    } finally {
      if (token && productId) {
        await apiRequest(request, 'PUT', '/api/catalog/products', {
          token,
          data: { id: productId, defaultSalesUnit: null },
        }).catch(() => undefined)
      }
      for (const conversionId of conversionIds) {
        await deleteGeneralEntityIfExists(request, token, CONVERSIONS_PATH, conversionId)
      }
      await deleteGeneralEntityIfExists(request, token, '/api/catalog/products', productId)
    }
  })
})
