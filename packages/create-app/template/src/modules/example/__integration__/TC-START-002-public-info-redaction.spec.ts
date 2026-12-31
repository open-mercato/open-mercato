import { expect, test } from '@playwright/test'

const viewports = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
]

test.describe('TC-START-002: public /start page redacts instance counts and module versions in production', () => {
  for (const viewport of viewports) {
    test(`${viewport.name} hides instance-wide counts, module versions, and route counts for anonymous visitors`, async ({ page }) => {
      const browserErrors: string[] = []
      page.on('console', (message) => {
        if (message.type() === 'error') browserErrors.push(message.text())
      })
      page.on('pageerror', (error) => browserErrors.push(error.message))
      await page.setViewportSize(viewport)

      const response = await page.goto('/start', { waitUntil: 'networkidle' })

      expect(response?.status()).toBe(200)
      await expect(page.getByRole('heading', { name: 'Welcome to Your Open Mercato Installation' })).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Choose Your Role' })).toBeVisible()

      const databaseStatusCard = page.getByText('Database Status', { exact: true }).locator('..')
      await expect(databaseStatusCard).toBeVisible()
      await expect(databaseStatusCard).toContainText(/Status:\s*Connected/)

      // Instance-wide counts must not be exposed on the public start page in production.
      await expect(databaseStatusCard.getByText('Users:', { exact: true })).toHaveCount(0)
      await expect(databaseStatusCard.getByText('Tenants:', { exact: true })).toHaveCount(0)
      await expect(databaseStatusCard.getByText('Organizations:', { exact: true })).toHaveCount(0)

      // Active modules inventory, versions, and route/i18n counts must not be rendered in production.
      await expect(page.getByText('Active Modules', { exact: true })).toHaveCount(0)
      const mainText = (await page.locator('main').innerText()) ?? ''
      expect(mainText).not.toMatch(/\bv\d+\.\d+\.\d+/)
      expect(mainText).not.toMatch(/\b(?:FE|BE|API|i18n):\d+\b/)

      // Ensure responsive layout and zero client errors.
      expect(await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      )).toBe(false)
      expect(browserErrors).toEqual([])
    })
  }
})
