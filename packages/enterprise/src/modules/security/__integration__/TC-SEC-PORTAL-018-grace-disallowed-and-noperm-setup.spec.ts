import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { generateTotpCode } from './helpers/securityFixtures'
import {
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  enrollPortalTotp,
  expectedRecoveryCodeCount,
  readPortalMfaStatus,
  setPortalSessionCookies,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

/**
 * TC-SEC-PORTAL-018: QA regression coverage for:
 * - #11724: grace-period warning banner renders on dashboard and security when a customer has an
 *   active disallowed method (enrolled: true, compliant: false) inside a future deadline window.
 * - #11731: customers lacking `portal.security.mfa.manage` keep seeing Access Denied on /portal/security,
 *   while the grace banner "Set up now" CTA routes them to /portal/mfa/setup where they can enrol with
 *   re-authentication before the deadline.
 * - #11729: StepIndicator on /portal/mfa/setup does not emit invalid `aria-orientation` on `<ol>`.
 */
test.describe('TC-SEC-PORTAL-018: grace notice for disallowed methods and non-manager grace enrolment', () => {
  test('shows the grace notice for a customer enrolled only in a disallowed method', async ({ page, request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const enrollment = await enrollPortalTotp(fixture)
      const futureDeadline = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        allowedMethods: ['passkey'],
        enforcementDeadline: futureDeadline,
      })

      const status = await withCredentialIsolatedRequest((portal) => readPortalMfaStatus(portal, enrollment.session))
      expect(status.enrolled).toBe(true)
      expect(status.enforced).toBe(true)
      expect(status.compliant).toBe(false)
      expect(status.deadline).toBeTruthy()

      await setPortalSessionCookies(page.context(), enrollment.session)
      await page.goto(`/${organization.orgSlug}/portal/dashboard`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('portal-mfa-grace-notice')).toBeVisible({ timeout: 15_000 })

      await page.goto(`/${organization.orgSlug}/portal/security`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('portal-security-page')).toBeVisible({ timeout: 15_000 })
      await expect(page.getByTestId('portal-mfa-grace-notice')).toBeVisible({ timeout: 15_000 })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })

  test('routes customers without portal.security.mfa.manage from grace CTA to /mfa/setup and completes enrolment', async ({ page, request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization, [])
      const customerFixture = fixture
      const futureDeadline = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        allowedMethods: ['totp'],
        enforcementDeadline: futureDeadline,
      })

      const session = await withCredentialIsolatedRequest((portal) =>
        portalLogin(portal, {
          email: customerFixture.user.email,
          password: customerFixture.user.password,
          tenantId: customerFixture.tenantId,
        }),
      )
      const statusBefore = await withCredentialIsolatedRequest((portal) => readPortalMfaStatus(portal, session))
      expect(statusBefore.enrolled).toBe(false)
      expect(statusBefore.enforced).toBe(true)
      expect(statusBefore.compliant).toBe(false)
      expect(statusBefore.canManage).toBe(false)

      await setPortalSessionCookies(page.context(), session)

      // Direct navigation to /portal/security remains forbidden for non-managers.
      await page.goto(`/${organization.orgSlug}/portal/security`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Access Denied')).toBeVisible({ timeout: 15_000 })

      // Dashboard grace banner CTA leads to /portal/mfa/setup, not Access Denied.
      await page.goto(`/${organization.orgSlug}/portal/dashboard`, { waitUntil: 'domcontentloaded' })
      const graceNotice = page.getByTestId('portal-mfa-grace-notice')
      await expect(graceNotice).toBeVisible({ timeout: 15_000 })
      const setupLink = graceNotice.getByRole('link', { name: 'Set up now' })
      await expect(setupLink).toHaveAttribute('href', `/${organization.orgSlug}/portal/mfa/setup`)
      await setupLink.click()

      await page.waitForURL(new RegExp(`/${organization.orgSlug}/portal/mfa/setup`), { timeout: 15_000 })
      await expect(page.getByTestId('portal-mfa-setup')).toBeVisible({ timeout: 15_000 })

      // StepIndicator <ol> must not emit invalid aria-orientation (#11729).
      const stepIndicator = page.locator('[data-slot="step-indicator"]')
      await expect(stepIndicator).toBeVisible()
      await expect(stepIndicator).not.toHaveAttribute('aria-orientation', /.+/)

      await page.getByRole('button', { name: 'Authenticator app' }).click()
      const reauthDialog = page.getByRole('dialog')
      await expect(reauthDialog).toBeVisible({ timeout: 15_000 })
      await reauthDialog.getByLabel('Current password', { exact: true }).fill(customerFixture.user.password)
      await reauthDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(reauthDialog).toBeHidden({ timeout: 15_000 })

      const secretField = page.getByTestId('portal-mfa-totp-secret')
      await expect(secretField).toBeVisible({ timeout: 15_000 })
      const secret = await secretField.inputValue()
      expect(secret.length).toBeGreaterThan(0)

      await page.getByLabel('6-digit code', { exact: true }).fill(generateTotpCode(secret))
      await page.getByTestId('portal-mfa-totp-setup').getByRole('button', { name: 'Confirm', exact: true }).click()

      const codesCard = page.getByTestId('portal-mfa-recovery-codes')
      await expect(codesCard).toBeVisible({ timeout: 15_000 })
      expect(await codesCard.getByRole('listitem').count()).toBe(expectedRecoveryCodeCount())
      await page.getByRole('checkbox').click()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()

      await page.waitForURL(new RegExp(`/${organization.orgSlug}/portal/dashboard`), { timeout: 15_000 })
      const statusAfter = await withCredentialIsolatedRequest((portal) => readPortalMfaStatus(portal, session))
      expect(statusAfter.enrolled).toBe(true)
      expect(statusAfter.compliant).toBe(true)
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
