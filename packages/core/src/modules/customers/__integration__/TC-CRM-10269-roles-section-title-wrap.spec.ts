/**
 * TC-CRM-10269: RolesSection title wraps a long unbroken display name
 * Source: https://github.com/open-mercato/open-mercato/issues/10269
 *
 * Verifies:
 * - On people-v2 and companies-v2 detail pages, a display name without spaces
 *   (e.g. `QA-<stamp>-` + 70 `A` characters) wraps inside the RolesSection title
 *   without being clipped by `overflow-hidden` or causing page-wide horizontal scroll
 * - Verified at narrow viewports (390x844, 320x720) and desktop (1440x900)
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'

async function waitForLayoutSettle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }),
  )
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  const metrics = await page.evaluate(() => {
    const scrollWidth = document.documentElement.scrollWidth
    const clientWidth = document.documentElement.clientWidth
    window.scrollTo(9999, 0)
    const scrollX = window.scrollX
    window.scrollTo(0, 0)
    return { scrollWidth, clientWidth, scrollX }
  })
  expect(metrics.scrollWidth, `${contextLabel}: scrollWidth should fit clientWidth`).toBeLessThanOrEqual(
    metrics.clientWidth,
  )
  expect(metrics.scrollX, `${contextLabel}: document must not scroll horizontally`).toBe(0)
}

async function assertTitleWrapsWithoutClipping(
  titleLocator: Locator,
  contextLabel: string,
  expectMultiline: boolean,
): Promise<void> {
  await expect(titleLocator, `${contextLabel}: roles section title should be visible`).toBeVisible({
    timeout: 15000,
  })
  await titleLocator.scrollIntoViewIfNeeded()

  const metrics = await titleLocator.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const parsedLineHeight = Number.parseFloat(style.lineHeight)
    const parsedFontSize = Number.parseFloat(style.fontSize) || 14
    const lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : parsedFontSize * 1.4

    const parent = el.parentElement
    const parentRect = parent ? parent.getBoundingClientRect() : rect
    const clipAncestor = el.closest('[id^="collapsible-group-"], [role="tabpanel"], main')
    const clipRect = clipAncestor ? clipAncestor.getBoundingClientRect() : { right: window.innerWidth }

    return {
      overflowWrap: style.overflowWrap,
      scrollWidth: Math.round(el.scrollWidth),
      clientWidth: Math.round(el.clientWidth),
      height: Math.round(rect.height),
      lineHeight,
      right: Math.round(rect.right),
      parentRight: Math.round(parentRect.right),
      clipRight: Math.round(clipRect.right),
      viewportWidth: window.innerWidth,
    }
  })

  expect(
    metrics.overflowWrap === 'anywhere' || metrics.overflowWrap === 'break-word',
    `${contextLabel}: expected wrapping overflow-wrap, got ${metrics.overflowWrap}`,
  ).toBeTruthy()
  expect(
    metrics.scrollWidth,
    `${contextLabel}: title text must not overflow its own box (scrollWidth=${metrics.scrollWidth}, clientWidth=${metrics.clientWidth})`,
  ).toBeLessThanOrEqual(metrics.clientWidth + 1)
  expect(
    metrics.right,
    `${contextLabel}: title must stay inside parent container`,
  ).toBeLessThanOrEqual(metrics.parentRight + 1)
  expect(
    metrics.right,
    `${contextLabel}: title must not be clipped by enclosing card/section`,
  ).toBeLessThanOrEqual(metrics.clipRight + 1)
  expect(
    metrics.right,
    `${contextLabel}: title must stay within viewport`,
  ).toBeLessThanOrEqual(metrics.viewportWidth + 1)

  if (expectMultiline) {
    expect(
      metrics.height,
      `${contextLabel}: expected long unbroken title to wrap across multiple lines (height=${metrics.height}, lineHeight=${metrics.lineHeight})`,
    ).toBeGreaterThan(metrics.lineHeight * 1.5)
  }
}

test.describe('TC-CRM-10269: RolesSection title wrapping for long unbroken display names', () => {
  test('wraps long unbroken display names cleanly on person-v2 and company-v2 across mobile and desktop viewports', async ({
    page,
    request,
  }) => {
    test.slow()

    let token: string | null = null
    let companyId: string | null = null
    let personId: string | null = null
    const stamp = Date.now()
    const longCompanyName = `QA-${stamp}-${'C'.repeat(70)}`
    const longPersonName = `QA-${stamp}-${'P'.repeat(70)}`

    try {
      token = await getAuthToken(request)
      companyId = await createCompanyFixture(request, token, longCompanyName)
      personId = await createPersonFixture(request, token, {
        firstName: 'QA',
        lastName: `Wrap${stamp}`,
        displayName: longPersonName,
      })

      await login(page, 'admin')

      // Ensure zone 1 and roles group are expanded on person-v2.
      await page.evaluate(() => {
        localStorage.setItem('om:zone1-collapsed:person-v2', JSON.stringify('0'))
        localStorage.setItem('om:zone1-collapsed:company-v2', JSON.stringify('0'))
      })

      const viewports = [
        { width: 390, height: 844, label: '390x844', expectMultiline: true },
        { width: 320, height: 720, label: '320x720', expectMultiline: true },
        { width: 1440, height: 900, label: '1440x900', expectMultiline: false },
      ] as const

      // 1. Person v2 detail page
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(`/backend/customers/people-v2/${personId}`, {
        waitUntil: 'domcontentloaded',
      })
      await expect(page.getByRole('heading', { name: longPersonName, exact: true })).toBeVisible({
        timeout: 20000,
      })

      const rolesTrigger = page
        .getByRole('button', { name: `My roles with ${longPersonName}` })
        .first()
      const expandZone1Button = page.getByRole('button', { name: 'Expand form panel' })
      const personRolesTitles = page.getByText(`My roles with ${longPersonName}`, { exact: true })

      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height })
        await waitForLayoutSettle(page)
        await expect(rolesTrigger.or(expandZone1Button)).toBeVisible({ timeout: 15000 })
        if (await expandZone1Button.isVisible().catch(() => false)) {
          await expandZone1Button.click()
        }
        await expect(rolesTrigger).toBeVisible({ timeout: 15000 })
        if ((await rolesTrigger.getAttribute('aria-expanded')) === 'false') {
          await rolesTrigger.click()
        }
        await expect(personRolesTitles).toHaveCount(2, { timeout: 15000 })
        await assertTitleWrapsWithoutClipping(
          personRolesTitles.nth(1),
          `person-v2 @ ${vp.label}`,
          vp.expectMultiline,
        )
        await assertNoHorizontalOverflow(page, `person-v2 @ ${vp.label}`)
      }

      // 2. Company v2 detail page
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(`/backend/customers/companies-v2/${companyId}`, {
        waitUntil: 'domcontentloaded',
      })
      await expect(page.getByRole('heading', { name: longCompanyName, exact: true })).toBeVisible({
        timeout: 20000,
      })

      const peopleTab = page.getByRole('tab', { name: /^People(\s|$)/i }).first()
      if (await peopleTab.isVisible().catch(() => false)) {
        await peopleTab.click()
      }

      const companyRolesTitle = page.getByText(`Roles at ${longCompanyName}`, { exact: true }).first()

      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height })
        await waitForLayoutSettle(page)
        await assertTitleWrapsWithoutClipping(
          companyRolesTitle,
          `company-v2 @ ${vp.label}`,
          vp.expectMultiline,
        )
        await assertNoHorizontalOverflow(page, `company-v2 @ ${vp.label}`)
      }
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
