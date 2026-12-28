import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'

const LOCALES = [
  {
    code: 'en',
    mediaHeading: 'Media',
    chooseFiles: 'Choose files',
    emptyMedia: 'No media uploaded yet.',
  },
  {
    code: 'pl',
    mediaHeading: 'Multimedia',
    chooseFiles: 'Wybierz pliki',
    emptyMedia: 'Nie dodano jeszcze żadnych mediów.',
  },
] as const

async function switchLocale(page: Page, locale: string): Promise<boolean> {
  const response = await page.request.post('/api/auth/locale', { data: { locale } })
  if (response.status() === 409) return false
  expect(response.ok(), `POST /api/auth/locale should accept "${locale}": ${response.status()}`).toBeTruthy()
  return true
}

async function expectSingleMediaHeading(
  page: Page,
  locale: (typeof LOCALES)[number],
): Promise<void> {
  const form = page.locator('form').first()
  const chooseFilesButton = form.getByRole('button', { name: locale.chooseFiles, exact: true })
  await expect(chooseFilesButton).toBeVisible()
  await chooseFilesButton.scrollIntoViewIfNeeded()
  await expect(form.getByText(locale.emptyMedia, { exact: true })).toBeVisible()
  await expect(form.getByText(locale.mediaHeading, { exact: true })).toHaveCount(1)
  await expect(form.locator('label', { hasText: new RegExp(`^${locale.mediaHeading}$`) })).toHaveCount(0)
}

test.describe('TC-CAT-14719: Variant create and edit pages render a single Media heading', () => {
  for (const locale of LOCALES) {
    test(`variant edit and create pages show "${locale.mediaHeading}" once (${locale.code})`, async ({ page, request }) => {
      test.setTimeout(120_000)
      const token = await getAuthToken(request, 'admin')
      const stamp = `${Date.now()}-${locale.code}`
      let productId: string | null = null
      let variantId: string | null = null
      let localeSwitched = false

      try {
        productId = await createProductFixture(request, token, {
          title: `QA Media Heading ${stamp}`,
          sku: `QA-MEDIA-HEAD-${stamp}`,
        })
        variantId = await createVariantFixture(request, token, {
          productId,
          name: `QA Media Variant ${stamp}`,
          sku: `QA-MEDIA-VAR-${stamp}`,
          isDefault: true,
        })

        await login(page, 'admin')
        if (locale.code !== 'en') {
          localeSwitched = await switchLocale(page, locale.code)
          test.skip(!localeSwitched, 'Locale is pinned via OM_FORCE_LOCALE in this environment')
        }

        await page.goto(`/backend/catalog/products/${productId}/variants/${variantId}`)
        await expectSingleMediaHeading(page, locale)

        await page.goto(`/backend/catalog/products/${productId}/variants/create`)
        await expectSingleMediaHeading(page, locale)

        // Positive control: product edit page still shows the Media label once above its upload area
        await page.goto(`/backend/catalog/products/${productId}`)
        const productForm = page.locator('form').first()
        await expect(productForm.getByRole('button', { name: locale.chooseFiles, exact: true })).toBeVisible()
        await expect(productForm.getByText(locale.mediaHeading, { exact: true })).toHaveCount(1)
      } finally {
        if (localeSwitched) await switchLocale(page, 'en').catch(() => undefined)
        if (variantId) {
          await apiRequest(request, 'DELETE', `/api/catalog/variants?id=${encodeURIComponent(variantId)}`, { token }).catch(() => undefined)
        }
        await deleteCatalogProductIfExists(request, token, productId)
      }
    })
  }
})
