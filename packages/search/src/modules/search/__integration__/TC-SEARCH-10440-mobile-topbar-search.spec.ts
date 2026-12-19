import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['search', 'messages'] }

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number }

function boxesOverlap(a: Box, b: Box): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

test.describe('TC-SEARCH-10440: Expanded global search stays clear of mobile topbar controls', () => {
  test('docks below header controls at 390x844 with zero overlap and no horizontal overflow', async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const token = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })

    await page.goto('/backend/messages', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })

    const openSearchButton = page.getByRole('button', { name: 'Open global search' })
    await expect(openSearchButton).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText(/Compose message/i).first()).toBeVisible({ timeout: 10_000 })
    const documentWidthBefore = await page.evaluate(() => document.documentElement.scrollWidth)
    await openSearchButton.click()

    const expanded = page.locator('[data-search-expanded="true"]')
    const input = expanded.locator('input[type="text"]')
    await expect(expanded).toBeVisible({ timeout: 5_000 })
    await expect(input).toBeVisible({ timeout: 5_000 })
    await input.fill('message')

    const measurements = await page.evaluate(() => {
      const toBox = (rect: DOMRect) => ({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      })
      const expandedEl = document.querySelector<HTMLElement>('[data-search-expanded="true"]')
      const inputEl = expandedEl?.querySelector<HTMLElement>('input[type="text"]') ?? null
      const headerEl = document.querySelector('header')
      const headerControls = Array.from(headerEl?.querySelectorAll<HTMLElement>('button, a, [role="button"]') ?? [])
        .filter((el) => !expandedEl?.contains(el))
        .map((el) => ({
          label: el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent?.trim() || el.tagName,
          box: toBox(el.getBoundingClientRect()),
        }))
        .filter((item) => item.box.width > 0 && item.box.height > 0)

      return {
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
        expandedBox: expandedEl ? toBox(expandedEl.getBoundingClientRect()) : null,
        inputBox: inputEl ? toBox(inputEl.getBoundingClientRect()) : null,
        headerControls,
      }
    })

    expect(measurements.documentWidth).toBeLessThanOrEqual(documentWidthBefore)
    expect(measurements.viewportWidth).toBe(390)
    expect(measurements.expandedBox).not.toBeNull()
    expect(measurements.inputBox).not.toBeNull()
    expect(measurements.headerControls.length).toBeGreaterThanOrEqual(3)

    const expandedBox = measurements.expandedBox!
    const inputBox = measurements.inputBox!
    expect(expandedBox.left).toBeGreaterThanOrEqual(0)
    expect(expandedBox.right).toBeLessThanOrEqual(390)
    expect(inputBox.left).toBeGreaterThanOrEqual(0)
    expect(inputBox.right).toBeLessThanOrEqual(390)
    expect(inputBox.width).toBeGreaterThanOrEqual(240)

    for (const control of measurements.headerControls) {
      expect(
        boxesOverlap(expandedBox, control.box),
        `Expanded search (${JSON.stringify(expandedBox)}) must not overlap header control "${control.label}" (${JSON.stringify(control.box)})`,
      ).toBe(false)
      expect(
        boxesOverlap(inputBox, control.box),
        `Search input (${JSON.stringify(inputBox)}) must not overlap header control "${control.label}" (${JSON.stringify(control.box)})`,
      ).toBe(false)
    }

    // Pressing Escape dismisses popover, clears query, and collapses search back to the icon button
    await input.press('Escape')
    await input.press('Escape')
    await input.press('Escape')
    await expect(expanded).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Open global search' })).toBeVisible()
  })

  test('keeps desktop inline search and Ctrl/Cmd+K shortcut working', async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    const token = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })

    await page.goto('/backend/messages', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Open global search' })).toBeVisible({ timeout: 10_000 })

    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    const input = page.locator('[data-search-expanded="true"] input[type="text"]')
    await expect(input).toBeVisible({ timeout: 5_000 })
    await expect(input).toBeFocused()

    const boxes = await page.evaluate(() => {
      const headerRect = document.querySelector('header')?.getBoundingClientRect()
      const expandedRect = document.querySelector('[data-search-expanded="true"]')?.getBoundingClientRect()
      return {
        headerTop: headerRect?.top ?? 0,
        headerBottom: headerRect?.bottom ?? 0,
        expandedTop: expandedRect?.top ?? 0,
        expandedBottom: expandedRect?.bottom ?? 0,
      }
    })
    expect(boxes.expandedTop).toBeGreaterThanOrEqual(boxes.headerTop)
    expect(boxes.expandedBottom).toBeLessThanOrEqual(boxes.headerBottom + 2)

    await input.press('Escape')
    await input.press('Escape')
    await expect(page.locator('[data-search-expanded="true"]')).toHaveCount(0)
  })
})
