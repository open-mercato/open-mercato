import { expect, test, type Page } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { generateNextTotpCode, generateTotpCode } from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserFixture,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserFixture,
  deletePortalMfaUserInOrganization,
  enrollPortalTotp,
  expectedRecoveryCodeCount,
  fetchAdminOrganizationSlug,
  portalSessionFetch,
  readPortalMethods,
  setPortalSessionCookies,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

async function readDisplayedRecoveryCodes(page: Page): Promise<string[]> {
  const codesCard = page.getByTestId('portal-mfa-recovery-codes')
  await expect(codesCard).toBeVisible({ timeout: 15_000 })
  const codes = await codesCard.getByRole('listitem').allInnerTexts()
  return codes.map((code) => code.trim())
}

test.describe('TC-SEC-PORTAL-014: portal security page manages the second factor', () => {
  test('add an authenticator after password re-auth, see recovery codes, regenerate with password re-auth and remove with code re-auth', async ({ page, request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      const orgSlug = await fetchAdminOrganizationSlug(request, adminToken)
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const signedInFixture = fixture
      const session = await withCredentialIsolatedRequest((portal) =>
        portalLogin(portal, {
          email: signedInFixture.user.email,
          password: signedInFixture.user.password,
          tenantId: signedInFixture.tenantId,
        }),
      )
      await setPortalSessionCookies(page.context(), session)

      await withCredentialIsolatedRequest(async (portal) => {
        const beforeEnrollment = await portalSessionFetch(
          portal, 'POST', `${PORTAL_MFA_BASE_PATH}/recovery-codes/regenerate`, session, {},
        )
        expect(beforeEnrollment.status()).toBe(400)
        await expect(beforeEnrollment.json()).resolves.not.toHaveProperty('recoveryCodes')
      })

      await page.goto(`/${orgSlug}/portal/security`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('portal-security-page')).toBeVisible({ timeout: 15_000 })
      await expect(page.getByTestId('portal-mfa-method-row')).toHaveCount(0)

      await page.getByRole('button', { name: 'Add authenticator app' }).click()
      const addDialog = page.getByRole('dialog')
      await expect(addDialog).toBeVisible()
      await expect(addDialog.getByText('Enter your current password to add your first verification method.')).toBeVisible()
      await addDialog.getByLabel('Current password', { exact: true }).fill(signedInFixture.user.password)
      await addDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(addDialog).toBeHidden({ timeout: 15_000 })
      const secretField = page.getByTestId('portal-mfa-totp-secret')
      await expect(secretField).toBeVisible({ timeout: 15_000 })
      const secret = await secretField.inputValue()
      expect(secret.length, 'manual-entry key is shown').toBeGreaterThan(0)

      await page.getByLabel('6-digit code', { exact: true }).fill(generateTotpCode(secret))
      await page.getByTestId('portal-mfa-totp-setup').getByRole('button', { name: 'Confirm', exact: true }).click()

      const initialCodes = await readDisplayedRecoveryCodes(page)
      expect(initialCodes).toHaveLength(expectedRecoveryCodeCount())
      await expect(page.getByText('Verification method added.')).toBeVisible()
      await expect(page.getByTestId('portal-mfa-method-row')).toHaveCount(1)
      await expect(page.getByTestId('portal-mfa-recovery-remaining')).toContainText(String(expectedRecoveryCodeCount()))
      await page.getByRole('button', { name: 'Done', exact: true }).click()
      await expect(page.getByTestId('portal-mfa-recovery-codes')).toHaveCount(0)

      await page.getByRole('button', { name: 'Regenerate', exact: true }).click()
      const regenerateDialog = page.getByRole('dialog')
      await expect(regenerateDialog).toBeVisible()
      await regenerateDialog.getByRole('button', { name: 'Use my password instead' }).click()
      await regenerateDialog.getByLabel('Current password', { exact: true }).fill(signedInFixture.user.password)
      await regenerateDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(regenerateDialog).toBeHidden({ timeout: 15_000 })

      const regeneratedCodes = await readDisplayedRecoveryCodes(page)
      expect(regeneratedCodes).toHaveLength(expectedRecoveryCodeCount())
      expect(regeneratedCodes.some((code) => initialCodes.includes(code)), 'regenerated codes replace the old set').toBe(false)
      await expect(page.getByText('New recovery codes generated. Your old codes no longer work.')).toBeVisible()
      await page.getByRole('button', { name: 'Done', exact: true }).click()

      await page.getByRole('button', { name: /^Remove / }).click()
      const removeDialog = page.getByRole('dialog')
      await expect(removeDialog).toBeVisible()
      await removeDialog.getByLabel('Verification code', { exact: true }).fill(generateNextTotpCode(secret))
      await removeDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(removeDialog).toBeHidden({ timeout: 15_000 })

      await expect(page.getByText('Verification method removed.')).toBeVisible()
      await expect(page.getByTestId('portal-mfa-method-row')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Add authenticator app' })).toBeVisible()
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })

  test('the last method cannot be removed while a portal policy enforces MFA', async ({ page, request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const enrollment = await enrollPortalTotp(fixture)
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        enforcementDeadline: null,
      })

      const before = await readPortalMethods(request, enrollment.session)
      expect(before.methods ?? []).toHaveLength(1)
      const methodId = before.methods?.[0]?.id
      expect(typeof methodId, 'the enrolled method id').toBe('string')

      const removal = await portalSessionFetch(
        request,
        'DELETE',
        `${PORTAL_MFA_BASE_PATH}/methods/${methodId as string}`,
        enrollment.session,
        { reauth: { currentPassword: fixture.user.password } },
      )
      expect(removal.status(), 'removing the last method under enforcement is refused').toBe(409)
      const after = await readPortalMethods(request, enrollment.session)
      expect(after.methods ?? [], 'the method is kept').toHaveLength(1)

      await setPortalSessionCookies(page.context(), enrollment.session)
      await page.goto(`/${organization.orgSlug}/portal/security`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('portal-security-page')).toBeVisible({ timeout: 15_000 })
      await expect(page.getByTestId('portal-mfa-method-row')).toHaveCount(1)
      await expect(page.getByRole('button', { name: /^Remove / }), 'the security page disables removal').toBeDisabled()
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
