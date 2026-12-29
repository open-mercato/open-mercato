import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['availability', 'customer_groups', 'auth', 'directory'] }

const ROUTES = [
  '/backend/availability/policies',
  '/backend/availability/check',
  '/backend/customer-groups/orphans',
] as const

test('TC-AVAIL-12078: e-commerce backend screens share one PageHeader h1 title size and weight', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await login(page, 'admin')

  const measured: Array<{ route: string; fontSize: string; fontWeight: string }> = []

  for (const route of ROUTES) {
    await page.goto(route)
    const header = page.locator('[data-slot="page-header"]').first()
    const heading = header.locator('h1').first()
    await expect(heading, `${route} renders its h1 inside PageHeader`).toBeVisible({ timeout: 20_000 })

    const styles = await heading.evaluate((el) => {
      const computed = window.getComputedStyle(el)
      return { fontSize: computed.fontSize, fontWeight: computed.fontWeight }
    })
    measured.push({ route, ...styles })
  }

  const [first, ...rest] = measured
  expect(Number.parseFloat(first.fontSize)).toBeGreaterThanOrEqual(20)
  for (const entry of rest) {
    expect(entry.fontSize, `${entry.route} h1 fontSize matches ${first.route}`).toBe(first.fontSize)
    expect(entry.fontWeight, `${entry.route} h1 fontWeight matches ${first.route}`).toBe(first.fontWeight)
  }
})
