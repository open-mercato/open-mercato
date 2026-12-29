import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

test('TC-UI-008: opening notifications dismisses the organization switcher', async ({ page }) => {
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  await login(page, 'admin')
  const header = page.locator('header')
  const switcher = header.locator('button[aria-label^="Organization:"], button[aria-label^="Organizacja:"]')
  const notifications = header.locator('button').filter({ has: page.locator('svg.lucide-bell') })
  await expect(notifications).toBeVisible()
  await switcher.click()
  await expect(switcher).toHaveAttribute('aria-expanded', 'true')
  await notifications.click()
  await expect(page.getByRole('tab', { name: /Unread|Nieprzeczytane/i })).toBeVisible()
  await expect(switcher).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('[role="dialog"]:visible')).toHaveCount(1)
})
