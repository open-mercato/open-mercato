import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { generateNextTotpCode } from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  enrollPortalTotp,
  expectNoSessionCookies,
  expectPortalMfaChallenge,
  expectPortalMfaEnrollment,
  portalCookieFetch,
  postPortalLogin,
  readPendingPortalProviders,
  readSessionFromResponse,
  startPortalMfaSignIn,
  verifyPortalChallenge,
  waitForNextTotpWindow,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

/**
 * TC-SEC-PORTAL-010: an organization portal policy takes precedence over the tenant portal policy.
 * Restricting the organization to `passkey` does not let a TOTP-only customer user skip the factor it
 * already has: sign-in still challenges TOTP first, and only after the TOTP code is verified (the
 * policy has no deadline, so it is overdue) does the flow continue to forced enrolment of a passkey
 * instead of issuing a session. The enrolment step refuses to set up the disallowed TOTP provider.
 *
 * Shared-state note: precedence can only be shown with a tenant-scoped portal policy present. To keep
 * it harmless for the shared admin and for concurrently running portal specs, the tenant policy is NOT
 * enforced and restricts no methods (a no-op for every other customer user: no challenge, no forced
 * enrolment, `enforced: false` in status), and it is deleted as soon as the precedence assertion is done.
 * Only the organization policy — on a dedicated organization — is enforced.
 * Covers: POST/DELETE /api/security/enforcement, POST /api/customer_accounts/login,
 * POST /api/security/portal/mfa/verify (challenge → enrolment continuation),
 * GET /api/security/portal/mfa/providers and POST /api/security/portal/mfa/provider/totp
 * (enrolment-step pending cookie).
 */
test.describe('TC-SEC-PORTAL-010: organization portal policy overrides the tenant portal policy', () => {
  test('a passkey-only organization policy challenges the existing TOTP first, then requires a passkey', async ({ request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let tenantPolicyId: string | null = null
    let organizationPolicyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)
      const credentials = {
        email: enrolledFixture.user.email,
        password: enrolledFixture.user.password,
        tenantId: enrolledFixture.tenantId,
      }

      tenantPolicyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        scope: 'tenant',
        isEnforced: false,
        allowedMethods: null,
      })
      await withCredentialIsolatedRequest(async (portal) => {
        await startPortalMfaSignIn(portal, enrolledFixture)
      })

      organizationPolicyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        scope: 'organisation',
        allowedMethods: ['passkey'],
        enforcementDeadline: null,
      })
      await withCredentialIsolatedRequest(async (portal) => {
        const login = await postPortalLogin(portal, credentials)
        const challenge = await expectPortalMfaChallenge(login, 'organization policy restricted to passkey')
        const challengeTypes = (challenge.body.available_methods ?? []).map((method) => method.type)
        expect(challengeTypes, 'the existing TOTP factor is still challenged').toContain('totp')

        const verify = await verifyPortalChallenge(portal, challenge, generateNextTotpCode(enrollment.secret))
        const pending = await expectPortalMfaEnrollment(verify, 'TOTP verified under the overdue passkey-only policy')
        const providers = await readPendingPortalProviders(portal, pending)
        expect(providers.policy?.enforced, 'the organization policy is the effective one').toBe(true)
        expect(providers.policy?.allowedMethods, 'the organization restriction wins over the tenant policy').toEqual(['passkey'])
        expect((providers.providers ?? []).map((provider) => provider.type)).not.toContain('totp')

        const disallowedSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          pending.pendingCookieHeader,
          { label: 'QA disallowed authenticator' },
        )
        expect(disallowedSetup.status(), 'the enrolment step refuses a provider outside the policy').toBe(403)
        expectNoSessionCookies(disallowedSetup, 'disallowed provider setup during forced enrolment')
      })

      await deleteEnforcementPolicy(request, organization.superadminToken, tenantPolicyId)
      tenantPolicyId = null
      await deleteEnforcementPolicy(request, organization.superadminToken, organizationPolicyId)
      organizationPolicyId = null

      await waitForNextTotpWindow()
      await withCredentialIsolatedRequest(async (portal) => {
        const pending = await startPortalMfaSignIn(portal, enrolledFixture)
        const verify = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(verify.status(), 'the TOTP method is usable again once the restriction is gone').toBe(200)
        readSessionFromResponse(verify, 'TOTP verify after the organization policy is removed')
      })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, tenantPolicyId)
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, organizationPolicyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
