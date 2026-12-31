import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-SALES-11808: Settings > Sales shows Polish page title & breadcrumb ("Sprzedaż")
 * and German DataTable saved views selector shows "Alle Ansichten" / "— Keine Ansicht —"
 * (#11808 items 4 & 6).
 */
test.describe('TC-SALES-11808: Polish Sales settings title and German DataTable views selector', () => {
  test('renders Polish title and breadcrumb on /backend/config/sales', async ({
    page,
    request,
    baseURL,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale: 'pl' })
    await page.goto('/backend/config/sales', { waitUntil: 'domcontentloaded' })

    await expect.poll(async () => page.title()).toContain('Sprzedaż')
    expect(await page.title()).not.toContain('Sales')

    const breadcrumb = page.locator('nav[aria-label="Breadcrumb"], header').first()
    await expect(breadcrumb).toContainText('Sprzedaż')
  })

  test('renders German saved views selector on /backend/sales/orders', async ({
    page,
    request,
    baseURL,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale: 'de' })
    await page.goto('/backend/sales/orders', { waitUntil: 'domcontentloaded' })

    const viewsSidebarButton = page.getByTestId('data-table-open-views-sidebar')
    await expect(viewsSidebarButton).toBeVisible()

    const allViewsButton = page.getByRole('button', { name: 'Alle Ansichten', exact: true })
    await expect(allViewsButton).toBeVisible()
    await expect(page.getByRole('button', { name: 'All views', exact: true })).toHaveCount(0)

    await allViewsButton.click()
    await expect(page.getByRole('button', { name: '— Keine Ansicht —', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '— No view —', exact: true })).toHaveCount(0)
  })
})
