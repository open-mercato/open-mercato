import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { generateNextTotpCode } from './helpers/securityFixtures'
import {
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  enrollPortalTotp,
  expectNoSessionCookies,
  postPortalLogin,
  readPortalMethods,
  readSessionFromResponse,
  startPortalMfaSignIn,
  verifyPortalChallenge,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

test.describe('TC-SEC-PORTAL-007: password reset keeps the portal second factor', () => {
  test('reset-confirm mints no session, keeps the MFA method, and the next login is challenged', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)
      const newPassword = customerTestPassword()

      const rawToken = generateSecureToken()
      const tokenHash = hashToken(rawToken)
      await withClient((client) =>
        client.query(
          `insert into customer_user_password_resets (id, user_id, token, expires_at, created_at)
           values (gen_random_uuid(), $1, $2, now() + interval '15 minutes', now())`,
          [enrolledFixture.user.id, tokenHash],
        ),
      )

      await withCredentialIsolatedRequest(async (portal) => {
        const resetResponse = await portal.post('/api/customer_accounts/password/reset-confirm', {
          data: { token: rawToken, password: newPassword },
          headers: { 'Content-Type': 'application/json' },
        })
        expect(resetResponse.status(), 'reset-confirm').toBe(200)
        const resetBody = await readJsonSafe<Record<string, unknown>>(resetResponse)
        expect(resetBody?.ok).toBe(true)
        expect(resetBody && Object.prototype.hasOwnProperty.call(resetBody, 'user'), 'reset returns no session payload').toBe(false)
        expectNoSessionCookies(resetResponse, 'POST /password/reset-confirm')

        const oldPasswordLogin = await postPortalLogin(portal, {
          email: enrolledFixture.user.email,
          password: enrolledFixture.user.password,
          tenantId: enrolledFixture.tenantId,
        })
        expect(oldPasswordLogin.status(), 'the old password no longer works').toBe(401)

        const pending = await startPortalMfaSignIn(portal, enrolledFixture, newPassword)
        const verifyResponse = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(verifyResponse.status(), 'the pre-reset authenticator still completes sign-in').toBe(200)
        const session = readSessionFromResponse(verifyResponse, 'post-reset TOTP verify')

        const methods = await readPortalMethods(portal, session)
        expect(methods.methods?.map((method) => method.type), 'MFA method survives the reset').toEqual(['totp'])
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
