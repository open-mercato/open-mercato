import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

/**
 * TC-DBUSAGE-002: Browser UI flows for Settings → System → Database Usage
 */
test.describe('TC-DBUSAGE-002: Database Usage browser UI', () => {
  test.describe.configure({ timeout: 90_000 })
  test.use({ locale: 'en-US' })

  test('renders treemap and table, switches metric, filters, drills down, and restores focus on drawer close', async ({
    page,
  }) => {
    await login(page, 'superadmin')
    await page.goto('/backend/config/database-usage', { waitUntil: 'domcontentloaded' })

    await expect(page.getByRole('heading', { name: 'Database Usage' })).toBeVisible()
    await expect(page.getByText('Installation-wide')).toBeVisible()
    await expect(page.getByText('PostgreSQL database size')).toBeVisible()
    await expect(page.getByText('Tracked module bytes')).toBeVisible()
    await expect(page.getByText('Tracked estimated records')).toBeVisible()

    // Switch metric from Disk size to Estimated records
    const recordsButton = page.getByRole('button', { name: 'Estimated records' })
    await recordsButton.click()
    await expect(recordsButton).toHaveAttribute('aria-pressed', 'true')

    // Filter by search and open the Access Log entity detail drawer via table trigger
    const searchInput = page.getByLabel('Search entities or tables')
    await searchInput.fill('access_logs')
    const trigger = page.locator('[data-entity-row-trigger]', { hasText: 'Access Log' }).first()
    await expect(trigger).toBeVisible()
    await trigger.click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Storage breakdown')).toBeVisible()
    await expect(dialog.getByText('Retention & cleanup policy')).toBeVisible()

    // Escape closes drawer and restores focus to triggering button
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(trigger).toBeFocused()

    // Clear filters and verify narrow viewport layout
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByRole('heading', { name: 'Database Usage' })).toBeVisible()
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
    )
    expect(hasOverflow).toBe(false)
  })

  test('hides the old ranking when switching metrics fails and retries the selected metric', async ({ page }) => {
    await login(page, 'superadmin')
    await page.goto('/backend/config/database-usage', { waitUntil: 'domcontentloaded' })
    const records = page.getByRole('button', { name: 'Estimated records' })
    const totals = page.getByText('Tracked module bytes')
    await expect(totals).toBeVisible()
    const recordsUrl = '**/api/database_usage/overview?metric=records&*'
    await page.route(recordsUrl, (route) => route.fulfill({ status: 503, json: {} }))
    await records.click()
    const retry = page.getByRole('button', { name: 'Retry', exact: true })
    await expect(retry).toBeVisible()
    await expect(totals).toBeHidden()
    await expect(page.getByLabel('Search entities or tables')).toBeHidden()
    await page.unroute(recordsUrl)
    await retry.click()
    await expect(records).toHaveAttribute('aria-pressed', 'true')
    await expect(totals).toBeVisible()
  })

  test('reloads the selected metric when a pending refresh finishes', async ({ page }) => {
    await login(page, 'superadmin')
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    await page.route('**/api/database_usage/refresh', async (route) => {
      await refreshGate
      await route.fulfill({ json: { freshness: 'fresh' } })
    })

    try {
      await page.goto('/backend/config/database-usage', { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Tracked module bytes')).toBeVisible()

      const started = page.waitForRequest('**/api/database_usage/refresh')
      await page.getByRole('button', { name: 'Refresh snapshot' }).click()
      await started

      const metricChanged = page.waitForResponse('**/api/database_usage/overview?metric=records&*')
      await page.getByRole('button', { name: 'Estimated records' }).click()
      await metricChanged

      const reloaded = page.waitForRequest('**/api/database_usage/overview?*')
      releaseRefresh()
      const request = await reloaded
      expect(new URL(request.url()).searchParams.get('metric')).toBe('records')
    } finally {
      releaseRefresh()
    }
  })

  test('denies tenant admin direct navigation to Database Usage', async ({ page }) => {
    await login(page, 'admin')
    await page.goto('/backend/config/database-usage', { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('PostgreSQL database size')).toHaveCount(0)
  })

  test('formats percentages using the selected application locale', async ({ page, baseURL }) => {
    await login(page, 'superadmin')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL('/', baseURL).href }])
    await page.goto('/backend/config/database-usage', { waitUntil: 'domcontentloaded' })

    await expect(page.getByText('Rozmiar bazy PostgreSQL')).toBeVisible()
    await expect(page.getByRole('table').getByText(/^\d+,\d{1,2}%$/).first()).toBeVisible()
  })
})
