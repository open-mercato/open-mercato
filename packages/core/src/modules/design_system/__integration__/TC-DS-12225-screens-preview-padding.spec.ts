import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-DS-12225: Design system screens overview cards have inner frame padding (#12225).
 *
 * On `/backend/design-system?family=screens`, each preview card's `[data-slot="screen-frame"]`
 * must inherit the stage surface (no opaque `bg-background` slab flush with the content) and
 * sit inset inside its padded stage wrapper (`p-4`) in both light and dark modes.
 */
test.describe('TC-DS-12225: design system screens overview preview padding', () => {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`keeps screen preview content inset from the frame edges in ${colorScheme} mode`, async ({
      browser,
    }, testInfo) => {
      test.slow()
      const context = await browser.newContext({
        colorScheme,
        viewport: { width: 1440, height: 900 },
      })
      const page = await context.newPage()

      try {
        await login(page, 'admin')
        await page.goto('/backend/design-system?family=screens', { waitUntil: 'domcontentloaded' })

        const frames = page.locator('[data-slot="screen-frame"]')
        await expect(frames.first()).toBeVisible({ timeout: 30_000 })
        await expect
          .poll(() => frames.count(), {
            message: 'all five screen overview cards render ScreenFrame',
            timeout: 15_000,
          })
          .toBeGreaterThanOrEqual(5)
        const count = await frames.count()

        for (let i = 0; i < count; i += 1) {
          const frame = frames.nth(i)
          const metrics = await frame.evaluate((el) => {
            const frameRect = el.getBoundingClientRect()
            const stage = el.parentElement
            const stageRect = stage ? stage.getBoundingClientRect() : null
            const bg = getComputedStyle(el).backgroundColor
            return {
              bg,
              leftInset: stageRect ? frameRect.left - stageRect.left : 0,
              rightInset: stageRect ? stageRect.right - frameRect.right : 0,
              topInset: stageRect ? frameRect.top - stageRect.top : 0,
              bottomInset: stageRect ? stageRect.bottom - frameRect.bottom : 0,
            }
          })

          expect(metrics.bg, `screen frame #${i} must stay transparent on the stage`).toBe('rgba(0, 0, 0, 0)')
          expect(metrics.leftInset, `screen frame #${i} has left inner padding`).toBeGreaterThanOrEqual(12)
          expect(metrics.rightInset, `screen frame #${i} has right inner padding`).toBeGreaterThanOrEqual(12)
          expect(metrics.topInset, `screen frame #${i} has top inner padding`).toBeGreaterThanOrEqual(12)
          expect(metrics.bottomInset, `screen frame #${i} has bottom inner padding`).toBeGreaterThanOrEqual(12)
        }

        await testInfo.attach(`screens-overview-${colorScheme}`, {
          body: await page.screenshot(),
          contentType: 'image/png',
        })
      } finally {
        await context.close()
      }
    })
  }
})
