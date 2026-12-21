import { expect, test } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { fetchJson, setAuthCookie } from './helpers/securityFixtures'
import {
  ENFORCEMENT_POLICIES_PATH,
  createDedicatedPortalOrganization,
  createPortalMfaResetSudoConfig,
  createPortalMfaUserInOrganization,
  createStaffUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  deleteStaffUserInOrganization,
  enrollPortalTotp,
  expectedRecoveryCodeCount,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type PortalUserMfaStatus = { enrolled?: boolean; methods?: unknown[] }
type PolicyListBody = {
  items?: Array<{ id?: string; audience?: string; scope?: string; organizationId?: string | null; isEnforced?: boolean }>
}

const STAFF_FEATURES = [
  'security.*',
  'customer_accounts.*',
  'directory.tenants.view',
  'directory.organizations.view',
]

/**
 * TC-SEC-PORTAL-015 (UI): an administrator resets a customer user's portal MFA from the customer user
 * page (reason + sudo step-up, the status badge drops to "Not enrolled"), and creates a portal-audience
 * enforcement policy through the enforcement form (audience chosen first).
 *
 * The administrator is a dedicated staff user of a dedicated organization, the reset sudo target is
 * pinned to the password method for that organization, and the created policy is scoped to that
 * organization, so neither the shared admin nor concurrently running portal specs are affected. The
 * reset runs before the policy exists so the badge reflects "Not enrolled" rather than an overdue state.
 * Covers: /backend/customer_accounts/users/[id] (portal MFA section widget),
 * /backend/security/enforcement/create, POST /api/security/portal/users/[id]/mfa/reset,
 * POST /api/security/enforcement.
 */
test.describe('TC-SEC-PORTAL-015: admin portal MFA reset and portal policy form', () => {
  test('reset MFA with a reason and sudo, then create a portal-audience policy', async ({ page, request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let staff: DedicatedStaffUser | null = null
    let target: PortalMfaUserFixture | null = null
    let createdPolicyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      staff = await createStaffUserInOrganization(request, organization, STAFF_FEATURES)
      const staffUser = staff
      await createPortalMfaResetSudoConfig(organization, staffUser.id)
      target = await createPortalMfaUserInOrganization(request, organization)
      const targetFixture = target
      await enrollPortalTotp(targetFixture)

      await acknowledgeGlobalNotices(page)
      await setAuthCookie(page, staffUser.token)

      await page.goto(`/backend/customer_accounts/users/${targetFixture.user.id}`)
      const section = page.getByTestId('portal-user-mfa-section')
      await expect(section).toBeVisible({ timeout: 20_000 })
      await expect(section.getByText('Enrolled', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(section.getByTestId('portal-user-mfa-recovery-codes')).toHaveText(String(expectedRecoveryCodeCount()))

      await section.getByRole('button', { name: 'Reset MFA', exact: true }).click()
      const resetDialog = page.getByRole('dialog', { name: 'Reset multi-factor authentication?' })
      await expect(resetDialog).toBeVisible()
      const confirmReset = resetDialog.getByRole('button', { name: 'Reset MFA', exact: true })
      await expect(confirmReset, 'a reason is required before confirming').toBeDisabled()
      await resetDialog.getByLabel('Reason', { exact: true }).fill('TC-SEC-PORTAL-015 lost authenticator')
      await confirmReset.click()

      const sudoDialog = page.getByRole('dialog', { name: 'Confirm sensitive action' })
      await expect(sudoDialog).toBeVisible({ timeout: 15_000 })
      await sudoDialog.locator('#sudo-password').fill(staffUser.password)
      const resetResponse = page.waitForResponse((response) =>
        response.url().endsWith(`/api/security/portal/users/${targetFixture.user.id}/mfa/reset`)
        && response.request().method() === 'POST',
      )
      await sudoDialog.getByRole('button', { name: 'Verify', exact: true }).click()
      expect((await resetResponse).status(), 'the reset call succeeds after the step-up').toBe(200)

      await expect(resetDialog).toBeHidden({ timeout: 15_000 })
      await expect(section.getByText('Not enrolled', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(section.getByText('No verification methods enrolled.')).toBeVisible()
      await expect(section.getByTestId('portal-user-mfa-recovery-codes')).toHaveText('0')
      const statusAfterReset = await fetchJson<PortalUserMfaStatus>(
        request,
        'GET',
        `/api/security/portal/users/${targetFixture.user.id}/mfa/status`,
        { token: staffUser.token },
      )
      expect(statusAfterReset.status).toBe(200)
      expect(statusAfterReset.body.enrolled).toBe(false)

      await setAuthCookie(page, organization.superadminToken)
      await page.goto('/backend/security/enforcement/create')
      const audienceSelect = page.getByTestId('enforcement-audience-select')
      await expect(audienceSelect).toBeVisible({ timeout: 20_000 })
      await audienceSelect.selectOption('portal')
      await expect(page.getByTestId('enforcement-portal-deadline-hint')).toBeVisible()
      await page.locator('select').filter({ has: page.locator('option[value="organisation"]') }).selectOption('organisation')
      await page.locator('#enforcement-tenant-id').selectOption(organization.tenantId, { timeout: 15_000 })
      await page.locator('#enforcement-organization-id').selectOption(organization.organizationId, { timeout: 15_000 })

      const createResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === ENFORCEMENT_POLICIES_PATH && response.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).first().click()
      const created = await createResponse
      expect(created.status(), 'the form creates the policy').toBe(201)
      const createdBody = (await created.json()) as { id?: string }
      createdPolicyId = createdBody.id ?? null
      expect(createdPolicyId).toBeTruthy()
      await page.waitForURL(/\/backend\/security\/enforcement$/, { timeout: 15_000 })

      const portalPolicies = await fetchJson<PolicyListBody>(
        request,
        'GET',
        `${ENFORCEMENT_POLICIES_PATH}?audience=portal`,
        { token: staffUser.token },
      )
      expect(portalPolicies.status).toBe(200)
      expect(portalPolicies.body.items ?? []).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: createdPolicyId,
          audience: 'portal',
          scope: 'organisation',
          organizationId: organization.organizationId,
          isEnforced: true,
        }),
      ]))
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, createdPolicyId)
      await deletePortalMfaUserInOrganization(request, organization, target)
      await deleteStaffUserInOrganization(request, organization, staff)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
