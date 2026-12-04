import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

test('a failed second page of rule sets keeps the way back to the first page', async ({ page }) => {
  await login(page, 'superadmin')
  const ruleSet = {
    id: '7dd35a7a-1e79-447a-b994-000000000001',
    setId: 'qa-set',
    setName: 'Synthetic rules',
    enabled: true,
  }
  await page.route('**/api/business_rules/sets?**', (route) => {
    const requestedPage = new URL(route.request().url()).searchParams.get('page')
    return route.fulfill(requestedPage === '2'
      ? { status: 503, json: { error: 'Synthetic outage' } }
      : { json: { items: [ruleSet], total: 21, totalPages: 2 } })
  })
  await page.goto('/backend/sets')
  const main = page.getByRole('main')
  const row = main.getByText('Synthetic rules', { exact: true }).first()
  await expect(row).toBeVisible()
  await main.getByRole('button', { name: 'Next page', exact: true }).click()
  await expect(main.getByRole('table').getByRole('alert')).toHaveText('Failed to load rule sets', { timeout: 20_000 })
  await expect(main.getByRole('button', { name: 'Next page' })).toHaveCount(0)
  await main.getByRole('button', { name: 'Previous page', exact: true }).click({ timeout: 5_000 })
  await expect(row).toBeVisible()
  await expect(main.getByRole('alert')).toHaveCount(0)
})
