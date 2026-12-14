import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { generateNextTotpCode } from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  PORTAL_MFA_PENDING_COOKIE,
  PORTAL_PROFILE_PATH,
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  enrollPortalTotp,
  portalCookieFetch,
  portalSessionFetch,
  readSessionFromResponse,
  readSetCookieValue,
  startPortalMfaSignIn,
  verifyPortalChallenge,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type VerifyBody = {
  ok?: boolean
  user?: { id?: string }
  redirect?: string
  attemptsRemaining?: number
}

test.describe('TC-SEC-PORTAL-003: portal TOTP challenge completes sign-in once', () => {
  test('valid TOTP issues both session cookies and a dashboard redirect; replaying the spent challenge is gone', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)

      await withCredentialIsolatedRequest(async (portal) => {
        const pending = await startPortalMfaSignIn(portal, enrolledFixture)

        const challengeResponse = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/challenge`,
          pending.pendingCookieHeader,
        )
        expect(challengeResponse.status(), 'GET challenge').toBe(200)
        expect(challengeResponse.headers()['cache-control']).toBe('private, no-store')
        const challenge = await readJsonSafe<{
          challengeId?: string
          availableMethods?: Array<{ type?: string }>
          allowRecoveryCode?: boolean
        }>(challengeResponse)
        expect(challenge?.challengeId).toBe(pending.challengeId)
        expect(challenge?.availableMethods?.map((method) => method.type)).toEqual(['totp'])
        expect(challenge?.allowRecoveryCode).toBe(true)

        const verifyResponse = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(verifyResponse.status(), 'valid TOTP verify').toBe(200)
        const verifyBody = await readJsonSafe<VerifyBody>(verifyResponse)
        expect(verifyBody?.ok).toBe(true)
        expect(verifyBody?.user?.id).toBe(enrolledFixture.user.id)
        expect(verifyBody?.redirect ?? '', 'redirect points at the portal dashboard').toContain('/portal/dashboard')
        expect(readSetCookieValue(verifyResponse, PORTAL_MFA_PENDING_COOKIE) ?? '', 'pending cookie cleared').toBe('')

        const session = readSessionFromResponse(verifyResponse, 'valid TOTP verify')
        const profileResponse = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, session)
        expect(profileResponse.status(), 'profile with the new session').toBe(200)

        const replayResponse = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(replayResponse.status(), 'replaying the spent challenge').toBe(410)
        const replayBody = await readJsonSafe<VerifyBody>(replayResponse)
        expect(replayBody?.ok).toBe(false)
        expect(readSetCookieValue(replayResponse, 'customer_auth_token') ?? '', 'replay issues no session').toBe('')
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
