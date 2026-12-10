import { expect, test, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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
 * clickable without scrolling back to the top — including when an expanded
 * `ProgressTopBar` with many running jobs would otherwise exceed a short viewport.
 */
export const integrationMeta = {
  dependsOnModules: ['catalog', 'progress'],
}

const PRODUCTS_API_BASE = '/api/catalog/products'
const TITLE_PLACEHOLDER = /summer sneaker/i

/**
 * With enterprise `record_locks` enabled (CI), a lock acquired before the
 * out-of-band bump snapshots the pre-bump action log, so the stale save is
 * refused by the record_locks "Conflict detected" dialog instead of the OSS
 * banner this spec measures. Holding the acquire until the bump has landed makes
 * the lock baseline include it, leaving the OSS `updated_at` floor as the only
 * conflict signal. Without record_locks the route never fires.
 */
async function holdRecordLockAcquireUntilReleased(page: Page): Promise<() => void> {
  let release: () => void = () => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/record_locks/acquire', async (route) => {
    await released
    await route.continue()
  })
  return release
}

test.describe('TC-UI-006: optimistic-lock conflict bar stays visible when scrolled down', () => {
  test('409 conflict triggered while scrolled down stays pinned below the sticky header with clickable Refresh', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    let productId: string | null = null
    let releaseRecordLockAcquire: () => void = () => undefined

    try {
      productId = await createProductFixture(page.request, token, {
        title: `QA Sticky Conflict ${stamp}`,
        sku: `QA-STICKY-11795-${stamp}`,
      })

      await login(page, 'admin')
      releaseRecordLockAcquire = await holdRecordLockAcquireUntilReleased(page)
      await page.goto(`/backend/catalog/products/${productId}`)

      const titleInput = page.getByPlaceholder(TITLE_PLACEHOLDER).first()
      await expect(titleInput).toBeVisible({ timeout: 15_000 })

      // Advance updated_at out-of-band so the loaded page holds a stale version.
      await bumpRecordViaApi(page.request, token, PRODUCTS_API_BASE, {
        id: productId,
        title: `QA Sticky Conflict bumped ${stamp}`,
      })
      releaseRecordLockAcquire()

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
      releaseRecordLockAcquire()
      await deleteCatalogProductIfExists(page.request, token, productId)
    }
  })

  test('expanded progress panel in a short viewport keeps conflict Refresh and Dismiss below header and above progress', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 600 })
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    let productId: string | null = null
    const progressJobIds: string[] = []
    let releaseRecordLockAcquire: () => void = () => undefined

    try {
      productId = await createProductFixture(page.request, token, {
        title: `QA Sticky Progress Conflict ${stamp}`,
        sku: `QA-STICKY-PROG-${stamp}`,
      })

      for (let i = 1; i <= 8; i += 1) {
        const jobRes = await apiRequest(page.request, 'POST', '/api/progress/jobs', {
          token,
          data: {
            jobType: `qa-sticky-progress-${stamp}-${i}`,
            name: `QA Sticky Progress Job #${i} (${stamp})`,
            totalCount: 100,
            cancellable: true,
          },
        })
        expect(jobRes.status(), `POST /api/progress/jobs #${i} should return 201`).toBe(201)
        const jobBody = (await jobRes.json()) as { id?: string }
        expect(jobBody.id).toBeTruthy()
        progressJobIds.push(jobBody.id as string)
      }

      await login(page, 'admin')
      releaseRecordLockAcquire = await holdRecordLockAcquireUntilReleased(page)
      await page.goto(`/backend/catalog/products/${productId}`)

      const titleInput = page.getByPlaceholder(TITLE_PLACEHOLDER).first()
      await expect(titleInput).toBeVisible({ timeout: 15_000 })

      const progressToggle = page
        .locator('[data-testid="appshell-sticky-top"] button')
        .filter({ hasText: /operations running/i })
        .first()
      await expect(progressToggle).toBeVisible({ timeout: 15_000 })

      await bumpRecordViaApi(page.request, token, PRODUCTS_API_BASE, {
        id: productId,
        title: `QA Sticky Progress Conflict bumped ${stamp}`,
      })
      releaseRecordLockAcquire()

      await fillControlledInput(titleInput, `QA Sticky Progress Conflict stale ${stamp}`)
      await page.evaluate(() => {
        window.scrollTo({ top: document.documentElement.scrollHeight })
      })
      const scrollBeforeSave = await page.evaluate(() => window.scrollY)
      expect(scrollBeforeSave).toBeGreaterThan(250)

      await progressToggle.click()
      const progressPanel = page.getByTestId('progress-top-bar-panel')
      await expect(progressPanel).toBeVisible({ timeout: 10_000 })

      const bottomSaveButton = page.getByRole('button', { name: /^save changes$/i }).last()
      await bottomSaveButton.click()

      const banner = page.getByTestId(CONFLICT_BANNER_TESTID)
      await expect(banner).toBeVisible({ timeout: 15_000 })
      await expect(banner).toHaveAttribute('data-placement', 'page')

      const layout = await page.evaluate((bannerTestId) => {
        const stickyEl = document.querySelector('[data-testid="appshell-sticky-top"]')
        const headerEl = document.querySelector('header')
        const bannerEl = document.querySelector(`[data-testid="${bannerTestId}"]`)
        const panelEl = document.querySelector('[data-testid="progress-top-bar-panel"]')
        if (!stickyEl || !headerEl || !bannerEl || !panelEl) return null
        const stickyRect = stickyEl.getBoundingClientRect()
        const headerRect = headerEl.getBoundingClientRect()
        const bannerRect = bannerEl.getBoundingClientRect()
        const panelRect = panelEl.getBoundingClientRect()
        return {
          viewportHeight: window.innerHeight,
          stickyTop: stickyRect.top,
          stickyBottom: stickyRect.bottom,
          headerTop: headerRect.top,
          headerBottom: headerRect.bottom,
          bannerTop: bannerRect.top,
          bannerBottom: bannerRect.bottom,
          panelTop: panelRect.top,
          panelBottom: panelRect.bottom,
          panelScrollable: panelEl.scrollHeight > panelEl.clientHeight,
        }
      }, CONFLICT_BANNER_TESTID)

      expect(layout).not.toBeNull()
      expect(layout!.stickyTop, 'sticky stack must stay pinned at top of viewport').toBeGreaterThanOrEqual(-1)
      expect(layout!.stickyBottom, 'sticky stack must not exceed short viewport height').toBeLessThanOrEqual(
        layout!.viewportHeight + 1,
      )
      expect(layout!.bannerTop, 'conflict banner must appear below header').toBeGreaterThanOrEqual(
        layout!.headerBottom - 1,
      )
      expect(layout!.bannerBottom, 'conflict banner must appear above progress panel').toBeLessThanOrEqual(
        layout!.panelTop + 1,
      )
      expect(layout!.panelScrollable, 'expanded progress panel with 8 jobs should scroll inside its bounded height').toBe(
        true,
      )

      for (const action of [
        banner.getByRole('button', { name: /refresh/i }),
        banner.getByRole('button', { name: /dismiss/i }),
      ]) {
        const hitTestable = await action.evaluate((button) => {
          const rect = button.getBoundingClientRect()
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          return hit !== null && button.contains(hit)
        })
        expect(hitTestable).toBe(true)
      }

      await banner.getByRole('button', { name: /refresh/i }).click()
      await expect(page.getByTestId(CONFLICT_BANNER_TESTID)).toHaveCount(0, { timeout: 15_000 })
    } finally {
      releaseRecordLockAcquire()
      for (const jobId of progressJobIds) {
        await apiRequest(page.request, 'DELETE', `/api/progress/jobs/${jobId}`, { token }).catch(() => undefined)
      }
      await deleteCatalogProductIfExists(page.request, token, productId)
    }
  })
})
