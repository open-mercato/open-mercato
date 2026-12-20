import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AVAIL-12079: Availability policy create and availability check pages let
 * admins search and pick a product by name/SKU instead of pasting a raw UUID,
 * and show a clear field-level message for non-UUID text instead of generic
 * "Invalid request" in the resolution chain preview.
 *
 * Issue: https://github.com/open-mercato/open-mercato/issues/12079
 */
const CATALOG_PRODUCTS_API_BASE = '/api/catalog/products'

test.describe('TC-AVAIL-12079: Availability product picker', () => {
  test('searches and selects a product by name on policy create and availability check pages', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const productTitle = `QA AVAIL Picker ${stamp}`
    const productSku = `qa-avail-pick-${stamp}`

    let productId: string | null = null
    try {
      const createProduct = await apiRequest(request, 'POST', CATALOG_PRODUCTS_API_BASE, {
        token,
        data: { ...getTokenContext(token), title: productTitle, sku: productSku },
      })
      test.skip(createProduct.status() >= 400, `catalog product fixture create failed with ${createProduct.status()}`)
      productId = expectId((await readJsonSafe<{ id?: string }>(createProduct))?.id, 'catalog product id')

      await login(page, 'admin')

      // 1. Policy create page: typing a non-UUID shows field-level validation without a 400 in preview
      await page.goto('/backend/availability/policies/create')
      const policyProductInput = page.locator('#availability-policy-product-id')
      await expect(policyProductInput).toBeVisible({ timeout: 15_000 })
      await policyProductInput.click()
      await policyProductInput.fill(productTitle)

      await expect(page.locator('#availability-policy-product-id-error')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('availability-resolution-preview')).not.toContainText(/invalid request|nieprawidłowe żądanie/i)

      const policyOption = page.getByRole('option', { name: new RegExp(productTitle) }).first()
      await expect(policyOption).toBeVisible({ timeout: 15_000 })
      await policyOption.click()

      await expect(page.locator('#availability-policy-product-id-error')).toHaveCount(0)
      await expect(page.getByTestId('availability-resolution-preview')).toContainText(/module default|wartość domyślna modułu/i, { timeout: 15_000 })

      // 2. Availability check page: pick product by name and run check
      await page.goto('/backend/availability/check')
      const checkProductInput = page.locator('#availability-check-product-id')
      await expect(checkProductInput).toBeVisible({ timeout: 15_000 })
      await checkProductInput.click()
      await checkProductInput.fill(productTitle)

      const checkOption = page.getByRole('option', { name: new RegExp(productTitle) }).first()
      await expect(checkOption).toBeVisible({ timeout: 15_000 })
      await checkOption.click()

      await page.getByRole('button', { name: /run check|uruchom sprawdzenie/i }).click()
      await expect(page.getByTestId('availability-check-result')).toBeVisible({ timeout: 15_000 })
    } finally {
      await deleteGeneralEntityIfExists(request, token, CATALOG_PRODUCTS_API_BASE, productId)
    }
  })
})
