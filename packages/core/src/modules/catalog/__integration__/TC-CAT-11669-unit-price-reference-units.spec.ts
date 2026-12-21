import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.describe('TC-CAT-11669: Unit price reference units support length ("1 m") and dictionary units', () => {
  test('persists "m" and custom unit price reference units through API and renders "1 m" in product UI', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    let productId: string | null = null

    try {
      // Ensure EU unit price display setting is enabled for this test (restore afterward).
      const prevSettingRes = await apiRequest(request, 'GET', '/api/catalog/settings', { token })
      const prevSetting = prevSettingRes.ok()
        ? await readJsonSafe<{ unitPriceDisplayEnabled?: boolean }>(prevSettingRes)
        : null
      const wasEnabled = prevSetting?.unitPriceDisplayEnabled === true
      if (!wasEnabled) {
        await apiRequest(request, 'PUT', '/api/catalog/settings', {
          token,
          data: { unitPriceDisplayEnabled: true },
        })
      }

      try {
        // Create product with unitPriceReferenceUnit = 'm' (length).
        const createRes = await apiRequest(request, 'POST', '/api/catalog/products', {
          token,
          data: {
            title: `QA11669 Cable ${stamp}`,
            sku: `QA11669-${stamp}`,
            defaultUnit: 'm',
            unitPriceEnabled: true,
            unitPriceReferenceUnit: 'm',
            unitPriceBaseQuantity: 1,
          },
        })
        expect(createRes.status(), 'creating product with unitPriceReferenceUnit="m" should return 201').toBe(201)
        productId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'product id')

        const getRes = await apiRequest(
          request,
          'GET',
          `/api/catalog/products?ids=${encodeURIComponent(productId)}`,
          { token },
        )
        expect(getRes.ok()).toBe(true)
        const listBody = await readJsonSafe<{
          items?: Array<{
            id: string
            unit_price_reference_unit?: string | null
            unitPriceReferenceUnit?: string | null
          }>
        }>(getRes)
        const item = (listBody?.items ?? []).find((row) => row.id === productId)
        expect(item?.unit_price_reference_unit ?? item?.unitPriceReferenceUnit).toBe('m')

        // Update to a custom unit code (e.g. 'roll') and back to 'm'.
        const updateCustomRes = await apiRequest(request, 'PUT', '/api/catalog/products', {
          token,
          data: {
            id: productId,
            unitPriceEnabled: true,
            unitPriceReferenceUnit: 'roll',
            unitPriceBaseQuantity: 1,
          },
        })
        expect(updateCustomRes.status(), 'updating product with custom reference unit should succeed').toBe(200)

        const updateMeterRes = await apiRequest(request, 'PUT', '/api/catalog/products', {
          token,
          data: {
            id: productId,
            unitPriceEnabled: true,
            unitPriceReferenceUnit: 'm',
            unitPriceBaseQuantity: 1,
          },
        })
        expect(updateMeterRes.status()).toBe(200)

        // Browser UI check: product edit page shows "1 m" selected in Reference unit.
        await login(page, 'admin')
        await page.goto(`/backend/catalog/products/${encodeURIComponent(productId)}`, {
          waitUntil: 'domcontentloaded',
        })
        const refTrigger = page.locator('#catalog-product-uom-reference-unit')
        await expect(refTrigger).toBeVisible({ timeout: 15_000 })
        await expect(refTrigger).toContainText('1 m')
      } finally {
        if (!wasEnabled) {
          await apiRequest(request, 'PUT', '/api/catalog/settings', {
            token,
            data: { unitPriceDisplayEnabled: false },
          }).catch(() => undefined)
        }
      }
    } finally {
      if (productId) {
        await apiRequest(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, {
          token,
        }).catch(() => undefined)
      }
    }
  })
})
