import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'

/**
 * TC-CAT-11808: Polish product create prefills and saves the default variant in Polish
 * ("Domyślny wariant") and product details page title renders in Polish ("Szczegóły produktu")
 * (#11808 items 3 & 4).
 */
test.describe('TC-CAT-11808: Polish default variant and product details title', () => {
  test('prefills and saves Polish default variant and renders Polish product details tab title', async ({
    page,
    request,
    baseURL,
  }) => {
    test.slow()
    const stamp = Date.now()
    const productTitle = `QA Produkt PL ${stamp}`
    let adminToken: string | null = null
    let createdProductId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale: 'pl' })
      await page.goto('/backend/catalog/products/create', { waitUntil: 'domcontentloaded' })

      const titleInput = page.getByPlaceholder('np. Letnie trampki')
      await expect(titleInput).toBeVisible()
      await titleInput.fill(productTitle)

      const descriptionInput = page.getByPlaceholder('Opisz produkt...')
      await expect(descriptionInput).toBeVisible()
      await descriptionInput.fill(
        'Wystarczająco długi opis testowego produktu do walidacji tworzenia domyślnego wariantu w języku polskim.',
      )

      await page.getByRole('button', { name: 'Warianty', exact: true }).click()
      const variantTitleInput = page.getByPlaceholder('Nazwa wariantu').first()
      await expect(variantTitleInput).toBeVisible()
      await expect(variantTitleInput).toHaveValue('Domyślny wariant')

      const createProductResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/catalog/products') && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Utwórz produkt', exact: true }).last().click()
      const createProductResponse = await createProductResponsePromise
      expect(createProductResponse.ok(), `Create product failed: ${createProductResponse.status()}`).toBeTruthy()
      const createPayload = (await createProductResponse.json()) as { id?: string }
      createdProductId = typeof createPayload.id === 'string' ? createPayload.id : null
      expect(createdProductId, 'Created product id must be returned').toBeTruthy()

      await page.waitForURL(new RegExp(`/backend/catalog/products/${createdProductId}`), {
        timeout: 30_000,
      })

      await expect.poll(async () => page.title()).toContain('Szczegóły produktu')
      expect(await page.title()).not.toContain('Product details')

      const variantsRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/variants?productId=${encodeURIComponent(createdProductId!)}&pageSize=20`,
        { token: adminToken },
      )
      expect(variantsRes.ok()).toBeTruthy()
      const variantsBody = (await variantsRes.json()) as {
        items?: Array<{ name?: string; is_default?: boolean; isDefault?: boolean }>
      }
      const defaultVariant = (variantsBody.items ?? []).find((v) => v.is_default === true || v.isDefault === true)
      expect(defaultVariant?.name).toBe('Domyślny wariant')
    } finally {
      await deleteEntityIfExists(request, adminToken, '/api/catalog/products', createdProductId)
    }
  })
})
