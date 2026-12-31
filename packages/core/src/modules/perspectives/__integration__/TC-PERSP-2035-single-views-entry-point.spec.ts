import { test, expect } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { isStandaloneIntegration } from '@open-mercato/core/helpers/integration/standaloneEnv'

export const integrationMeta = {
  dependsOnModules: ['perspectives', 'auth', 'customers', 'sales'],
}

/**
 * TC-PERSP-2035-001: DataTable pages expose a single labeled "Views" entry point
 * for opening the Views / column customization panel and no longer render the
 * duplicate three-dot "Customize columns" icon button alongside it (issue #2035).
 */
const TARGET_PAGES = [
  { name: 'Users', path: '/backend/users' },
  { name: 'Companies', path: '/backend/customers/companies' },
  { name: 'Sales Quotes', path: '/backend/sales/quotes' },
] as const

test.describe('TC-PERSP-2035: single table view customization entry point', () => {
  for (const target of TARGET_PAGES) {
    test(`${target.name} renders one Views button, no Customize columns button, and opens the Views sidebar`, async ({ page }) => {
      test.skip(isStandaloneIntegration(), 'Standalone smoke runs omit this monorepo-only DataTable toolbar check.')

      await login(page, 'admin')
      await page.goto(target.path, { waitUntil: 'domcontentloaded' })
      await page
        .getByText('Loading table', { exact: false })
        .waitFor({ state: 'hidden', timeout: 15_000 })
        .catch(() => {})

      const viewsButtons = page.getByTestId('data-table-open-views-sidebar')
      await expect(viewsButtons, `${target.name} should show exactly one Views button`).toHaveCount(1, { timeout: 15_000 })
      await expect(viewsButtons.first()).toBeVisible()

      await expect(
        page.getByRole('button', { name: /Customize columns|Dostosuj kolumny/i }),
        `${target.name} must not render the duplicate Customize columns three-dot button`,
      ).toHaveCount(0)

      await viewsButtons.first().click()
      const closeButton = page.getByRole('button', { name: 'Close', exact: true })
      await expect(closeButton, `${target.name} Views button should open the Views sidebar`).toBeVisible({ timeout: 10_000 })
      await closeButton.click()
      await expect(closeButton).toBeHidden({ timeout: 5_000 })
    })
  }
})
