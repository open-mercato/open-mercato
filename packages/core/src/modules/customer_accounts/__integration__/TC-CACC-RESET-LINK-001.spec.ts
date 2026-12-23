import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCustomerUserFixture,
  customerTestPassword,
  deleteCustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

export const integrationMeta = {
  dependsOnModules: ['portal'],
}

test('TC-CACC-RESET-LINK-001: staff can copy a working password reset link', async ({ page, request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const customer = await createCustomerUserFixture(request, adminToken)
  const newPassword = customerTestPassword()

  try {
    await login(page, 'admin')
    await page.goto(`/backend/customer_accounts/users/${customer.id}`)
    await page.getByRole('button', { name: 'Send Reset Link' }).click()
    const resetLink = page.getByText(/^https?:\/\/.*\/reset-password\?token=/)
    await expect(resetLink).toBeVisible()
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.getByRole('button', { name: 'Copy', exact: true }).click()
    const displayedLink = await resetLink.innerText()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(displayedLink)
    const resetUrl = new URL(displayedLink)
    expect(resetUrl.pathname).toMatch(/^\/[^/]+\/portal\/reset-password$/)

    await page.goto(resetUrl.href)
    const password = page.getByLabel('New Password', { exact: true })
    await expect(password).toBeEnabled()
    await password.fill(newPassword)
    await page.getByLabel('Confirm New Password', { exact: true }).fill(newPassword)
    await page.getByRole('button', { name: 'Reset Password', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Password Reset Complete' })).toBeVisible()
  } finally {
    await deleteCustomerUserFixture(request, adminToken, customer.id)
  }
})
