import { expect, test, type Page } from '@playwright/test'

/**
 * TC-UMES-014: Cookie notice pill and settings panel
 */
test.describe('TC-UMES-014: Cookie notice pill and settings panel', () => {
  test.describe.configure({ timeout: 60_000 })
  test.use({ locale: 'en-US' })

  test.skip(process.env.OM_INTEGRATION_TEST === 'true', 'Notice bars are suppressed in ephemeral integration mode')

  const noticeCookieName = 'om_cookie_notice_ack'

  async function openLogin(page: Page) {
    await page.goto('/login', { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible', timeout: 15_000 })
  }

  async function readNoticeCookie(page: Page) {
    const cookies = await page.context().cookies()
    return cookies.find((cookie) => cookie.name === noticeCookieName)?.value ?? null
  }

  test('settings panel opens and closes by keyboard and shows the locked essential category', async ({ page }) => {
    await openLogin(page)

    const notice = page.getByRole('region', { name: 'Cookie settings' })
    await expect(notice).toBeVisible()

    const settingsButton = notice.getByRole('button', { name: 'Cookie settings' })
    await settingsButton.focus()
    await page.keyboard.press('Enter')

    const panel = page.getByRole('dialog', { name: 'Cookie settings' })
    await expect(panel).toBeVisible()
    const essential = panel.getByRole('switch', { name: 'Essential' })
    await expect(essential).toBeVisible()
    await expect(essential).toBeChecked()
    await expect(essential).toBeDisabled()

    await page.keyboard.press('Escape')
    await expect(essential).toBeHidden()
    await expect(settingsButton).toBeFocused()
    await expect(notice).toBeVisible()
    expect(await readNoticeCookie(page)).toBeNull()
  })

  test('privacy link in the settings panel leads to the privacy page', async ({ page }) => {
    await openLogin(page)

    await page.getByRole('region', { name: 'Cookie settings' }).getByRole('button', { name: 'Cookie settings' }).click()
    await page.getByRole('dialog', { name: 'Cookie settings' }).getByRole('link', { name: 'Privacy' }).click()

    await expect(page).toHaveURL(/\/privacy$/)
  })

  test('accepting stores the acknowledgement and keeps the notice hidden after reload', async ({ page }) => {
    await openLogin(page)

    const notice = page.getByRole('region', { name: 'Cookie settings' })
    await notice.getByRole('button', { name: 'Accept cookies' }).click()

    await expect(notice).toHaveCount(0)
    expect(await readNoticeCookie(page)).toBe('ack')

    await openLogin(page)
    await expect(notice).toHaveCount(0)
  })

  test('dismissing stores the dismissal and keeps the notice hidden after reload', async ({ page }) => {
    await openLogin(page)

    const notice = page.getByRole('region', { name: 'Cookie settings' })
    await notice.getByRole('button', { name: 'Dismiss', exact: true }).click()

    await expect(notice).toHaveCount(0)
    expect(await readNoticeCookie(page)).toBe('dismissed')

    await openLogin(page)
    await expect(notice).toHaveCount(0)
  })
})
