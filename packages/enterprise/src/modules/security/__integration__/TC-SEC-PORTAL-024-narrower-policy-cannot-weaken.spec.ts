import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  expectPortalMfaEnrollment,
  postPortalLogin,
  readSessionFromResponse,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type LoginBody = { ok?: boolean; mfa_required?: boolean }

/**
 * TC-SEC-PORTAL-024: a disabled narrower portal MFA policy cannot cancel a broader mandate (#13886).
 *
 * Shared-state note: the tenant-scoped portal policy is enforced only for the duration of the
 * combination assertion and is deleted immediately afterwards so concurrent portal specs are not
 * challenged. The disabled organisation policy stays on this spec's dedicated organization.
 * Covers: POST/DELETE /api/security/enforcement, POST /api/customer_accounts/login.
 */
test.describe('TC-SEC-PORTAL-024: narrower portal MFA policy cannot weaken a broader mandate', () => {
  test('a disabled organisation portal policy still requires MFA when the tenant policy is enforced', async ({ request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let customer: PortalMfaUserFixture | null = null
    let tenantPolicyId: string | null = null
    let organizationPolicyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      customer = await createPortalMfaUserInOrganization(request, organization)
      const credentials = {
        email: customer.user.email,
        password: customer.user.password,
        tenantId: customer.tenantId,
      }

      await withCredentialIsolatedRequest(async (portal) => {
        const unenforced = await postPortalLogin(portal, credentials)
        expect(unenforced.status(), 'control: portal login without a policy').toBe(200)
        const unenforcedBody = (await unenforced.json()) as LoginBody
        expect(unenforcedBody.mfa_required ?? false, 'control: no MFA without a policy').toBe(false)
        readSessionFromResponse(unenforced, 'portal login without a policy')
      })

      organizationPolicyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        scope: 'organisation',
        isEnforced: true,
        enforcementDeadline: null,
      })
      await withCredentialIsolatedRequest(async (portal) => {
        const enforced = await postPortalLogin(portal, credentials)
        await expectPortalMfaEnrollment(enforced, 'organisation portal policy requires enrolment')
      })
      await deleteEnforcementPolicy(request, organization.superadminToken, organizationPolicyId)
      organizationPolicyId = null

      tenantPolicyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        scope: 'tenant',
        isEnforced: true,
        enforcementDeadline: null,
      })
      organizationPolicyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        scope: 'organisation',
        isEnforced: false,
        enforcementDeadline: null,
      })
      await withCredentialIsolatedRequest(async (portal) => {
        const stillEnforced = await postPortalLogin(portal, credentials)
        await expectPortalMfaEnrollment(
          stillEnforced,
          'disabled organisation policy cannot cancel the tenant portal MFA requirement',
        )
      })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, organizationPolicyId)
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, tenantPolicyId)
      await deletePortalMfaUserInOrganization(request, organization, customer)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
