import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  bumpRecordViaApi,
  CONFLICT_BANNER_TESTID,
} from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'

/**
 * TC-UI-006 (browser UI) — issue #11795.
 *
 * Triggering a 409 optimistic-lock conflict while scrolled down on a long
 * backend page must keep the inline (`data-placement="page"`) conflict banner
 * visible in the viewport directly below `<header>`, with its Refresh action
 * clickable without scrolling back to the top.
 */
export const integrationMeta = {
  dependsOnModules: ['catalog'],
}

const PRODUCTS_API_BASE = '/api/catalog/products'
const TITLE_PLACEHOLDER = /summer sneaker/i

test.describe('TC-UI-006: optimistic-lock conflict bar stays visible when scrolled down', () => {
  test('409 conflict triggered while scrolled down stays pinned below the sticky header with clickable Refresh', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    let productId: string | null = null

    try {
      productId = await createProductFixture(page.request, token, {
        title: `QA Sticky Conflict ${stamp}`,
        sku: `QA-STICKY-11795-${stamp}`,
      })

      await login(page, 'admin')
      await page.goto(`/backend/catalog/products/${productId}`)

      const titleInput = page.getByPlaceholder(TITLE_PLACEHOLDER).first()
      await expect(titleInput).toBeVisible({ timeout: 15_000 })

      // Advance updated_at out-of-band so the loaded page holds a stale version.
      await bumpRecordViaApi(page.request, token, PRODUCTS_API_BASE, {
        id: productId,
        title: `QA Sticky Conflict bumped ${stamp}`,
      })

      // Edit the title, then scroll down to the bottom save button so the top
      // of `<main>` is well above the viewport.
      await fillControlledInput(titleInput, `QA Sticky Conflict stale ${stamp}`)
      const bottomSaveButton = page.getByRole('button', { name: /^save changes$/i }).last()
      await bottomSaveButton.scrollIntoViewIfNeeded()
      await page.evaluate(() => {
        window.scrollTo({ top: document.documentElement.scrollHeight })
      })

      const scrollBeforeSave = await page.evaluate(() => window.scrollY)
      expect(scrollBeforeSave, 'page should be scrolled well past the top before saving').toBeGreaterThan(250)

      await bottomSaveButton.click()

      const banner = page.getByTestId(CONFLICT_BANNER_TESTID)
      await expect(banner).toBeVisible({ timeout: 15_000 })
      await expect(banner).toHaveAttribute('data-placement', 'page')

      // Verify the page stayed scrolled down and the banner is in the viewport
      // cleanly below the sticky header (never off-screen and never overlapping header).
      const layout = await page.evaluate((bannerTestId) => {
        const headerEl = document.querySelector('header')
        const bannerEl = document.querySelector(`[data-testid="${bannerTestId}"]`)
        if (!headerEl || !bannerEl) return null
        const headerRect = headerEl.getBoundingClientRect()
        const bannerRect = bannerEl.getBoundingClientRect()
        return {
          scrollY: window.scrollY,
          viewportHeight: window.innerHeight,
          headerTop: headerRect.top,
          headerBottom: headerRect.bottom,
          bannerTop: bannerRect.top,
          bannerBottom: bannerRect.bottom,
          bannerHeight: bannerRect.height,
        }
      }, CONFLICT_BANNER_TESTID)

      expect(layout).not.toBeNull()
      expect(layout!.scrollY, 'page should remain scrolled down without a scrollTo workaround').toBeGreaterThan(250)
      expect(layout!.bannerHeight).toBeGreaterThan(0)
      expect(layout!.bannerTop, 'conflict banner must sit below the sticky header').toBeGreaterThanOrEqual(
        layout!.headerBottom - 1,
      )
      expect(layout!.bannerBottom, 'conflict banner must fit inside the viewport').toBeLessThanOrEqual(
        layout!.viewportHeight,
      )

      // Confirm Refresh is hit-testable at its current viewport coordinates without scrolling.
      const refreshButton = banner.getByRole('button', { name: /refresh/i })
      const refreshIsHitTestable = await refreshButton.evaluate((button) => {
        const rect = button.getBoundingClientRect()
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        return hit !== null && button.contains(hit)
      })
      expect(refreshIsHitTestable, 'Refresh button must be clickable without scrolling').toBe(true)

      await refreshButton.click()
      await expect(page.getByTestId(CONFLICT_BANNER_TESTID)).toHaveCount(0, { timeout: 15_000 })
    } finally {
      await deleteCatalogProductIfExists(page.request, token, productId)
    }
  })
})
