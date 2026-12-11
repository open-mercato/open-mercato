import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  PORTAL_MFA_BASE_PATH,
  PORTAL_MFA_PENDING_COOKIE,
  PORTAL_PROFILE_PATH,
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  enrollPortalTotp,
  portalCookieFetch,
  readSetCookieAttributes,
  startPortalMfaSignIn,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

test.describe('TC-SEC-PORTAL-002: password login of an enrolled portal user is challenged', () => {
  test('login returns mfa_required with a pending cookie and no session; the pending cookie alone cannot reach the portal', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      await enrollPortalTotp(enrolledFixture)

      await withCredentialIsolatedRequest(async (portal) => {
        const pending = await startPortalMfaSignIn(portal, enrolledFixture)
        expect(pending.body.available_methods?.map((method) => method.type)).toContain('totp')

        const pendingCookie = readSetCookieAttributes(pending.response, PORTAL_MFA_PENDING_COOKIE) ?? ''
        expect(pendingCookie, 'pending cookie is scoped to the portal MFA API').toMatch(/Path=\/api\/security\/portal\/mfa/i)
        expect(pendingCookie, 'pending cookie is httpOnly').toMatch(/HttpOnly/i)

        const profileWithPendingOnly = await portalCookieFetch(portal, 'GET', PORTAL_PROFILE_PATH, pending.pendingCookieHeader)
        expect(profileWithPendingOnly.status(), 'profile with only the pending cookie').toBe(401)

        const challengeResponse = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/challenge`,
          pending.pendingCookieHeader,
        )
        expect(challengeResponse.status(), 'pending cookie describes the challenge').toBe(200)
        const challenge = (await challengeResponse.json()) as { challengeId?: string; step?: string; flow?: string }
        expect(challenge.challengeId).toBe(pending.challengeId)
        expect(challenge.step).toBe('challenge')
        expect(challenge.flow).toBe('password')
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
