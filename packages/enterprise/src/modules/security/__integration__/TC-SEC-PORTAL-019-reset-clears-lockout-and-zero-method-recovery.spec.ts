import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { fetchJson, generateNextTotpCode } from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  createDedicatedPortalOrganization,
  createPortalMfaResetSudoConfig,
  createPortalMfaUserInOrganization,
  createStaffUserInOrganization,
  deleteDedicatedPortalOrganization,
  deletePortalMfaUserInOrganization,
  deleteStaffUserInOrganization,
  enrollPortalTotp,
  expectedMfaMaxAttempts,
  invalidTotpCode,
  obtainPortalMfaResetSudoToken,
  portalSessionFetch,
  readPortalMethods,
  startPortalMfaSignIn,
  verifyPortalChallenge,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

/**
 * TC-SEC-PORTAL-019: QA regression coverage for:
 * - #11725: POST /api/security/portal/mfa/recovery-codes/regenerate rejects users with 0 active MFA
 *   methods (409) without creating orphan recovery codes.
 * - #11726: Admin Reset MFA clears `mfa_verification_states` lockout so a locked-out customer who
 *   re-enrols a new TOTP factor can immediately verify valid TOTP codes.
 */
test.describe('TC-SEC-PORTAL-019: zero-method recovery rejection and lockout clear on admin reset', () => {
  test('rejects recovery-code regeneration with 0 active methods and clears verification lockout on admin reset', async ({ request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let staff: DedicatedStaffUser | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const customerFixture = fixture
      staff = await createStaffUserInOrganization(request, organization, ['security.portal_mfa.reset'])
      await createPortalMfaResetSudoConfig(organization, staff.id)

      // #11725: regenerating recovery codes with 0 active methods must be refused with 409.
      await withCredentialIsolatedRequest(async (portal) => {
        const session = await portalLogin(portal, {
          email: customerFixture.user.email,
          password: customerFixture.user.password,
          tenantId: customerFixture.tenantId,
        })
        const regenerate = await portalSessionFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/recovery-codes/regenerate`,
          session,
          { reauth: { currentPassword: customerFixture.user.password } },
        )
        expect(regenerate.status(), 'regenerating recovery codes with 0 methods returns 409').toBe(409)

        const methods = await readPortalMethods(portal, session)
        expect(methods.methods ?? []).toHaveLength(0)
        expect(methods.recoveryCodesRemaining).toBe(0)
      })

      // #11726: enrol TOTP, exhaust verification attempts to lock out, reset MFA as admin, re-enrol and sign in.
      const firstEnrollment = await enrollPortalTotp(customerFixture)
      const maxAttempts = expectedMfaMaxAttempts()

      await withCredentialIsolatedRequest(async (portal) => {
        const pending = await startPortalMfaSignIn(portal, customerFixture)
        const badCode = invalidTotpCode(firstEnrollment.secret)
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const verify = await verifyPortalChallenge(portal, pending, badCode)
          expect(verify.status(), `failed attempt ${attempt}`).toBe(attempt < maxAttempts ? 401 : 410)
        }
      })

      const sudoToken = await obtainPortalMfaResetSudoToken(request, staff)
      const resetResponse = await fetchJson<{ ok?: boolean }>(
        request,
        'POST',
        `/api/security/portal/users/${customerFixture.user.id}/mfa/reset`,
        {
          token: staff.token,
          headers: { 'x-sudo-token': sudoToken },
          data: { reason: 'TC-SEC-PORTAL-019 clear lockout after failed attempts' },
        },
      )
      expect(resetResponse.status, 'admin reset succeeds').toBe(200)

      // Re-enrol a fresh TOTP factor and verify immediate sign-in with a valid code succeeds (not locked out).
      const secondEnrollment = await enrollPortalTotp(customerFixture)
      await withCredentialIsolatedRequest(async (portal) => {
        const pending = await startPortalMfaSignIn(portal, customerFixture)
        const verify = await verifyPortalChallenge(portal, pending, generateNextTotpCode(secondEnrollment.secret))
        expect(verify.status(), 'valid TOTP after admin reset must not be blocked by stale lockout').toBe(200)
      })
    } finally {
      await deleteStaffUserInOrganization(request, organization, staff)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
