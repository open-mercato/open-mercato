import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-AUTH-EMBEDDED-001: Embedded layout mode for hosted backoffice sessions
 *
 * Verifies:
 * 1. `?embed=1` switches the backend shell to the embedded layout for the browser session:
 *    the sidebar is hidden while page content stays visible, and the mode survives navigation.
 * 2. `?embed=0` restores the full layout.
 */
test.describe('TC-AUTH-EMBEDDED-001: embedded layout mode', () => {
  test('toggles the embedded layout per browser session', async ({ page }) => {
    test.setTimeout(90_000)
    await login(page, 'admin')

    await page.goto('/backend?embed=1', { waitUntil: 'domcontentloaded' })
    const shell = page.getByTestId('appshell-root')
    await expect(shell).toHaveAttribute('data-embedded', 'true')
    await expect(page.locator('#main-content')).toBeVisible()
    const shellAsides = await shell.evaluate((root) =>
      Array.from(root.querySelectorAll('aside')).filter((aside) => !aside.closest('#main-content')).length,
    )
    expect(shellAsides).toBe(0)

    await page.goto('/backend/customers/people', { waitUntil: 'domcontentloaded' })
    await expect(shell).toHaveAttribute('data-embedded', 'true')

    await page.goto('/backend?embed=0', { waitUntil: 'domcontentloaded' })
    await expect(shell).not.toHaveAttribute('data-embedded', 'true')
    const embeddedCookie = (await page.context().cookies()).find((cookie) => cookie.name === 'om_embedded')
    expect(embeddedCookie?.value ?? '').toBe('')
  })
})
