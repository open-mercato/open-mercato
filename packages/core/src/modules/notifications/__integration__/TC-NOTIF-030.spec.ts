import { expect, type Locator } from '@playwright/test'
import { notificationMessages, openKeyboardNotification, openNotificationPanel, test } from './helpers/keyboardFixtures'

export const integrationMeta = { dependsOnModules: ['dashboards'] }

async function expectWithinViewport(control: Locator, width: number) {
  await expect(control).toBeVisible({ timeout: 5_000 })
  await expect.poll(async () => {
    const bounds = await control.boundingBox()
    return bounds !== null && bounds.x >= 0 && bounds.x + bounds.width <= width
  }, { timeout: 5_000 }).toBe(true)
  const bounds = await control.boundingBox()
  expect(bounds).not.toBeNull()
  expect(bounds!.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
  expect(await control.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
}

test.describe('TC-NOTIF-030: translated notification header controls fit the viewport', () => {
  for (const locale of ['en', 'pl'] as const) {
    test(`${locale} keeps mark all read and Close reachable, including while pending`, async ({ page, keyboardFixture }) => {
      await page.setViewportSize({ width: 375, height: 812 })
      await openKeyboardNotification(page, keyboardFixture, locale)
      const messages = notificationMessages[locale]
      const panel = page.getByRole('dialog', { name: messages['notifications.title'], exact: true })
      const markAll = panel.getByRole('button', { name: messages['notifications.markAllRead'], exact: true })
      const close = panel.getByRole('button', { name: messages['notifications.close'], exact: true })

      for (const width of [320, 375, 1280]) {
        await page.setViewportSize({ width, height: 812 })
        await expectWithinViewport(markAll, width)
        await expectWithinViewport(close, width)
      }

      await page.setViewportSize({ width: 375, height: 812 })
      await close.click()
      await expect(panel).toBeHidden({ timeout: 5_000 })
      await openNotificationPanel(page, keyboardFixture, locale)

      let releaseMutation = () => {}
      const mutationGate = new Promise<void>((resolve) => { releaseMutation = resolve })
      await page.route('**/api/notifications/mark-all-read', async (route) => {
        await mutationGate
        if (!page.isClosed()) await route.continue().catch(() => {})
      })
      try {
        const mutationResponse = page.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/notifications/mark-all-read' && response.request().method() === 'PUT',
        { timeout: 10_000 })
        await markAll.click()
        await expect(markAll).toBeDisabled({ timeout: 5_000 })
        await expectWithinViewport(markAll, 375)
        await expectWithinViewport(close, 375)
        await test.info().attach(`${locale}-pending-header`, { body: await page.screenshot(), contentType: 'image/png' })
        releaseMutation()
        expect((await mutationResponse).status()).toBe(200)
        await expect(markAll).toBeHidden({ timeout: 5_000 })
        expect((await keyboardFixture.read()).status).toBe('read')
      } finally {
        releaseMutation()
        await page.unroute('**/api/notifications/mark-all-read').catch(() => {})
      }

      const reloadedCount = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/notifications/unread-count' && response.request().method() === 'GET',
      { timeout: 10_000 })
      await page.reload({ waitUntil: 'domcontentloaded' })
      const countResponse = await reloadedCount
      expect(countResponse.ok()).toBe(true)
      expect(await countResponse.json()).toMatchObject({ unreadCount: 0 })
      await expect(page.getByRole('button', { name: messages['notifications.title'], exact: true })).toBeVisible({ timeout: 10_000 })
    })
  }
})
