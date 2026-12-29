import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

for (const { list, width } of [{ list: 'organizations', width: 390 }, { list: 'tenants', width: 1280 }]) {
  test(`TC-DIR-11638: ${list} shows the failed read and recovers after reloading`, async ({ page }) => {
    test.setTimeout(60_000)
    await page.setViewportSize({ width, height: 850 })
    await login(page, 'superadmin')
    let unavailable = true
    await page.route(`**/api/directory/${list}?**`, (route) => route.fulfill({
      status: unavailable ? 503 : 200,
      json: unavailable ? { error: 'Synthetic outage' } : { items: [], total: 0, totalPages: 1 },
    }))
    await page.goto(`/backend/directory/${list}`)
    const table = page.getByRole('main').getByRole('table').first()
    const alert = table.getByRole('alert')
    const empty = table.getByText(new RegExp(`^No ${list} yet$`, 'i'))
    await expect(alert).toHaveText(`Failed to load ${list}`)
    await expect(empty).toHaveCount(0)

    unavailable = false
    await page.reload()
    await expect(empty).toBeVisible()
    await expect(alert).toHaveCount(0)
  })
}
