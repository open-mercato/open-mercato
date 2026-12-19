import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-CAT-11671: Price kinds table (/backend/config/catalog) and AI category
 * suggestions table (/backend/catalog/category-suggestions) mount DataTable
 * with stable perspective table IDs so UMES DataTable extension spots resolve.
 *
 * Issue: https://github.com/open-mercato/open-mercato/issues/11671
 */
test.describe('TC-CAT-11671: Catalog DataTable extension spots', () => {
  test('renders Price kinds and AI category suggestions tables with perspective controls and no console errors', async ({ page }) => {
    test.slow()
    const consoleErrors: string[] = []
    page.on('pageerror', (err) => consoleErrors.push(err.message))

    await login(page, 'admin')

    await page.goto('/backend/config/catalog')
    await expect(page.getByRole('heading', { name: /price kinds|rodzaje cen/i })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: /add price kind|dodaj rodzaj ceny/i })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: /views|widoki/i }).first()).toBeVisible({ timeout: 15_000 })

    await page.goto('/backend/catalog/category-suggestions')
    await expect(page.getByRole('heading', { name: /ai category suggestions|sugestie kategorii ai/i })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: /views|widoki/i }).first()).toBeVisible({ timeout: 15_000 })

    expect(consoleErrors).toEqual([])
  })
})
