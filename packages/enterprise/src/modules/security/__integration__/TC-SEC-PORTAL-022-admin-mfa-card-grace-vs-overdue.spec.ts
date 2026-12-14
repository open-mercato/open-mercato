import { expect, test } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { fetchJson, setAuthCookie } from './helpers/securityFixtures'
import {
  ENFORCEMENT_POLICIES_PATH,
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserInOrganization,
  createStaffUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  deleteStaffUserInOrganization,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type PortalUserMfaStatus = {
  enrolled?: boolean
  enforced?: boolean
  compliant?: boolean
  deadline?: string | null
}

/**
 * TC-SEC-PORTAL-022 (UI + API): QA regression coverage for #11732:
 * - GET /api/security/portal/users/[id]/mfa/status exposes `deadline`.
 * - On `/backend/customer_accounts/users/[id]`, an unenrolled customer under a future enforcement
 *   deadline displays `Pending` (not `Overdue`), and switches to `Overdue` once the deadline has passed.
 */
test.describe('TC-SEC-PORTAL-022: admin customer MFA card shows Pending during grace and Overdue after deadline', () => {
  test('renders Pending before the grace deadline and Overdue once expired', async ({ page, request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let staff: DedicatedStaffUser | null = null
    let customer: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      staff = await createStaffUserInOrganization(request, organization, [
        'security.portal_mfa.reset',
        'customer_accounts.view',
      ])
      customer = await createPortalMfaUserInOrganization(request, organization)
      const futureDeadline = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        enforcementDeadline: futureDeadline,
      })

      const statusDuringGrace = await fetchJson<PortalUserMfaStatus>(
        request,
        'GET',
        `/api/security/portal/users/${customer.user.id}/mfa/status`,
        { token: staff.token },
      )
      expect(statusDuringGrace.status).toBe(200)
      expect(statusDuringGrace.body.enrolled).toBe(false)
      expect(statusDuringGrace.body.enforced).toBe(true)
      expect(statusDuringGrace.body.compliant).toBe(false)
      expect(statusDuringGrace.body.deadline).toBeTruthy()

      await acknowledgeGlobalNotices(page)
      await setAuthCookie(page, staff.token)
      await page.goto(`/backend/customer_accounts/users/${customer.user.id}`, { waitUntil: 'domcontentloaded' })
      const section = page.getByTestId('portal-user-mfa-section')
      await expect(section).toBeVisible({ timeout: 20_000 })
      await expect(section.getByText('Pending', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(section.getByText('Overdue', { exact: true })).toHaveCount(0)

      // Move enforcement deadline into the past and verify card now displays Overdue.
      const pastDeadline = new Date(Date.now() - 24 * 60 * 60 * 1000)
      const updateRes = await fetchJson<{ ok?: boolean }>(
        request,
        'PUT',
        `${ENFORCEMENT_POLICIES_PATH}/${policyId}`,
        {
          token: organization.superadminToken,
          data: { enforcementDeadline: pastDeadline.toISOString() },
        },
      )
      expect(updateRes.status).toBe(200)

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(section).toBeVisible({ timeout: 20_000 })
      await expect(section.getByText('Overdue', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(section.getByText('Pending', { exact: true })).toHaveCount(0)
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, customer)
      await deleteStaffUserInOrganization(request, organization, staff)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
