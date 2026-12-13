import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { generateNextTotpCode } from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  PORTAL_PROFILE_PATH,
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  enrollPortalTotp,
  expectPortalMfaChallenge,
  portalCookieFetch,
  portalSessionFetch,
  readSessionFromResponse,
  verifyPortalChallenge,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

test.describe('TC-SEC-PORTAL-006: magic-link sign-in of an enrolled portal user is challenged', () => {
  test('verifying a seeded magic link returns mfa_required without a session and TOTP completes it', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)

      const rawToken = generateSecureToken()
      const tokenHash = hashToken(rawToken)
      await withClient((client) =>
        client.query(
          `insert into customer_user_email_verifications (id, user_id, token, purpose, expires_at, created_at)
           values (gen_random_uuid(), $1, $2, 'magic_link', now() + interval '15 minutes', now())`,
          [enrolledFixture.user.id, tokenHash],
        ),
      )

      await withCredentialIsolatedRequest(async (portal) => {
        const magicLinkResponse = await portal.post('/api/customer_accounts/magic-link/verify', {
          data: { token: rawToken },
          headers: { 'Content-Type': 'application/json' },
        })
        const pending = await expectPortalMfaChallenge(magicLinkResponse, 'POST /magic-link/verify')

        const profileWithPendingOnly = await portalCookieFetch(portal, 'GET', PORTAL_PROFILE_PATH, pending.pendingCookieHeader)
        expect(profileWithPendingOnly.status(), 'profile with only the pending cookie').toBe(401)

        const challengeResponse = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/challenge`,
          pending.pendingCookieHeader,
        )
        expect(challengeResponse.status(), 'GET challenge').toBe(200)
        const challenge = await readJsonSafe<{ flow?: string; step?: string }>(challengeResponse)
        expect(challenge?.flow).toBe('magic_link')
        expect(challenge?.step).toBe('challenge')

        const verifyResponse = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(verifyResponse.status(), 'TOTP completes the magic-link sign-in').toBe(200)
        const session = readSessionFromResponse(verifyResponse, 'magic-link TOTP verify')
        const profileResponse = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, session)
        expect(profileResponse.status(), 'profile with the issued session').toBe(200)

        const reusedLink = await portal.post('/api/customer_accounts/magic-link/verify', {
          data: { token: rawToken },
          headers: { 'Content-Type': 'application/json' },
        })
        expect(reusedLink.status(), 'the magic link is single use').toBe(400)
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
