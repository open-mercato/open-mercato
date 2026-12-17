import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

for (const priceKindCount of [2, 6]) {
  test(`variant price fields stay in their columns with ${priceKindCount} price kinds`, async ({ page }) => {
    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
    await page.route('**/api/catalog/price-kinds?**', (route) => route.fulfill({
      json: {
        items: Array.from({ length: priceKindCount }, (_, index) => ({
          id: `price-kind-${index}`, code: `layout-${index}`, title: `Cena ${index + 1}`,
          currencyCode: 'USD', displayMode: 'excluding-tax',
        })),
        total: priceKindCount,
      },
    }))
    await page.goto('/backend/catalog/products/create', { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Warianty', exact: true }).click()
    const inputs = page.getByPlaceholder('0.00', { exact: true })
    await expect(inputs).toHaveCount(priceKindCount)
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 })
      for (const input of await inputs.all()) {
        const cell = input.locator('xpath=ancestor::td')
        await expect(cell).toContainText('USD')
        const bounds = await cell.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          const wrapper = element.querySelector('[data-slot="input-wrapper"]')!.getBoundingClientRect()
          const currency = element.querySelector('span')!.getBoundingClientRect()
          return { left: rect.left, right: rect.right, inputLeft: wrapper.left, inputRight: wrapper.right,
            inputWidth: wrapper.width, currencyRight: currency.right }
        })
        expect(bounds.inputLeft).toBeGreaterThanOrEqual(bounds.currencyRight + 7)
        expect(bounds.inputRight).toBeLessThanOrEqual(bounds.right - 11)
        expect(bounds.inputWidth).toBeGreaterThanOrEqual(100)
      }
      const scrollArea = inputs.first().locator('xpath=ancestor::table/parent::div')
      const bounds = await scrollArea.evaluate((element) => ({
        width: element.clientWidth, contentWidth: element.scrollWidth,
        right: element.getBoundingClientRect().right, viewport: window.innerWidth,
      }))
      expect(bounds.right).toBeLessThanOrEqual(bounds.viewport + 1)
      if (width === 390) expect(bounds.contentWidth).toBeGreaterThan(bounds.width)
    }
    await inputs.first().fill('12,50')
    await inputs.last().fill('19.99')
    await expect(inputs.first()).toHaveValue('12,50')
    await expect(inputs.last()).toHaveValue('19.99')
  })
}
