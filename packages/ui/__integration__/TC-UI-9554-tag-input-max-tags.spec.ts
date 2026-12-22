import { expect, test } from '@playwright/test'
import { startTagInputHarnessServer, type TagInputHarnessServer } from './tag-input/server'

let server: TagInputHarnessServer
let pageErrors: Error[] = []

test.beforeAll(async () => {
  server = await startTagInputHarnessServer()
})

test.afterAll(async () => {
  if (server) await server.close()
})

test.beforeEach(async ({ page }) => {
  pageErrors = []
  page.on('pageerror', (error) => {
    pageErrors.push(error)
  })
})

test.afterEach(async () => {
  expect(pageErrors).toEqual([])
})

test.describe('TC-UI-9554: TagInput maxTags overflow handling', () => {
  test('retains overflow addresses with trailing comma, displays limit alert and placeholder, and restores on removal (en)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.url}/?locale=en&mode=quote-cc&initialCount=8&maxTags=10`)

    const input = page.getByLabel('Send a copy to', { exact: true })
    await input.fill('extra1@example.test, extra2@example.test, extra3@example.test, extra4@example.test,')

    await expect(page.getByTestId('tag-count')).toHaveText('10')
    await expect(page.getByRole('button', { name: 'Remove extra1@example.test', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Remove extra2@example.test', exact: true })).toBeVisible()
    await expect(input).toBeDisabled()
    await expect(input).toHaveValue('extra3@example.test, extra4@example.test')
    await expect(page.getByTestId('pending-draft')).toHaveText('extra3@example.test, extra4@example.test')
    await expect(input).toHaveAttribute('placeholder', 'Limit reached (10)')
    const alert = page.getByRole('alert')
    await expect(alert).toHaveText('You can send copies to up to 10 addresses')
    await expect(page.getByText('You can send copies to up to 10 addresses', { exact: true })).toHaveCount(1)

    await page.getByRole('button', { name: 'Remove copy-1@example.test', exact: true }).click()
    await expect(page.getByTestId('tag-count')).toHaveText('9')
    await expect(input).toBeEnabled()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('extra3@example.test, extra4@example.test')
    await expect(input).toHaveAttribute('placeholder', 'Add an e-mail and press Enter')
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.getByRole('status')).toHaveCount(0)
  })

  test('retains trailing overflow address without trailing comma and shows limit alert immediately', async ({ page }) => {
    await page.goto(`${server.url}/?locale=en&mode=quote-cc&initialCount=8&maxTags=10`)

    const input = page.getByLabel('Send a copy to', { exact: true })
    await input.fill('extra1@example.test, extra2@example.test, extra3@example.test')

    await expect(page.getByTestId('tag-count')).toHaveText('10')
    await expect(input).toBeDisabled()
    await expect(input).toHaveValue('extra3@example.test')
    await expect(page.getByRole('alert')).toHaveText('You can send copies to up to 10 addresses')
  })

  test('shows localized default limit status and placeholder in Polish at mobile width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${server.url}/?locale=pl&mode=default&initialCount=9&maxTags=10`)

    const input = page.getByLabel('Tagi', { exact: true })
    await input.fill('ostatni@example.test,')

    await expect(page.getByTestId('tag-count')).toHaveText('10')
    await expect(input).toBeDisabled()
    await expect(input).toHaveValue('')
    await expect(input).toHaveAttribute('placeholder', 'Osiągnięto limit (10)')
    const status = page.getByRole('status')
    await expect(status).toHaveText('Osiągnięto limit tagów (10)')
    const statusId = await status.getAttribute('id')
    expect(statusId).toBeTruthy()
    await expect(input).toHaveAttribute('aria-describedby', statusId!)
    await expect(page.getByRole('alert')).toHaveCount(0)

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(hasHorizontalOverflow).toBe(false)
  })
})
