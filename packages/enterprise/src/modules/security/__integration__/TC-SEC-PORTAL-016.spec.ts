import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, deleteRoleIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createUserFixture,
  deleteUserFixture,
  enrollTotp,
  fetchJson,
  generateTotpCode,
  loginViaApi,
} from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  deleteStaffMfaRows,
  enrollPortalTotp,
  pendingCookieHeader,
  portalCookieFetch,
  readPortalMethods,
  startPortalMfaSignIn,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

const STAFF_REJECTION_STATUSES = [401, 403]

test.describe('TC-SEC-PORTAL-016: staff and portal MFA audiences are isolated', () => {
  test('pending tokens do not cross audiences and staff routes cannot touch a customer method', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null
    let staffUserId: string | null = null
    const staffRoleId = await createRoleFixture(request, adminToken, { name: `MFA audience isolation ${randomUUID()}` })

    try {
      await setRoleAclFeatures(request, adminToken, { roleId: staffRoleId, features: ['security.mfa.manage'] })
      const staffUser = await createUserFixture(request, adminToken, { roles: [staffRoleId] })
      staffUserId = staffUser.id
      const { staffEnrollment, staffPending, staffToken } = await withCredentialIsolatedRequest(async (staffRequest) => {
        const staffSession = await loginViaApi(staffRequest, staffUser.email, staffUser.password)
        const enrollment = await enrollTotp(staffRequest, staffSession.token)
        const pending = await loginViaApi(staffRequest, staffUser.email, staffUser.password)
        return { staffEnrollment: enrollment, staffPending: pending, staffToken: staffSession.token }
      })
      expect(staffPending.mfa_required, 'staff login of an enrolled user is challenged').toBe(true)
      const staffChallengeId = staffPending.challenge_id as string
      expect(typeof staffChallengeId).toBe('string')

      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const portalEnrollment = await enrollPortalTotp(enrolledFixture)

      await withCredentialIsolatedRequest(async (portal) => {
        const staffPendingAsPortalCookie = pendingCookieHeader(staffPending.token)

        const portalChallengeWithStaffToken = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/challenge`,
          staffPendingAsPortalCookie,
        )
        expect(portalChallengeWithStaffToken.status(), 'staff mfa_pending token on the portal challenge').toBe(401)

        const portalVerifyWithStaffToken = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/verify`,
          staffPendingAsPortalCookie,
          { challengeId: staffChallengeId, methodType: 'totp', payload: { code: generateTotpCode(staffEnrollment.secret) } },
        )
        expect(portalVerifyWithStaffToken.status(), 'staff mfa_pending token on portal verify').toBe(401)

        const portalRecoveryWithStaffToken = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/recovery`,
          staffPendingAsPortalCookie,
          { code: 'not-a-real-code' },
        )
        expect(portalRecoveryWithStaffToken.status(), 'staff mfa_pending token on portal recovery').toBe(401)

        const portalPending = await startPortalMfaSignIn(portal, enrolledFixture)

        const staffMethodsWithPortalBearer = await portal.fetch('/api/security/mfa/methods', {
          method: 'GET',
          headers: { Authorization: `Bearer ${portalPending.pendingToken}` },
        })
        expect(STAFF_REJECTION_STATUSES, 'portal pending token as a staff bearer on GET methods').toContain(
          staffMethodsWithPortalBearer.status(),
        )

        const staffVerifyWithPortalBearer = await portal.fetch('/api/security/mfa/verify', {
          method: 'POST',
          headers: { Authorization: `Bearer ${portalPending.pendingToken}`, 'Content-Type': 'application/json' },
          data: {
            challengeId: portalPending.challengeId,
            methodType: 'totp',
            payload: { code: generateTotpCode(portalEnrollment.secret) },
          },
        })
        expect(STAFF_REJECTION_STATUSES, 'portal pending token as a staff bearer on verify').toContain(
          staffVerifyWithPortalBearer.status(),
        )

        const staffVerifyWithPortalCookie = await portal.fetch('/api/security/mfa/verify', {
          method: 'POST',
          headers: { Cookie: `auth_token=${portalPending.pendingToken}`, 'Content-Type': 'application/json' },
          data: {
            challengeId: portalPending.challengeId,
            methodType: 'totp',
            payload: { code: generateTotpCode(portalEnrollment.secret) },
          },
        })
        expect(STAFF_REJECTION_STATUSES, 'portal pending token as a staff auth cookie on verify').toContain(
          staffVerifyWithPortalCookie.status(),
        )

        const customerMethods = await readPortalMethods(portal, portalEnrollment.session)
        const customerMethodId = customerMethods.methods?.[0]?.id
        expect(typeof customerMethodId, 'customer TOTP method id').toBe('string')

        await withCredentialIsolatedRequest(async (staffRequest) => {
          const methodPath = `/api/security/mfa/methods/${customerMethodId}`
          const unsteppedDelete = await apiRequest(staffRequest, 'DELETE', methodPath, { token: staffToken })
          expect(unsteppedDelete.status()).toBe(403)
          expect(await unsteppedDelete.json()).toMatchObject({ error: 'sudo_required' })

          const steppedDelete = await fetchJson(staffRequest, 'DELETE', methodPath, { token: staffToken })
          expect(steppedDelete.status, 'stepped-up staff route cannot delete a customer method').toBe(404)
        })

        const customerMethodsAfter = await readPortalMethods(portal, portalEnrollment.session)
        expect(customerMethodsAfter.methods?.map((method) => method.id), 'customer method is untouched').toEqual([customerMethodId])
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
      await deleteStaffMfaRows(staffUserId)
      await deleteUserFixture(request, adminToken, staffUserId)
      await deleteRoleIfExists(request, adminToken, staffRoleId)
    }
  })
})
