import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { ensureEnglishLocale } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms'],
}

const ASNS_PATH = '/api/wms/asns'
const SLOW_FILTER_MS = 1_500

/**
 * TC-WMS-040 (#11465): picking a filter while the 1 s search debounce is still pending
 * must not unmount the ASN table and throw the typed search away.
 */
test('TC-WMS-040: an ASN status filter picked during the search debounce keeps the typed search', async ({ page }) => {
  test.setTimeout(120_000)
  const term = `QA11465-${Date.now()}`
  const listRequests: URLSearchParams[] = []

  page.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.pathname === ASNS_PATH) listRequests.push(url.searchParams)
  })
  await page.route(`**${ASNS_PATH}?*`, async (route) => {
    const params = new URL(route.request().url()).searchParams
    if (params.get('status') === 'draft' && !params.has('search')) {
      await new Promise((resolve) => setTimeout(resolve, SLOW_FILTER_MS))
    }
    await route.continue()
  })

  await ensureEnglishLocale(page)
  await login(page, 'admin')
  await page.goto('/backend/wms/asns')
  const searchInput = page.getByPlaceholder('Search ASNs')
  await expect(searchInput).toBeVisible({ timeout: 30_000 })

  await searchInput.fill(term)
  await page.getByTestId('asn-status-filter').click()
  await page.getByRole('option', { name: 'Draft', exact: true }).click()

  await expect
    .poll(() => listRequests.some((params) => params.get('search') === term && params.get('status') === 'draft'), {
      timeout: 15_000,
    })
    .toBe(true)
  await expect(searchInput).toHaveValue(term)
  await expect(page).toHaveURL(/status=draft/)
})
