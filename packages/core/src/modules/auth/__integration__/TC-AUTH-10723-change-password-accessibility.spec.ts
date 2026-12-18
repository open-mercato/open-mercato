import { expect, test, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { optionalModules: ['security'] }

async function openSecurityPasswordDialog(page: Page): Promise<Locator> {
  await expect(page).toHaveURL(/\/backend\/profile\/security$/)
  const dialog = page.getByRole('dialog', { name: 'Change password', exact: true })
  const openDialog = page.getByRole('button', { name: 'Change password', exact: true })
  await expect(async () => {
    await openDialog.click()
    await expect(dialog).toBeVisible({ timeout: 2_000 })
  }).toPass()
  return dialog
}

test('change password identifies each input and exposes the new password requirements', async ({ page, request }) => {
  const securityProbe = await request.get('/api/security/mfa')
  const securityEnabled = securityProbe.status() !== 404
  await login(page)
  await page.goto('/backend/profile/change-password')

  const form = securityEnabled ? await openSecurityPasswordDialog(page) : page.locator('body')
  const currentPassword = form.getByLabel('Current password', { exact: true })
  const newPassword = form.getByLabel('New password', { exact: true })
  const confirmPassword = form.getByLabel('Confirm new password', { exact: true })

  await expect(currentPassword).toHaveAttribute('autocomplete', 'current-password')
  await expect(newPassword).toHaveAttribute('autocomplete', 'new-password')
  await expect(confirmPassword).toHaveAttribute('autocomplete', 'new-password')
  await expect(newPassword).toHaveAccessibleDescription(/^Password requirements:?\s+\S/)
})
