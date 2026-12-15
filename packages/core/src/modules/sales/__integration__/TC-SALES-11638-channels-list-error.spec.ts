import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

for (const width of [390, 1280]) {
  test(`Sales Channels recovers from a failed list read at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 })
    await login(page, 'superadmin')
    const channel = { id: '7dd35a7a-1e79-447a-b994-000000000001', name: 'Synthetic channel' }
    let unavailable = true
    await page.route('**/api/sales/channels?**', (route) => route.fulfill(unavailable
      ? { status: 503, json: { error: 'Synthetic outage' } }
      : { json: { items: [channel], total: 1, totalPages: 1 } }))
    await page.goto('/backend/sales/channels')
    const main = page.getByRole('main')
    const table = main.getByRole('table').first()
    await expect(table.getByRole('alert')).toHaveText('Failed to load channels.')
    await expect(table.getByText('No channels yet.', { exact: true })).toHaveCount(0)
    unavailable = false
    await main.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(table.getByText('Synthetic channel', { exact: true }).first()).toBeVisible()
    await expect(table.getByRole('alert')).toHaveCount(0)
  })
}
