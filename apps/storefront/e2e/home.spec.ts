import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { FIXTURE_BUYER } from './fixture-api/account.mjs'

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']

test.describe('home', () => {
  test('opens on a featured product and lists each product once', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1, name: 'Ziarno' })).toBeAttached()
    const hero = page.getByRole('region', { name: 'Guji Hambela' })
    await expect(hero.getByRole('link', { name: 'View product' })).toHaveAttribute('href', '/products/guji-hambela')
    const newest = page.getByRole('list', { name: 'New in' })
    await expect(newest.locator(':scope > li')).toHaveCount(8)
    const titles = await page.getByRole('main').getByRole('heading', { level: 3 }).allTextContents()
    expect(new Set(titles).size).toBe(titles.length)
    expect(titles).not.toContain('Guji Hambela')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })

  test('leads from a section to the full list', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('link', { name: 'See all, New in' }).click()
    await expect(page).toHaveURL(/\/products\?sort=newest$/)
    await expect(page.getByRole('heading', { level: 1, name: 'All products' })).toBeVisible()
  })

  test('has no detectable accessibility violations', async ({ page }) => {
    await page.goto('/')
    const results = await new AxeBuilder({ page }).withTags(WCAG).analyze()
    expect(results.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(', ')}`)).toEqual([])
  })
})

test.describe('search', () => {
  test('suggests categories and products while typing and opens the picked one', async ({ page, isMobile }) => {
    await page.goto(isMobile ? '/search' : '/products')
    const field = page.getByRole('combobox', { name: 'Search products' }).first()
    await field.fill('hui')
    await expect(field).toHaveValue('hui')
    const option = page.getByRole('option', { name: /Huila Pink Bourbon 99,00/ }).first()
    await expect(option).toBeVisible()
    await expect(page.getByRole('link', { name: 'See all results for “hui”' })).toHaveAttribute('href', '/search?q=hui')
    await option.click()
    await expect(page).toHaveURL(/\/products\/huila-pink-bourbon$/)
  })

  test('submits the typed query to the results page', async ({ page, isMobile }) => {
    await page.goto(isMobile ? '/search' : '/products')
    const field = page.getByRole('combobox', { name: 'Search products' }).first()
    await field.fill('decaf')
    await expect(field).toHaveValue('decaf')
    await field.press('Enter')
    await expect(page).toHaveURL(/\/search\?q=decaf$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Results for “decaf”' })).toBeVisible()
  })
})

test.describe('account', () => {
  test('sends a guest to sign-in and refuses a wrong password', async ({ page }) => {
    await page.goto('/account')
    await expect(page).toHaveURL(/\/login\?next=%2Faccount$|\/login\?next=\/account$/)
    await page.getByLabel('Email').fill(FIXTURE_BUYER.email)
    await page.getByLabel('Password', { exact: true }).fill('not-the-password')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('The email or password is not correct.')
    await expect(page.getByLabel('Email')).toHaveValue(FIXTURE_BUYER.email)
    const results = await new AxeBuilder({ page }).withTags(WCAG).analyze()
    expect(results.violations.map((violation) => violation.id)).toEqual([])
  })

  test('signs a buyer in, shows their prices and signs them out', async ({ page }) => {
    await page.goto('/login')
    await page.getByLabel('Email').fill(FIXTURE_BUYER.email)
    await page.getByLabel('Password', { exact: true }).fill(FIXTURE_BUYER.password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page).toHaveURL(/\/account$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Account' })).toBeVisible()
    const details = page.getByRole('main')
    await expect(details.getByLabel('Name')).toHaveValue(FIXTURE_BUYER.displayName)
    await expect(details.getByText(FIXTURE_BUYER.email)).toBeVisible()
    await expect(details.getByText('Kawiarnia Bez')).toBeVisible()

    await page.goto('/products/huila-pink-bourbon')
    await expect(page.getByText('excl. VAT').first()).toBeVisible()

    await page.goto('/account')
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/localhost:\d+\/$/)
    await page.goto('/account')
    await expect(page).toHaveURL(/\/login/)
  })
})
