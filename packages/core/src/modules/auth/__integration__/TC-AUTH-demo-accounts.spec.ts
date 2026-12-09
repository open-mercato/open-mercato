import { expect, test } from '@playwright/test'

test('registers the demo account route without caching the result', async ({ request }) => {
  const response = await request.get('/api/auth/demo-accounts')
  expect(response.ok()).toBe(true)
  expect(response.headers()['cache-control']).toContain('no-store')
  expect(await response.json()).toMatchObject({ accounts: expect.any(Array) })
})

test('fills the login form from a demo account returned by the route', async ({ page }) => {
  const account = { role: 'employee', email: 'demo-employee@example.test', password: 'demo-fixture-password' }
  await page.route('**/api/auth/demo-accounts', async (route) => {
    await route.fulfill({ json: { accounts: [account] } })
  })

  await page.goto('/login')
  await page.getByTestId('login-demo-accounts').getByRole('button').click()
  await expect(page.locator('input[name="email"]')).toHaveValue(account.email)
  await expect(page.locator('input[name="password"]')).toHaveValue(account.password)
})
