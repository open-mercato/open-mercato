import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['availability', 'catalog', 'auth', 'directory'],
}

const POLICIES_API_BASE = '/api/availability/policies'

test.describe('TC-AVAIL-12084: Availability policy and catalog variant browser tab titles', () => {
  test('renders localized non-generic document.title on create and edit routes in EN and PL', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()

    let productId: string | null = null
    let variantId: string | null = null
    let policyId: string | null = null

    try {
      productId = await createProductFixture(request, token, {
        title: `QA 12084 Tab Title Product ${stamp}`,
        sku: `QA-12084-PROD-${stamp}`,
      })
      variantId = await createVariantFixture(request, token, {
        productId,
        name: `QA 12084 Variant ${stamp}`,
        sku: `QA-12084-VAR-${stamp}`,
        isDefault: true,
      })

      const createPolicy = await apiRequest(request, 'POST', POLICIES_API_BASE, {
        token,
        data: { ...getTokenContext(token), productId },
      })
      expect(createPolicy.status(), 'availability policy fixture create succeeds').toBe(201)
      policyId = expectId((await readJsonSafe<{ id?: string }>(createPolicy))?.id, 'availability policy id')

      await login(page, 'admin')
      const origin = new URL(page.url()).origin

      const cases = [
        {
          locale: 'en',
          routes: [
            { path: '/backend/availability/policies/create', expectedTitle: 'Create Availability Policy' },
            { path: `/backend/availability/policies/${policyId}`, expectedTitle: 'Edit Availability Policy' },
            { path: `/backend/catalog/products/${productId}/variants/create`, expectedTitle: 'Create variant' },
            { path: `/backend/catalog/products/${productId}/variants/${variantId}`, expectedTitle: 'Edit variant' },
          ],
        },
        {
          locale: 'pl',
          routes: [
            { path: '/backend/availability/policies/create', expectedTitle: 'Utwórz politykę dostępności' },
            { path: `/backend/availability/policies/${policyId}`, expectedTitle: 'Edytuj politykę dostępności' },
            { path: `/backend/catalog/products/${productId}/variants/create`, expectedTitle: 'Utwórz wariant' },
            { path: `/backend/catalog/products/${productId}/variants/${variantId}`, expectedTitle: 'Edytuj wariant' },
          ],
        },
      ] as const

      for (const localeCase of cases) {
        await page.context().addCookies([
          { name: 'locale', value: localeCase.locale, url: origin, sameSite: 'Lax' },
        ])

        for (const entry of localeCase.routes) {
          await page.goto(entry.path, { waitUntil: 'domcontentloaded' })
          await expect(page, `[${localeCase.locale}] ${entry.path} tab title`).toHaveTitle(
            entry.expectedTitle,
            { timeout: 20_000 },
          )
          const title = await page.title()
          expect(title, `[${localeCase.locale}] ${entry.path} does not fall back to Open Mercato`).not.toBe('Open Mercato')
        }
      }
    } finally {
      await page.context().clearCookies({ name: 'locale' }).catch(() => {})
      await deleteGeneralEntityIfExists(request, token, POLICIES_API_BASE, policyId)
      await deleteCatalogProductIfExists(request, token, productId)
    }
  })
})
