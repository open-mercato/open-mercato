import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'

export const integrationMeta = { dependsOnModules: ['audit_logs', 'catalog'] }

const POLISH_MONTH_RE = /(?:^|[^\p{L}])(sty|lut|kwi|maj|cze|lip|sie|wrz|paź|lis|gru)(?=$|[^\p{L}])/iu

test.describe('TC-AUD-11909: audit log action names and dates follow active interface language (#11909)', () => {
  test('renders actions saved in Polish and English in the active UI locale and formats dates in English under a Polish browser locale', async ({
    browser,
    request,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const plUpdatedTitle = `QA 11909 PL Updated ${stamp}`
    const enUpdatedTitle = `QA 11909 EN Updated ${stamp}`

    let productPlId: string | null = null
    let productEnId: string | null = null

    // Create a browser context configured with Polish browser locale (pl-PL) to mirror issue #11909
    const context = await browser.newContext({ locale: 'pl-PL' })
    const page = await context.newPage()

    try {
      productPlId = await createProductFixture(request, token, {
        title: `QA 11909 PL Initial ${stamp}`,
        sku: `QA-11909-PL-${stamp}`,
      })
      productEnId = await createProductFixture(request, token, {
        title: `QA 11909 EN Initial ${stamp}`,
        sku: `QA-11909-EN-${stamp}`,
      })

      // Update product 1 while locale cookie is Polish (saves Polish action_label into DB)
      const updatePl = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token,
        headers: { Cookie: 'locale=pl' },
        data: { id: productPlId, title: plUpdatedTitle },
      })
      expect(updatePl.status(), 'Polish-locale product update should return 200').toBe(200)

      // Update product 2 while locale cookie is English (saves English action_label into DB)
      const updateEn = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token,
        headers: { Cookie: 'locale=en' },
        data: { id: productEnId, title: enUpdatedTitle },
      })
      expect(updateEn.status(), 'English-locale product update should return 200').toBe(200)

      const baseUrl = process.env.BASE_URL?.trim() || 'http://localhost:3000'

      // 1. Open Audit Logs on English UI (with Polish pl-PL browser locale)
      await setAuthSessionCookies(page, token, { locale: 'en', baseUrl })
      await page.goto('/backend/audit-logs', { waitUntil: 'domcontentloaded' })

      const plSavedRowInEn = page.getByRole('row').filter({ hasText: plUpdatedTitle }).first()
      const enSavedRowInEn = page.getByRole('row').filter({ hasText: enUpdatedTitle }).first()
      await expect(plSavedRowInEn).toBeVisible({ timeout: 30_000 })
      await expect(enSavedRowInEn).toBeVisible({ timeout: 15_000 })

      // Both rows must show the English action name ("Update product"), not "Zaktualizuj produkt"
      await expect(plSavedRowInEn).toContainText('Update product')
      await expect(plSavedRowInEn).not.toContainText('Zaktualizuj produkt')
      await expect(enSavedRowInEn).toContainText('Update product')

      // Dates on English UI must use English month names and not fall back to Polish browser abbreviations
      const enRowText = await plSavedRowInEn.innerText()
      const currentEnShortMonth = new Intl.DateTimeFormat('en', { month: 'short' }).format(new Date())
      expect(enRowText, `English UI audit row should include English month "${currentEnShortMonth}": ${enRowText}`).toContain(
        currentEnShortMonth,
      )
      expect(enRowText, `English UI audit row should not show Polish month abbreviation: ${enRowText}`).not.toMatch(
        POLISH_MONTH_RE,
      )

      // 2. Switch UI language to Polish and verify BOTH rows now show "Zaktualizuj produkt"
      await setAuthSessionCookies(page, token, { locale: 'pl', baseUrl })
      await page.goto('/backend/audit-logs', { waitUntil: 'domcontentloaded' })

      const plSavedRowInPl = page.getByRole('row').filter({ hasText: plUpdatedTitle }).first()
      const enSavedRowInPl = page.getByRole('row').filter({ hasText: enUpdatedTitle }).first()
      await expect(plSavedRowInPl).toBeVisible({ timeout: 30_000 })
      await expect(enSavedRowInPl).toBeVisible({ timeout: 15_000 })

      await expect(plSavedRowInPl).toContainText('Zaktualizuj produkt')
      await expect(enSavedRowInPl).toContainText('Zaktualizuj produkt')
      await expect(enSavedRowInPl).not.toContainText('Update product')
    } finally {
      await context.close().catch(() => undefined)
      await deleteCatalogProductIfExists(request, token, productPlId)
      await deleteCatalogProductIfExists(request, token, productEnId)
    }
  })
})
