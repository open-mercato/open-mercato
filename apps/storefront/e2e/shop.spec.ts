import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBe(0)
}

async function violations(page: Page) {
  await expect(page).toHaveTitle(/\S/)
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze()
  return results.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(' | ')}`)
}

test.describe('product page', () => {
  test('follows the chosen variant and marks the one that is out of stock', async ({ page }) => {
    await page.goto('/products/huila-pink-bourbon')
    await expect(page.getByRole('heading', { level: 1, name: 'Huila Pink Bourbon' })).toBeVisible()
    await expect(page.getByText('99,00 zł')).toBeVisible()
    await expect(page.getByText('Lowest price in the last 30 days: 119,00 zł')).toBeVisible()

    const grind = page.getByRole('radiogroup', { name: 'Grind' })
    await expect(grind.getByRole('radio', { name: 'Espresso' })).toHaveAccessibleDescription('Out of stock')

    await page.getByRole('radiogroup', { name: 'Size' }).getByRole('radio', { name: '1 kg' }).click()
    await expect(page.getByText('336,60 zł')).toBeVisible()
    await expect(grind.getByRole('radio', { name: 'Espresso' })).toHaveAccessibleDescription('')
    await grind.getByRole('radio', { name: 'Filter' }).click()
    await expect(page.getByRole('radiogroup', { name: 'Size' }).getByRole('radio', { name: '250 g' })).toBeChecked()
    await expect(page.getByText('99,00 zł')).toBeVisible()

    await expect(page.getByRole('list', { name: 'Goes well with' }).locator(':scope > li')).toHaveCount(4)
    await expectNoHorizontalScroll(page)
  })

  test('shows both reductions and opens the reviews from the rating', async ({ page }) => {
    await page.goto('/products/huila-pink-bourbon')
    await expect(page.getByText('Ziarno Roasters')).toBeVisible()
    await expect(page.getByText('23% off')).toBeAttached()
    await expect(page.getByText('17% off')).toBeAttached()
    await expect(page.getByRole('img', { name: 'Rated 4.7 out of 5' })).toBeVisible()
    await expect(page.getByText('My go-to for the morning filter.')).toBeHidden()
    await page.getByRole('button', { name: 'Reviews (3)' }).first().click()
    await expect(page.getByText('My go-to for the morning filter.')).toBeVisible()
    await expectNoHorizontalScroll(page)
    expect(await violations(page)).toEqual([])
  })

  test('takes an address instead of an order for a sold-out product', async ({ page }) => {
    await page.goto('/products/santos-cerrado')
    await expect(page.getByText('This product is unavailable right now')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add to cart' })).toHaveCount(0)
    expect(await violations(page)).toEqual([])
    await page.getByRole('textbox', { name: 'Email' }).fill('ola@example.test')
    await page.getByRole('button', { name: 'Notify me when available' }).click()
    await expect(page.getByText('We will write to ola@example.test when it is back.')).toBeVisible()
  })

  test('takes an address for one sold-out variant and lets the shopper go back to one in stock', async ({ page }) => {
    await page.goto('/products/huila-pink-bourbon')
    const grind = page.getByRole('radiogroup', { name: 'Grind' })
    await grind.getByRole('radio', { name: 'Espresso' }).click()
    await expect(grind.getByRole('radio', { name: 'Espresso' })).toBeChecked()
    await expect(page.getByText('This variant is unavailable right now')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add to cart' })).toHaveCount(0)
    await expectNoHorizontalScroll(page)
    expect(await violations(page)).toEqual([])

    await page.getByRole('textbox', { name: 'Email' }).fill('ola@example.test')
    await page.getByRole('button', { name: 'Notify me when available' }).click()
    await expect(page.getByText('We will write to ola@example.test when it is back.')).toBeVisible()

    await grind.getByRole('radio', { name: 'Whole bean' }).click()
    await expect(page.getByRole('button', { name: 'Add to cart' })).toBeVisible()
  })

  test('opens the privacy policy from the sign-up form', async ({ page }) => {
    await page.goto('/products/santos-cerrado')
    await page.getByRole('main').getByRole('link', { name: 'Privacy policy' }).click()
    await expect(page).toHaveURL(/\/pages\/privacy$/)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacy policy')
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1)
    await expect(page.getByRole('heading', { level: 2, name: 'Who looks after your data' })).toBeVisible()
    await expect(page.getByText('Updated November 12, 2026')).toBeVisible()
    await expectNoHorizontalScroll(page)
    expect(await violations(page)).toEqual([])
  })

  test('copies the product address and names who made the product', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/products/hario-v60-dripper')
    await page.getByRole('button', { name: 'Share Hario V60 dripper' }).click()
    await expect(page.getByText('Link copied')).toBeVisible()
    await page.getByRole('button', { name: 'Manufacturer and safety' }).click()
    await expect(page.getByText('Hario Co., Ltd.')).toBeVisible()
    await expect(page.getByText('Responsible person in the EU')).toBeVisible()
  })

  test('answers 404 for an unknown product', async ({ page }) => {
    const response = await page.goto('/products/no-such-coffee')
    expect(response?.status()).toBe(404)
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible()
  })

  test('has no detectable accessibility violations', async ({ page }) => {
    await page.goto('/products/huila-pink-bourbon')
    await expect(page.getByRole('button', { name: 'Add to cart' })).toBeVisible()
    expect(await violations(page)).toEqual([])
  })
})

test.describe('cart', () => {
  test('starts empty', async ({ page }) => {
    await page.goto('/cart')
    await expect(page.getByRole('heading', { level: 1, name: 'Your cart is empty' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Continue shopping' })).toHaveAttribute('href', '/products')
    await expect(page.getByRole('list', { name: 'More to explore' }).locator(':scope > li')).toHaveCount(8)
    expect(await violations(page)).toEqual([])
  })

  test('adds a product, changes the quantity, applies a code and empties the cart', async ({ page }) => {
    await page.goto('/products/paper-filters-v60')
    await page.getByRole('button', { name: 'Add to cart' }).click()
    await expect(page.getByText('Paper filters V60 added to your cart')).toBeVisible()
    await expect(page.getByRole('banner').getByRole('link', { name: 'Cart, 1 item' })).toBeVisible()

    await page.getByRole('button', { name: 'View cart' }).click()
    await expect(page).toHaveURL(/\/cart$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Your cart' })).toBeVisible()
    const lines = page.getByRole('list', { name: 'Your cart' })
    await expect(lines.getByRole('link', { name: 'Paper filters V60' })).toHaveAttribute('href', '/products/paper-filters-v60')

    const summary = page.getByRole('region', { name: 'Summary' })
    await expect(summary.getByText('PLN 24.00').last()).toBeVisible()
    await page.getByRole('button', { name: 'Increase quantity of Paper filters V60' }).click()
    await expect(summary.getByText('PLN 48.00').last()).toBeVisible()
    await expect(page.getByRole('spinbutton', { name: 'Quantity of Paper filters V60' })).toHaveValue('2')

    await summary.getByRole('button', { name: 'Add a promo code' }).click()
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.getByText('Enter a code.')).toBeVisible()
    await page.getByRole('textbox', { name: 'Promo code' }).fill('NOPE')
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.getByText('This code cannot be used.')).toBeVisible()

    await page.getByRole('textbox', { name: 'Promo code' }).fill('coffeeweek')
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(summary.getByText('−PLN 4.80')).toBeVisible()
    await expect(summary.getByText('PLN 43.20')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Remove code COFFEEWEEK' })).toBeVisible()

    await expect(summary.getByRole('button', { name: 'Checkout' })).toBeDisabled()
    await expect(summary.getByText('Online checkout is not available in this store yet.')).toBeVisible()
    await expectNoHorizontalScroll(page)
    expect(await violations(page)).toEqual([])

    await page.getByRole('button', { name: 'Remove Paper filters V60' }).last().click()
    await expect(page.getByRole('heading', { level: 1, name: 'Your cart is empty' })).toBeVisible()
  })
})

test.describe('favourites', () => {
  test('saves a product, lists it and removes it again', async ({ page }) => {
    await page.goto('/favourites')
    await expect(page.getByRole('heading', { level: 1, name: 'Favourites' })).toBeVisible()
    await expect(page.getByText('Nothing saved yet')).toBeVisible()

    await page.goto('/products/paper-filters-v60')
    const save = page.getByRole('button', { name: 'Save Paper filters V60 to favourites' })
    await expect(save).toHaveAttribute('aria-pressed', 'false')
    await save.click()
    await expect(save).toHaveAttribute('aria-pressed', 'true')

    await page.goto('/favourites')
    await expect(page.getByText('1 product', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Paper filters V60' })).toBeVisible()
    await expectNoHorizontalScroll(page)
    expect(await violations(page)).toEqual([])

    await page.getByRole('button', { name: 'Save Paper filters V60 to favourites' }).click()
    await expect(page.getByText('Nothing saved yet')).toBeVisible()
  })
})

test.describe('static pages', () => {
  test('are linked from the footer of every page', async ({ page }) => {
    await page.goto('/products')
    const pages = page.getByRole('contentinfo').getByRole('navigation', { name: 'Information' })
    await expect(pages.getByRole('link')).toHaveText(['Privacy policy', 'Terms of sale'])
    await pages.getByRole('link', { name: 'Terms of sale' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Terms of sale' })).toBeVisible()
    await expect(page).toHaveTitle(/Terms of sale/)
  })

  test('answer 404 for a page the shop has not published', async ({ page }) => {
    const response = await page.goto('/pages/no-such-page')
    expect(response?.status()).toBe(404)
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible()
  })

  test('show a plain note instead of content in a format the shop cannot draw', async ({ page }) => {
    await page.goto('/pages/lookbook')
    await expect(page.getByRole('heading', { level: 1, name: 'Lookbook' })).toBeVisible()
    await expect(page.getByText('This page cannot be shown right now.')).toBeVisible()
    await expect(page.getByText('Autumn roast')).toHaveCount(0)
  })
})
