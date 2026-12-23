import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = {
  dependsOnModules: ['auth', 'privacy', 'data_exit'],
}

test('TC-PRIVACY-NAV-001: Data Exit and retention share one Settings group', async ({ page }) => {
  await login(page, 'superadmin')
  await page.goto('/backend/privacy')
  await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')

  const sidebar = page.getByTestId('appshell-section-sidebar')
  const group = sidebar.getByRole('button', { name: 'Data & compliance', exact: true })
  await expect(group).toHaveCount(1)
  if (await group.getAttribute('aria-expanded') === 'false') await group.click()

  await expect(sidebar.getByRole('link', { name: 'Data exit', exact: true })).toBeVisible()
  await expect(sidebar.getByRole('link', { name: 'Data retention', exact: true })).toBeVisible()
})
