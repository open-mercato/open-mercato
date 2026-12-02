import { test, expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'

/**
 * TC-PORTAL-MFA-OSS-001: portal sign-in without the second-factor gate
 *
 * With the enterprise security module disabled no `customerAuthSecondFactorGate` is
 * registered, so password login and magic-link verify must keep issuing the portal session
 * straight away: 200 with `user`, both session cookies set, no `mfa_required` branch and no
 * `customer_mfa_pending` cookie. The spec skips itself when the running app has the security
 * module enabled (probed via `GET /api/security/mfa/providers`, which 404s without it).
 */

type SignInBody = {
  ok?: boolean
  user?: { id?: string; email?: string }
  mfa_required?: unknown
}

async function isSecurityModuleEnabled(request: APIRequestContext, adminToken: string): Promise<boolean> {
  const response = await apiRequest(request, 'GET', '/api/security/mfa/providers', { token: adminToken })
  return response.status() !== 404
}

async function expectDirectSessionIssued(response: APIResponse, userId: string, label: string): Promise<void> {
  expect(response.status(), `${label} should return 200`).toBe(200)
  const body = await readJsonSafe<SignInBody>(response)
  expect(body?.ok, `${label} body.ok`).toBe(true)
  expect(body?.user?.id, `${label} body.user.id`).toBe(userId)
  expect(body && Object.prototype.hasOwnProperty.call(body, 'mfa_required'), `${label} must not carry mfa_required`).toBe(false)

  const setCookie = response.headers()['set-cookie'] ?? ''
  expect(setCookie, `${label} sets customer_auth_token`).toMatch(/customer_auth_token=[^;]+/)
  expect(setCookie, `${label} sets customer_session_token`).toMatch(/customer_session_token=[^;]+/)
  expect(setCookie, `${label} must not set customer_mfa_pending`).not.toContain('customer_mfa_pending=')
}

test.describe('TC-PORTAL-MFA-OSS-001: portal sign-in issues the session directly without the second-factor gate', () => {
  test('password login and magic-link verify return the session, never mfa_required', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(
      await isSecurityModuleEnabled(request, adminToken),
      'requires the app to run with the enterprise security module disabled (OM_ENABLE_ENTERPRISE_MODULES_SECURITY unset)',
    )
    const { tenantId } = getTokenContext(adminToken)
    let userId: string | null = null
    let magicLinkTokenHash: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id

      const loginResponse = await request.post('/api/customer_accounts/login', {
        data: { email: user.email, password: user.password, tenantId },
        headers: { 'Content-Type': 'application/json' },
      })
      await expectDirectSessionIssued(loginResponse, user.id, 'POST /login')

      const rawToken = generateSecureToken()
      magicLinkTokenHash = hashToken(rawToken)
      const tokenHash = magicLinkTokenHash
      await withClient((client) =>
        client.query(
          `insert into customer_user_email_verifications (id, user_id, token, purpose, expires_at, created_at)
           values (gen_random_uuid(), $1, $2, 'magic_link', now() + interval '15 minutes', now())`,
          [user.id, tokenHash],
        ),
      )

      const verifyResponse = await request.post('/api/customer_accounts/magic-link/verify', {
        data: { token: rawToken },
        headers: { 'Content-Type': 'application/json' },
      })
      await expectDirectSessionIssued(verifyResponse, user.id, 'POST /magic-link/verify')
    } finally {
      const tokenHash = magicLinkTokenHash
      if (tokenHash) {
        await withClient((client) =>
          client.query('delete from customer_user_email_verifications where token = $1', [tokenHash]),
        ).catch(() => undefined)
      }
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })
})
