import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { fetchJson } from './helpers/securityFixtures'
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
  expectPortalMfaEnrollment,
  postPortalLogin,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

/**
 * TC-SEC-PORTAL-020: QA regression coverage for:
 * - Private security finding: unauthorized staff (lacking security.admin.manage and
 *   security.portal_mfa.manage) receive uniform 403 on PUT/DELETE /api/security/enforcement/[id]
 *   for both existing and random policy UUIDs (no 403-vs-404 existence oracle).
 * - #11728: POST/PUT /api/security/enforcement reject unsupported `allowedMethods` for the target
 *   audience (e.g. `otp_email` or unknown strings on `portal`) with 400 so customers are never locked out.
 */
test.describe('TC-SEC-PORTAL-020: enforcement RBAC oracle defense and allowedMethods validation', () => {
  test('returns uniform 403 for unauthorized actors and rejects unsupported portal allowedMethods', async ({ request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let unprivileged: DedicatedStaffUser | null = null
    let portalManager: DedicatedStaffUser | null = null
    let customer: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      unprivileged = await createStaffUserInOrganization(request, organization, ['customer_accounts.view'])
      portalManager = await createStaffUserInOrganization(request, organization, ['security.portal_mfa.manage'])
      customer = await createPortalMfaUserInOrganization(request, organization)
      const customerFixture = customer

      // #11728: creating a portal policy with unsupported methods must fail with 400.
      const invalidCreate = await fetchJson<{ error?: string }>(request, 'POST', ENFORCEMENT_POLICIES_PATH, {
        token: portalManager.token,
        data: {
          audience: 'portal',
          scope: 'organisation',
          tenantId: organization.tenantId,
          organizationId: organization.organizationId,
          isEnforced: true,
          allowedMethods: ['otp_email'],
        },
      })
      expect(invalidCreate.status, 'portal policy must reject otp_email').toBe(400)

      // Creating a valid portal policy with allowedMethods: ['totp'] succeeds.
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        allowedMethods: ['totp'],
        enforcementDeadline: null,
      })

      // Updating a portal policy with unknown method names must fail with 400.
      const invalidUpdate = await fetchJson<{ error?: string }>(
        request,
        'PUT',
        `${ENFORCEMENT_POLICIES_PATH}/${policyId}`,
        {
          token: portalManager.token,
          data: { allowedMethods: ['does_not_exist'] },
        },
      )
      expect(invalidUpdate.status, 'portal policy update must reject unknown methods').toBe(400)

      // Verify unenrolled customer still receives available method ['totp'] at forced enrolment (not locked out).
      await withCredentialIsolatedRequest(async (portal) => {
        const loginRes = await postPortalLogin(portal, {
          email: customerFixture.user.email,
          password: customerFixture.user.password,
          tenantId: customerFixture.tenantId,
        })
        const pending = await expectPortalMfaEnrollment(loginRes, 'forced enrolment under totp policy')
        expect((pending.body.available_methods ?? []).map((method) => method.type)).toEqual(['totp'])
      })

      // Private security finding: unprivileged staff must get 403 for BOTH real and random UUIDs.
      const randomId = randomUUID()
      for (const targetId of [policyId, randomId]) {
        const putRes = await fetchJson<{ error?: string }>(request, 'PUT', `${ENFORCEMENT_POLICIES_PATH}/${targetId}`, {
          token: unprivileged.token,
          data: { isEnforced: false },
        })
        expect(putRes.status, `PUT /enforcement/${targetId} for unprivileged user`).toBe(403)

        const deleteRes = await fetchJson<{ error?: string }>(request, 'DELETE', `${ENFORCEMENT_POLICIES_PATH}/${targetId}`, {
          token: unprivileged.token,
        })
        expect(deleteRes.status, `DELETE /enforcement/${targetId} for unprivileged user`).toBe(403)
      }
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, customer)
      await deleteStaffUserInOrganization(request, organization, portalManager)
      await deleteStaffUserInOrganization(request, organization, unprivileged)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
