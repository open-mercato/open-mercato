import { randomUUID } from 'node:crypto'
import { expect, test as base } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken, postForm } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  bumpRecordViaApi,
  CONFLICT_BANNER_TESTID,
  expectConflictBody,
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
  dependsOnModules: ['auth', 'directory', 'catalog', 'progress'],
}

const PRODUCTS_API_BASE = '/api/catalog/products'
const TITLE_PLACEHOLDER = /summer sneaker/i

const test = base.extend<{ editorToken: string }>({
  editorToken: async ({ page }, provideFixture) => {
    const administratorToken = await getAuthToken(page.request, 'admin')
    const scope = getTokenContext(administratorToken)
    const fixtureId = randomUUID()
    const credentials = { email: `qa-sticky-conflict-${fixtureId}@example.com`, password: `Test-${fixtureId}!` }
    let roleId: string | null = null
    let userId: string | null = null

    try {
      roleId = await createRoleFixture(page.request, administratorToken, {
        name: `qa-sticky-conflict-${fixtureId}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(page.request, administratorToken, {
        roleId,
        features: ['catalog.products.view', 'catalog.products.manage', 'progress.*'],
        organizations: [scope.organizationId],
      })
      userId = await createUserFixture(page.request, administratorToken, {
        ...credentials,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      const response = await postForm(page.request, '/api/auth/login', credentials)
      expect(response.status(), 'isolated OSS editor login should succeed').toBe(200)
      const body = await readJsonSafe<{ token?: string }>(response)
      expect(body?.token).toBeTruthy()
      const url = new URL(response.url()).origin
      await page.context().addCookies([
        { name: 'locale', value: 'en', url, sameSite: 'Lax' },
        { name: 'om_selected_tenant', value: scope.tenantId, url, sameSite: 'Lax' },
        { name: 'om_selected_org', value: scope.organizationId, url, sameSite: 'Lax' },
      ])
      await acknowledgeGlobalNotices(page)
      await provideFixture(body!.token!)
    } finally {
      await deleteUserIfExists(page.request, administratorToken, userId)
      await deleteRoleIfExists(page.request, administratorToken, roleId)
    }
  },
})

test.describe('TC-UI-006: optimistic-lock conflict bar stays visible when scrolled down', () => {
  test('409 conflict triggered while scrolled down stays pinned below the sticky header with clickable Refresh', async ({
    page, editorToken,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    const token = editorToken
    const stamp = Date.now()
    let productId: string | null = null

    try {
      productId = await createProductFixture(page.request, token, {
        title: `QA Sticky Conflict ${stamp}`,
        sku: `QA-STICKY-11795-${stamp}`,
      })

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

      const staleSave = page.waitForResponse((response) =>
        new URL(response.url()).pathname === PRODUCTS_API_BASE && response.request().method() === 'PUT',
      )
      await bottomSaveButton.click()
      await expectConflictBody(await staleSave)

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

  test('expanded progress panel in a short viewport keeps conflict Refresh and Dismiss below header and above progress', async ({
    page, editorToken,
  }) => {
    await page.setViewportSize({ width: 1280, height: 600 })
    const token = editorToken
    const stamp = Date.now()
    let productId: string | null = null
    const progressJobIds: string[] = []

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
      const staleSave = page.waitForResponse((response) =>
        new URL(response.url()).pathname === PRODUCTS_API_BASE && response.request().method() === 'PUT',
      )
      await bottomSaveButton.click()
      await expectConflictBody(await staleSave)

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
      for (const jobId of progressJobIds) {
        await apiRequest(page.request, 'DELETE', `/api/progress/jobs/${jobId}`, { token }).catch(() => undefined)
      }
      await deleteCatalogProductIfExists(page.request, token, productId)
    }
  })
})
