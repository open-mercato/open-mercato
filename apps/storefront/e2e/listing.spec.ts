import AxeBuilder from '@axe-core/playwright'
import { expect, test, type APIRequestContext } from '@playwright/test'

const PAGE_SIZE = 24

async function productRequests(request: APIRequestContext, search: string): Promise<URLSearchParams[]> {
  const response = await request.get(`http://127.0.0.1:${process.env.FIXTURE_API_PORT ?? 3198}/__log`)
  expect(response.ok()).toBeTruthy()
  const entries: unknown = JSON.parse(await response.text())
  expect(Array.isArray(entries)).toBe(true)
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('path' in entry) || entry.path !== '/products') return []
    if (!('query' in entry) || typeof entry.query !== 'string') return []
    const query = new URLSearchParams(entry.query)
    return query.get('search') === search ? [query] : []
  })
}

test.describe('listing continuation', () => {
  test('loads page 42 directly and appends the final page with bounded API reads', async ({ page, request }) => {
    const search = 'Pagination catalogue direct'
    await page.goto(`/products?q=${encodeURIComponent(search)}&page=42`)
    const products = page.getByRole('list', { name: 'Products', exact: true }).locator(':scope > li')
    await expect(products).toHaveCount(PAGE_SIZE)
    await expect(page.getByRole('link', { name: `${search} 0985`, exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: `${search} 0001`, exact: true })).toHaveCount(0)
    await page.getByRole('link', { name: 'Load more', exact: true }).click()
    await expect(page).toHaveURL(/page=43/)
    await expect(products).toHaveCount(36)
    await expect(page.getByRole('link', { name: `${search} 1020`, exact: true })).toBeAttached()
    await expect(page.getByRole('link', { name: 'Load more', exact: true })).toHaveCount(0)
    const queries = await productRequests(request, search)
    expect(queries.length).toBeGreaterThan(0)
    expect(queries.every((query) => query.get('pageSize') === String(PAGE_SIZE))).toBe(true)
    expect(queries.every((query) => ['42', '43'].includes(query.get('page') ?? ''))).toBe(true)
  })

  test('crosses page 40, truncates on Back and resets appended results when filtering', async ({ page, isMobile }) => {
    const search = 'Pagination catalogue history'
    await page.goto(`/products?q=${encodeURIComponent(search)}&page=40`)
    const products = page.getByRole('list', { name: 'Products', exact: true }).locator(':scope > li')
    await expect(products).toHaveCount(PAGE_SIZE)
    await page.getByRole('link', { name: 'Load more', exact: true }).click()
    await expect(page).toHaveURL(/page=41/)
    await expect(products).toHaveCount(PAGE_SIZE * 2)
    await page.goBack()
    await expect(page).toHaveURL(/page=40/)
    await expect(products).toHaveCount(PAGE_SIZE)
    await expect(page.getByRole('link', { name: `${search} 0961`, exact: true })).toHaveCount(0)
    if (isMobile) {
      await page.getByRole('button', { name: 'Filters', exact: true }).click()
      const sheet = page.getByRole('dialog', { name: 'Filters', exact: true })
      await sheet.getByRole('checkbox', { name: /Ethiopia/ }).click()
      await sheet.getByRole('button', { name: 'Show 510 results', exact: true }).click()
    } else {
      await page.getByRole('button', { name: 'Origin', exact: true }).click()
      await page.getByRole('checkbox', { name: /Ethiopia/ }).click()
    }
    await expect(page).toHaveURL(/options%5Borigin%5D=ethiopia/)
    expect(new URL(page.url()).searchParams.has('page')).toBe(false)
    await expect(products).toHaveCount(PAGE_SIZE)
    await expect(page.getByRole('link', { name: `${search} 0001`, exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: `${search} 0937`, exact: true })).toHaveCount(0)
  })

  test('continues past an empty availability page and stops at the last API page', async ({ page }) => {
    const search = 'Sparse catalogue availability'
    await page.goto(`/products?q=${encodeURIComponent(search)}&availability=in_stock`)
    const products = page.getByRole('list', { name: 'Products', exact: true }).locator(':scope > li')
    await expect(products).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Load more', exact: true })).toBeVisible()
    await page.getByRole('link', { name: 'Load more', exact: true }).click()
    await expect(page).toHaveURL(/page=2/)
    await expect(products).toHaveCount(PAGE_SIZE)
    await expect(page.getByRole('link', { name: `${search} 0025`, exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Load more', exact: true })).toHaveCount(0)
    await expect(page.getByText(/^Showing \d+ of \d+$/)).toHaveCount(0)
  })
})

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
