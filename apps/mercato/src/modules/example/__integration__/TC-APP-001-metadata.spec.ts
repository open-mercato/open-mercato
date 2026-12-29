import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

function resolveBaseUrl(baseURL?: string): string {
  return baseURL || process.env.BASE_URL || 'http://localhost:3000'
}

async function setGermanLocale(page: Page, baseURL?: string) {
  await page.context().addCookies([
    {
      name: 'locale',
      value: 'de',
      url: resolveBaseUrl(baseURL),
      sameSite: 'Lax',
    },
  ])
}

test.describe('TC-APP-001: App metadata', () => {
  test('home page exposes localized app metadata', async ({ page, baseURL }) => {
    await setGermanLocale(page, baseURL)
    await page.goto('/', { waitUntil: 'domcontentloaded' })

    await expect(page.locator('html')).toHaveAttribute('lang', 'de')
    await expect(page.locator('meta[name="description"]')).toHaveAttribute(
      'content',
      'KI-unterstützte, modulare ERP-Basis für Produkt- und Dienstleistungsunternehmen',
    )
  })

  test('public frontend module pages apply their generateMetadata title', async ({ page, baseURL }) => {
    await setGermanLocale(page, baseURL)
    await page.goto('/blog/1', { waitUntil: 'domcontentloaded' })

    await expect(page).toHaveTitle('Überschriebener Blogbeitrag')
  })

  test('backend pages resolve translated and direct titles', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(token)
    const cookieUrl = resolveBaseUrl(baseURL)
    await page.context().addCookies([
      { name: 'auth_token', value: token, url: cookieUrl, sameSite: 'Lax' },
      { name: 'om_selected_tenant', value: tenantId, url: cookieUrl, sameSite: 'Lax' },
      { name: 'om_selected_org', value: organizationId, url: cookieUrl, sameSite: 'Lax' },
      { name: 'locale', value: 'de', url: cookieUrl, sameSite: 'Lax' },
    ])
    await acknowledgeGlobalNotices(page)

    await page.goto('/backend/example', { waitUntil: 'domcontentloaded' })
    await expect(page).toHaveTitle('Beispiel-Admin')

    await page.goto('/backend/products', { waitUntil: 'domcontentloaded' })
    await expect(page).toHaveTitle('Products')
  })
})
