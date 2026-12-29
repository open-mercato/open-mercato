import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.describe('TC-CAT-11562: Product edit page renders variants via extensible DataTable', () => {
  test('renders product variants in the catalog.variants.list DataTable with row actions', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    let productId: string | null = null

    try {
      const productRes = await apiRequest(request, 'POST', '/api/catalog/products', {
        token,
        data: { title: `QA11562 Product ${stamp}`, sku: `QA11562-P-${stamp}` },
      })
      expect(productRes.status()).toBe(201)
      productId = expectId((await readJsonSafe<{ id?: string }>(productRes))?.id, 'product id')

      const variantRes = await apiRequest(request, 'POST', '/api/catalog/variants', {
        token,
        data: {
          productId,
          name: `QA11562 Variant ${stamp}`,
          sku: `QA11562-V-${stamp}`,
          isDefault: true,
          isActive: true,
        },
      })
      expect(variantRes.status()).toBe(201)

      await login(page, 'admin')
      await page.goto(`/backend/catalog/products/${encodeURIComponent(productId)}`, {
        waitUntil: 'domcontentloaded',
      })

      const variantsHeading = page.locator('#variants')
      await expect(variantsHeading).toBeVisible({ timeout: 15_000 })
      await variantsHeading.scrollIntoViewIfNeeded()

      await expect(page.getByRole('link', { name: `QA11562 Variant ${stamp}` })).toBeVisible({
        timeout: 15_000,
      })
      await expect(page.getByText(`QA11562-V-${stamp}`)).toBeVisible()

      // DataTable renders RowActions trigger button inside the variant row.
      const variantRow = page.locator('tr', { hasText: `QA11562-V-${stamp}` }).first()
      const actionsTrigger = variantRow.getByRole('button', { name: /actions|akcje/i }).first()
      await expect(actionsTrigger).toBeVisible()
      await actionsTrigger.click()
      await expect(page.getByRole('menuitem', { name: /edit|edytuj/i }).first()).toBeVisible()
      await expect(page.getByRole('menuitem', { name: /delete|usuń/i }).first()).toBeVisible()
    } finally {
      if (productId) {
        await apiRequest(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, {
          token,
        }).catch(() => undefined)
      }
    }
  })
})
