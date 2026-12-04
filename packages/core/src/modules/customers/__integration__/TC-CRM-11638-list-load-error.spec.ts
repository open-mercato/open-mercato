import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

for (const list of ['people', 'companies']) {
  for (const width of [390, 1280]) {
    test(`TC-CRM-11638: ${list} distinguishes an unavailable list from an empty list at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 850 })
      await login(page, 'admin')
      let unavailable = true
      await page.route(`**/api/customers/${list}?**`, (route) => route.fulfill({
        status: unavailable ? 503 : 200,
        json: unavailable ? { error: 'Synthetic failure' } : { items: [], total: 0, totalPages: 1 },
      }))
      await page.goto(`/backend/customers/${list}`)
      const table = page.getByRole('main').getByRole('table').first()
      const error = table.getByText(`Unable to load ${list} list`)
      await expect(error).toBeVisible()
      const empty = table.getByText(`No ${list} yet`, { exact: true })
      await expect(empty).toHaveCount(0)
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await testInfo.attach(`${list}-unavailable-${width}`, {
          body: await page.screenshot({ animations: 'disabled' }),
          contentType: 'image/png',
        })
      }
      unavailable = false
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect(empty).toBeVisible()
      await expect(error).toHaveCount(0)
    })
  }
}
