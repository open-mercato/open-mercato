import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { generateNextTotpCode } from './helpers/securityFixtures'
import {
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  enrollPortalTotp,
  fetchAdminOrganizationSlug,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

async function signInToChallenge(page: Page, orgSlug: string, fixture: PortalMfaUserFixture): Promise<void> {
  await page.context().clearCookies()
  await page.goto(`/${orgSlug}/portal/login`, { waitUntil: 'domcontentloaded' })
  const emailInput = page.getByLabel('Email', { exact: true })
  await expect(emailInput).toBeVisible({ timeout: 15_000 })
  await expect
    .poll(
      () => emailInput.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactFiber'))),
      { timeout: 15_000 },
    )
    .toBe(true)
  await emailInput.fill(fixture.user.email)
  await page.getByLabel('Password', { exact: true }).fill(fixture.user.password)
  await expect(emailInput).toHaveValue(fixture.user.email)
  await page.getByRole('button', { name: 'Log In', exact: true }).click()
  await page.waitForURL(new RegExp(`/${orgSlug}/portal/mfa/challenge`), { timeout: 15_000 })
  await expect(page.getByRole('heading', { name: 'Two-step verification' })).toBeVisible({ timeout: 15_000 })
}

async function expectDashboard(page: Page, orgSlug: string): Promise<void> {
  await page.waitForURL(new RegExp(`/${orgSlug}/portal/dashboard`), { timeout: 15_000 })
  await expect(page.getByTestId('portal-nav-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })
  await expect(page.getByRole('link', { name: 'Log In' })).toHaveCount(0)
}

test.describe('TC-SEC-PORTAL-013: portal sign-in UI goes through the MFA challenge', () => {
  test('password sign-in lands on the challenge and a TOTP code reaches the dashboard', async ({ page, request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      const orgSlug = await fetchAdminOrganizationSlug(request, adminToken)
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrollment = await enrollPortalTotp(fixture)

      await signInToChallenge(page, orgSlug, fixture)
      await page.getByLabel('Verification code', { exact: true }).fill(generateNextTotpCode(enrollment.secret))
      await page.getByRole('button', { name: 'Verify', exact: true }).click()

      await expectDashboard(page, orgSlug)
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })

  test('the recovery-code option under More options completes the sign-in', async ({ page, request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      const orgSlug = await fetchAdminOrganizationSlug(request, adminToken)
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrollment = await enrollPortalTotp(fixture)
      const recoveryCode = enrollment.recoveryCodes[0]
      expect(recoveryCode, 'enrolment returned recovery codes').toBeTruthy()

      await signInToChallenge(page, orgSlug, fixture)
      await page.getByRole('button', { name: 'More options' }).click()
      await page.getByRole('button', { name: '2FA recovery code', exact: true }).click()
      await page.getByLabel('Recovery code', { exact: true }).fill(recoveryCode as string)
      await page.getByRole('button', { name: 'Verify', exact: true }).click()

      await expectDashboard(page, orgSlug)
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
