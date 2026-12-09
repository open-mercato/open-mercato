import { test, expect } from '@playwright/test'

/**
 * TC-UI-8792: real-browser coverage for the `FrontendLayout` footer
 * `empty:hidden` collapse (#8412, follow-up #8792), exercised through the
 * real `AuthFooter` consumer across viewport, color-scheme and locale.
 *
 * `Layout.test.tsx` already proves in JSDOM that the wrapper div collapses
 * when its `footer` prop renders nothing. `AuthFooter` (`packages/ui/src/frontend/AuthFooter.tsx`)
 * renders content only on `/onboarding*` and null everywhere else, so `/privacy`
 * and `/login` are both real "empty targets" for this wrapper. The login page
 * carries its own legal links and language switcher inside the form column, so
 * the whole screen fits the viewport without a footer bar.
 */
const WRAPPER_SELECTOR = 'div.min-h-svh.flex.flex-col > div.border-t'
const LEGAL_LINKS_SELECTOR = '[data-testid="login-legal-links"]'

async function expectLoginFitsViewport(page: import('@playwright/test').Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
  expect(overflow, 'the login page must not need scrolling to reach its legal links').toBeLessThanOrEqual(0)
}

test.describe('TC-UI-8792: auth footer wrapper collapses and /login keeps its legal links, in a real browser', () => {
  test('collapses on a non-login frontend page and on /login, which renders its own links', async ({ page }) => {
    test.setTimeout(60_000)

    await page.goto('/privacy', { waitUntil: 'domcontentloaded' })
    const emptyWrapper = page.locator(WRAPPER_SELECTOR)
    await expect(emptyWrapper).toHaveCount(1)
    await expect(emptyWrapper).toBeHidden()
    expect(
      await emptyWrapper.boundingBox(),
      'AuthFooter renders null off /onboarding, so the wrapper must compute to zero size',
    ).toBeNull()

    await page.setViewportSize({ width: 1280, height: 720 })
    await page.goto('/login', { waitUntil: 'domcontentloaded' })
    await expect(page.locator(WRAPPER_SELECTOR)).toBeHidden()
    const legalLinks = page.locator(LEGAL_LINKS_SELECTOR)
    await expect(legalLinks.getByRole('link', { name: /terms/i })).toBeVisible()
    await expect(legalLinks.getByRole('link', { name: /privacy/i })).toBeVisible()
    await expectLoginFitsViewport(page)
  })

  test('keeps the legal links visible on /login at a mobile viewport and in dark color scheme', async ({ page }) => {
    test.setTimeout(60_000)

    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.goto('/login', { waitUntil: 'domcontentloaded' })

    const legalLinks = page.locator(LEGAL_LINKS_SELECTOR)
    await expect(legalLinks).toBeVisible()
    await expect(legalLinks.getByRole('link', { name: /terms/i })).toBeVisible()
  })

  test('keeps the legal links visible on /login once the locale is switched to Polish', async ({ page }) => {
    test.setTimeout(60_000)

    // `page.request` shares the page's own cookie jar, so the `locale`
    // cookie this sets is already active for the next `page.goto`.
    const localeResponse = await page.request.post('/api/auth/locale', { data: { locale: 'pl' } })
    if (localeResponse.status() === 409) {
      // OM_FORCE_LOCALE pins the app locale for this environment — switching
      // is a documented no-op, not a defect. Nothing to disclose beyond this.
      test.skip(true, 'Locale is pinned via OM_FORCE_LOCALE in this environment; locale switching is disabled')
      return
    }
    expect(localeResponse.ok(), `POST /api/auth/locale should accept "pl": ${localeResponse.status()}`).toBeTruthy()

    try {
      await page.goto('/login', { waitUntil: 'domcontentloaded' })

      const legalLinks = page.locator(LEGAL_LINKS_SELECTOR)
      await expect(legalLinks).toBeVisible()
      const box = await legalLinks.boundingBox()
      expect(box, 'the legal links must still compute a real size under the Polish locale').not.toBeNull()
      expect(box!.height).toBeGreaterThan(0)
    } finally {
      await page.request.post('/api/auth/locale', { data: { locale: 'en' } })
    }
  })
})
