import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CUSTOMER_AUTH_COOKIE,
  PORTAL_PROFILE_PATH,
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  enrollPortalTotp,
  expectedRecoveryCodeCount,
  portalSessionFetch,
  readPortalMethods,
  readSessionFromResponse,
  readSetCookieValue,
  startPortalMfaSignIn,
  submitPortalRecoveryCode,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

test.describe('TC-SEC-PORTAL-005: portal recovery code completes the MFA sign-in once', () => {
  test('a recovery code issues the session, is consumed, and cannot be reused', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)
      const recoveryCode = enrollment.recoveryCodes[0]
      expect(recoveryCode, 'enrolment returned recovery codes').toBeTruthy()

      await withCredentialIsolatedRequest(async (portal) => {
        const methodsBefore = await readPortalMethods(portal, enrollment.session)
        expect(methodsBefore.recoveryCodesRemaining).toBe(expectedRecoveryCodeCount())

        const pending = await startPortalMfaSignIn(portal, enrolledFixture)
        const recoveryResponse = await submitPortalRecoveryCode(portal, pending, recoveryCode as string)
        expect(recoveryResponse.status(), 'recovery code accepted').toBe(200)
        const recoveryBody = await readJsonSafe<{ ok?: boolean; redirect?: string }>(recoveryResponse)
        expect(recoveryBody?.ok).toBe(true)
        expect(recoveryBody?.redirect ?? '').toContain('/portal/dashboard')

        const session = readSessionFromResponse(recoveryResponse, 'recovery code sign-in')
        const profileResponse = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, session)
        expect(profileResponse.status(), 'profile with the recovery-code session').toBe(200)

        const methodsAfter = await readPortalMethods(portal, session)
        expect(methodsAfter.recoveryCodesRemaining, 'one recovery code consumed').toBe(expectedRecoveryCodeCount() - 1)

        const secondPending = await startPortalMfaSignIn(portal, enrolledFixture)
        const reuseResponse = await submitPortalRecoveryCode(portal, secondPending, recoveryCode as string)
        expect(reuseResponse.status(), 'a spent recovery code is rejected').toBe(401)
        expect(readSetCookieValue(reuseResponse, CUSTOMER_AUTH_COOKIE) ?? '').toBe('')
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
