import { expect, test, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { pressKeyUntil, waitForCalendarLoaded } from './helpers/calendarFixtures'

async function expectDialogChromeInViewport(page: Page, dialog: Locator) {
  const viewport = page.viewportSize()!
  for (const control of [dialog.getByRole('button', { name: 'Close', exact: true }), dialog.getByRole('button', { name: 'Save event', exact: true })]) {
    const bounds = await control.boundingBox()
    expect(bounds).not.toBeNull()
    expect(bounds!.y).toBeGreaterThanOrEqual(0)
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height)
  }
  expect(await dialog.evaluate((element) => element.scrollTop)).toBe(0)
}

for (const viewport of [{ width: 1600, height: 950 }, { width: 390, height: 700 }]) {
  test(`TC-CAL-12418: rejected saves keep the editor usable at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await login(page, 'admin')
    await page.goto('/backend/calendar')
    await waitForCalendarLoaded(page)
    const dialog = page.getByRole('dialog', { name: 'New event', exact: true })
    await pressKeyUntil(page, 'n', async () => { await expect(dialog).toBeVisible({ timeout: 2_000 }) })
    const body = dialog.locator('[data-error-scroll-container]')
    const rejection = dialog.locator('[data-crud-form-error]')
    const saves: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/customers/interactions') saves.push(request.url())
    })

    for (const failure of ['title', 'customer']) {
      if (failure === 'customer') {
        await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Validation layout regression')
        await dialog.getByRole('group', { name: 'Event type' }).getByRole('button', { name: 'Email', exact: true }).click()
      }
      const message = failure === 'title' ? 'Title is required' : 'Select a person or company to link this event'
      for (const attempt of ['button', 'shortcut']) {
        if (attempt === 'button') await dialog.getByRole('button', { name: 'Save event', exact: true }).click()
        else await page.keyboard.press('Control+Enter')
        await expect(rejection).toContainText(message)
        await expect(rejection).toBeFocused()
        await expectDialogChromeInViewport(page, dialog)
        const overflow = await body.evaluate((element) => element.scrollHeight > element.clientHeight)
        if (overflow) {
          const scrollTop = await body.evaluate((element) => element.scrollTop)
          expect(scrollTop).toBeGreaterThan(0)
          await body.hover()
          await page.mouse.wheel(0, -400)
          await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeLessThan(scrollTop)
        }
        await expectDialogChromeInViewport(page, dialog)
      }
    }
    expect(saves).toEqual([])
  })
}
