import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'

const PAGE_SIZE = 24

test.describe('category listing', () => {
  test('runs the product grid to both page edges without a horizontal scrollbar', async ({ page }) => {
    await page.goto('/categories/coffee')
    await expect(page.getByRole('heading', { level: 1, name: 'Coffee' })).toBeVisible()
    const grid = page.getByRole('list', { name: 'Products' })
    await expect(grid.locator(':scope > li')).toHaveCount(PAGE_SIZE)

    const metrics = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      width: document.documentElement.clientWidth,
    }))
    expect(metrics.overflow).toBe(0)
    const box = await grid.boundingBox()
    expect(box?.x).toBe(0)
    expect(box?.width).toBe(metrics.width)
  })

  test('narrows the list with a filter', async ({ page, isMobile }) => {
    await page.goto('/categories/coffee')
    if (isMobile) {
      await page.getByRole('button', { name: 'Filters' }).click()
      const sheet = page.getByRole('dialog', { name: 'Filters' })
      await sheet.getByRole('checkbox', { name: /Ethiopia/ }).click()
      await sheet.getByRole('button', { name: 'Show 6 results' }).click()
    } else {
      await page.getByRole('button', { name: 'Origin' }).click()
      await page.getByRole('checkbox', { name: /Ethiopia/ }).click()
    }
    await expect(page).toHaveURL(/options%5Borigin%5D=ethiopia/)
    await expect(page.getByRole('list', { name: 'Products' }).locator(':scope > li')).toHaveCount(6)
  })

  test('shows the chosen value on its filter chip and clears it from the toolbar', async ({ page, isMobile }) => {
    test.skip(isMobile, 'phones filter in a sheet')
    await page.goto('/categories/coffee')
    const chip = page.getByRole('button', { name: 'Origin' })
    await chip.click()
    await expect(chip).toHaveAttribute('aria-expanded', 'true')
    await page.getByRole('checkbox', { name: /Ethiopia/ }).click()
    await expect(page.getByRole('button', { name: 'Origin: Ethiopia' })).toBeVisible()
    await page.getByRole('checkbox', { name: /Kenya/ }).click()
    await expect(page.getByRole('button', { name: 'Origin: Ethiopia +1' })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Clear all' }).click()
    await expect(page).toHaveURL(/\/categories\/coffee$/)
    await expect(page.getByRole('button', { name: 'Origin', exact: true })).toBeVisible()
  })

  test('flips through a tile\'s photos and lists its sizes on hover', async ({ page, isMobile }) => {
    test.skip(isMobile, 'no hover on a phone')
    await page.goto('/categories/coffee')
    const tile = page.getByRole('list', { name: 'Products' }).locator(':scope > li').first()
    const photo = tile.locator('img')
    const first = await photo.getAttribute('src')
    await tile.hover()
    const next = tile.getByRole('button', { name: /^Next photo/ })
    await expect(next).toBeVisible()
    await expect(tile.getByRole('list', { name: 'Size' }).getByRole('listitem')).toHaveText(['250 g', '1 kg'])
    await next.click()
    await expect(photo).not.toHaveAttribute('src', first ?? '')
    await expect(tile.getByText('Photo 2 of 4')).toBeAttached()
    await tile.getByRole('button', { name: /^Previous photo/ }).click()
    await expect(photo).toHaveAttribute('src', first ?? '')
  })

  test('offers a way back when the filters match nothing', async ({ page }) => {
    await page.goto('/categories/coffee?options%5Borigin%5D=honduras&options%5Broast%5D=dark&options%5Bprocess%5D=natural')
    await expect(page.getByRole('heading', { level: 2, name: 'No products match these filters' })).toBeVisible()
    await expect(page.getByRole('list', { name: 'More to explore' })).toBeVisible()
    await page.getByRole('link', { name: 'Clear all' }).click()
    await expect(page).toHaveURL(/\/categories\/coffee$/)
    await expect(page.getByRole('list', { name: 'Products' }).locator(':scope > li')).toHaveCount(PAGE_SIZE)
  })

  test('has no detectable accessibility violations', async ({ page }) => {
    await page.goto('/categories/coffee')
    await expect(page.getByRole('list', { name: 'Products' })).toBeVisible()
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
    expect(results.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(' | ')}`)).toEqual([])
  })
})

test('an unknown address answers 404 and leads back to the shop', async ({ page }) => {
  const response = await page.goto('/no-such-page')
  expect(response?.status()).toBe(404)
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Back to shop' })).toHaveAttribute('href', '/products')
})
