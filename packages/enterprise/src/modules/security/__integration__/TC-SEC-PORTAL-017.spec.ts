import { expect, test } from '@playwright/test'
import { generateTotpCode } from './helpers/securityFixtures'
import {
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  expectedRecoveryCodeCount,
  submitPortalSignInForm,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

/**
 * TC-SEC-PORTAL-017 (UI): with an enforced portal policy and no deadline, password sign-in lands on the
 * forced-enrolment stepper; after confirming an authenticator the recovery codes are shown and Continue
 * stays disabled until "I have saved these codes" is ticked, then lands on the dashboard.
 *
 * The policy is scoped to a dedicated organization whose only customer user is this spec's fixture, so
 * no other portal spec is forced to enrol.
 * Covers: /{orgSlug}/portal/login → /{orgSlug}/portal/mfa/setup → /{orgSlug}/portal/dashboard.
 */
test.describe('TC-SEC-PORTAL-017: forced-enrolment stepper on the portal', () => {
  test('enrol an authenticator and confirm the saved recovery codes before continuing', async ({ page, request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        enforcementDeadline: null,
      })
      const orgSlug = organization.orgSlug

      await submitPortalSignInForm(page, orgSlug, { email: fixture.user.email, password: fixture.user.password })
      await page.waitForURL(new RegExp(`/${orgSlug}/portal/mfa/setup`), { timeout: 15_000 })
      const setupPage = page.getByTestId('portal-mfa-setup')
      await expect(setupPage).toBeVisible({ timeout: 15_000 })
      await expect(page.getByRole('heading', { name: 'Set up two-step verification' })).toBeVisible()

      await setupPage.getByRole('button', { name: 'Authenticator app' }).click()
      const secretField = page.getByTestId('portal-mfa-totp-secret')
      await expect(secretField).toBeVisible({ timeout: 15_000 })
      const secret = await secretField.inputValue()
      expect(secret.length, 'manual-entry key is shown').toBeGreaterThan(0)
      await page.getByLabel('6-digit code', { exact: true }).fill(generateTotpCode(secret))
      await page.getByTestId('portal-mfa-totp-setup').getByRole('button', { name: 'Confirm', exact: true }).click()

      const codesCard = page.getByTestId('portal-mfa-recovery-codes')
      await expect(codesCard).toBeVisible({ timeout: 15_000 })
      await expect(codesCard.getByRole('listitem')).toHaveCount(expectedRecoveryCodeCount())
      const continueButton = setupPage.getByRole('button', { name: 'Continue', exact: true })
      await expect(continueButton, 'Continue is blocked until the codes are confirmed as saved').toBeDisabled()

      await page.getByLabel('I have saved these codes somewhere safe').check()
      await expect(continueButton).toBeEnabled()
      await continueButton.click()

      await page.waitForURL(new RegExp(`/${orgSlug}/portal/dashboard`), { timeout: 15_000 })
      await expect(page.getByTestId('portal-nav-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })
      await expect(page.getByRole('link', { name: 'Log In' })).toHaveCount(0)
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
