import { expect, test, type Page, type Response } from '@playwright/test'
import { fetchJson, generateNextTotpCode, generateTotpCode } from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaResetSudoConfig,
  createPortalMfaUserInOrganization,
  createStaffUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  deleteStaffUserInOrganization,
  enrollPortalTotp,
  expectedMfaMaxAttempts,
  expectedRecoveryCodeCount,
  invalidTotpCode,
  obtainPortalMfaResetSudoToken,
  submitPortalSignInForm,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type PortalChallengeBody = {
  challengeId?: string
  step?: string
}

const CHALLENGE_PATH = `${PORTAL_MFA_BASE_PATH}/challenge`

function waitForChallengeResponse(page: Page): Promise<Response> {
  return page.waitForResponse(
    (response) => new URL(response.url()).pathname === CHALLENGE_PATH && response.request().method() === 'GET',
    { timeout: 20_000 },
  )
}

async function readFreshChallenge(response: Response, label: string): Promise<PortalChallengeBody> {
  expect(response.status(), `${label}: GET challenge status`).toBe(200)
  expect(response.headers()['cache-control'], `${label}: GET challenge is never cached`).toBe('private, no-store')
  const body: PortalChallengeBody = await response.json().catch(() => ({}))
  expect(typeof body.challengeId, `${label}: challengeId`).toBe('string')
  expect(body.challengeId?.length ?? 0, `${label}: challengeId`).toBeGreaterThan(0)
  return body
}

async function signInToFreshChallenge(
  page: Page,
  orgSlug: string,
  credentials: { email: string; password: string },
  label: string,
): Promise<PortalChallengeBody> {
  const challengeResponse = waitForChallengeResponse(page)
  await submitPortalSignInForm(page, orgSlug, credentials)
  await page.waitForURL(new RegExp(`/${orgSlug}/portal/mfa/challenge`), { timeout: 15_000 })
  const challenge = await readFreshChallenge(await challengeResponse, label)
  expect(challenge.step, `${label}: step`).toBe('challenge')
  await expect(page.getByLabel('Verification code', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('portal-mfa-challenge-expired')).toHaveCount(0)
  return challenge
}

async function verifyCodeAndExpectDashboard(page: Page, orgSlug: string, code: string): Promise<void> {
  await page.getByLabel('Verification code', { exact: true }).fill(code)
  await page.getByRole('button', { name: 'Verify', exact: true }).click()
  await page.waitForURL(new RegExp(`/${orgSlug}/portal/dashboard`), { timeout: 15_000 })
  await expect(page.getByTestId('portal-nav-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })
  await expect(page.getByRole('link', { name: 'Log In' })).toHaveCount(0)
}

async function logOutThroughPortalUi(page: Page, orgSlug: string): Promise<void> {
  await page.getByRole('button', { name: 'Log Out', exact: true }).click()
  await page.waitForURL(new RegExp(`/${orgSlug}/portal/login`), { timeout: 15_000 })
}

/**
 * TC-SEC-PORTAL-017 (UI): with an enforced portal policy and no deadline, password sign-in lands on the
 * forced-enrolment stepper; after confirming an authenticator the recovery codes are shown and Continue
 * stays disabled until "I have saved these codes" is ticked, then lands on the dashboard.
 *
 * Regression for #12415 (stale challenge from the browser HTTP cache), always in the same browser context:
 * - after enrolment the user logs out and signs in again; the challenge page's own GET /challenge is
 *   `private, no-store`, carries a new challenge id (not the enrolment one), shows the code field, and
 *   the authenticator code signs in;
 * - after spending a challenge with wrong codes (expired screen) and reloading the page (GET /challenge
 *   answers 410 `private, no-store`), an admin MFA reset (which clears the failed-attempt lockout) and
 *   re-enrolment, a later sign-in gets a fresh 200 challenge and the code field instead of the cached
 *   expired screen, and the new authenticator code signs in.
 *
 * Each test uses a dedicated organization whose only customer user is its fixture, so the policy forces
 * no other portal spec to enrol.
 * Covers: /{orgSlug}/portal/login → /{orgSlug}/portal/mfa/setup → /{orgSlug}/portal/dashboard →
 * /{orgSlug}/portal/mfa/challenge, and GET /api/security/portal/mfa/challenge as fetched by the browser.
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
      const credentials = { email: fixture.user.email, password: fixture.user.password }

      const enrolmentChallengeResponse = waitForChallengeResponse(page)
      await submitPortalSignInForm(page, orgSlug, credentials)
      await page.waitForURL(new RegExp(`/${orgSlug}/portal/mfa/setup`), { timeout: 15_000 })
      const enrolmentChallenge = await readFreshChallenge(await enrolmentChallengeResponse, 'forced enrolment')
      expect(enrolmentChallenge.step, 'forced enrolment: step').toBe('enroll')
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

      await logOutThroughPortalUi(page, orgSlug)
      const laterChallenge = await signInToFreshChallenge(page, orgSlug, credentials, 'sign-in after enrolment')
      expect(laterChallenge.challengeId, 'the later sign-in gets a new challenge').not.toBe(enrolmentChallenge.challengeId)
      await verifyCodeAndExpectDashboard(page, orgSlug, generateNextTotpCode(secret))
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })

  test('a later sign-in after a spent challenge and an admin MFA reset shows a fresh code field in the same browser', async ({ page, request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let staff: DedicatedStaffUser | null = null
    let fixture: PortalMfaUserFixture | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      staff = await createStaffUserInOrganization(request, organization, ['security.portal_mfa.reset'])
      await createPortalMfaResetSudoConfig(organization, staff.id)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const orgSlug = organization.orgSlug
      const enrollment = await enrollPortalTotp(fixture)
      const credentials = { email: fixture.user.email, password: fixture.user.password }

      const spentChallenge = await signInToFreshChallenge(page, orgSlug, credentials, 'first sign-in')
      const maxAttempts = expectedMfaMaxAttempts()
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await page.getByLabel('Verification code', { exact: true }).fill(invalidTotpCode(enrollment.secret))
        await page.getByRole('button', { name: 'Verify', exact: true }).click()
        if (attempt < maxAttempts) {
          await expect(page.getByText(`Attempts remaining: ${maxAttempts - attempt}.`)).toBeVisible({ timeout: 15_000 })
        }
      }
      const expiredScreen = page.getByTestId('portal-mfa-challenge-expired')
      await expect(expiredScreen).toBeVisible({ timeout: 15_000 })
      await expect(expiredScreen.getByText('Your sign-in expired')).toBeVisible()

      const reloadedChallengeResponse = waitForChallengeResponse(page)
      await page.reload({ waitUntil: 'domcontentloaded' })
      const reloadedChallenge = await reloadedChallengeResponse
      expect(reloadedChallenge.status(), 'the spent challenge answers 410 after a reload').toBe(410)
      expect(reloadedChallenge.headers()['cache-control'], 'the 410 is never cached').toBe('private, no-store')
      await expect(expiredScreen).toBeVisible({ timeout: 15_000 })

      const sudoToken = await obtainPortalMfaResetSudoToken(request, staff)
      const reset = await fetchJson<{ ok?: boolean }>(request, 'POST', `/api/security/portal/users/${fixture.user.id}/mfa/reset`, {
        token: staff.token,
        headers: { 'x-sudo-token': sudoToken },
        data: { reason: 'TC-SEC-PORTAL-017 locked out after a spent challenge' },
      })
      expect(reset.status, 'admin MFA reset clears the lockout').toBe(200)
      const reEnrollment = await enrollPortalTotp(fixture)

      await expiredScreen.getByRole('link', { name: 'Back to sign in' }).click()
      await page.waitForURL(new RegExp(`/${orgSlug}/portal/login`), { timeout: 15_000 })
      const freshChallenge = await signInToFreshChallenge(page, orgSlug, credentials, 'sign-in after the 410')
      expect(freshChallenge.challengeId, 'the later sign-in gets a new challenge').not.toBe(spentChallenge.challengeId)
      await verifyCodeAndExpectDashboard(page, orgSlug, generateNextTotpCode(reEnrollment.secret))
    } finally {
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteStaffUserInOrganization(request, organization, staff)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
