import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'

/**
 * TC-AUTH-LOGIN-TOKEN-001: One-time staff login tokens for embedded hosting
 *
 * Verifies:
 * 1. The issue route is not served while OM_LOGIN_TOKENS_ENABLED is off (shared instance).
 * 2. A super admin issues a token for a staff user; the exchange signs a fresh browser in,
 *    lands on the stored backend path and enables the embedded layout.
 * 3. A token works exactly once; a replay is sent back to the login page.
 * 4. An interactive non-super-admin caller (admin with the auth.* wildcard) is refused.
 * 5. A super-admin target is refused.
 * 6. A browser already signed in as another user is not switched silently: the exchange
 *    lands on /login/switch-account and only an explicit confirmation signs the token user in.
 */
const unavailableReason = isolatedAppInstanceUnavailableReason()

type IssueResponse = { ok: boolean; token: string; expiresAt: string; exchangePath: string }

function readJwtSubject(token: string): string {
  const [, payload] = token.split('.')
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string }
  if (!decoded.sub) throw new Error('[internal] token has no subject')
  return decoded.sub
}

async function issueToken(
  request: APIRequestContext,
  baseUrl: string,
  token: string,
  data: Record<string, unknown>,
) {
  return request.post(`${baseUrl}/api/auth/login-tokens`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    data,
  })
}

test.describe('TC-AUTH-LOGIN-TOKEN-001: one-time staff login tokens', () => {
  test('the issue route is not served while the feature flag is off', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const response = await apiRequest(request, 'POST', '/api/auth/login-tokens', {
      token: superadminToken,
      data: { userId: readJwtSubject(superadminToken) },
    })
    expect(response.status()).toBe(404)
  })

  test.describe('with OM_LOGIN_TOKENS_ENABLED', () => {
    test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

    let instance: IsolatedAppInstance | null = null
    const baseUrl = (): string => {
      if (!instance) throw new Error('[internal] login-token app instance is not running')
      return instance.baseUrl
    }

    test.beforeAll(async () => {
      test.setTimeout(240_000)
      instance = await startIsolatedAppInstance({ env: { OM_LOGIN_TOKENS_ENABLED: 'true' } })
    })

    test.afterAll(async () => {
      await instance?.stop()
    })

    test('a super admin issues a single-use token that signs a fresh browser into the embedded backend', async ({ browser, request }) => {
      test.setTimeout(120_000)
      const adminToken = await getAuthToken(request, 'admin')
      const superadminToken = await getAuthToken(request, 'superadmin')
      const { organizationId } = getTokenContext(adminToken)
      const stamp = Date.now()
      let userId: string | null = null
      try {
        userId = await createUserFixture(request, adminToken, {
          email: `qa-login-token-${stamp}@example.com`,
          password: `Secret-${stamp}-Aa1!`,
          organizationId,
          roles: ['employee'],
        })

        const issued = await issueToken(request, baseUrl(), superadminToken, {
          userId,
          embedded: true,
          redirect: '/backend',
          ttlSeconds: 120,
        })
        expect(issued.status()).toBe(201)
        expect(issued.headers()['cache-control']).toBe('no-store')
        const body = (await issued.json()) as IssueResponse
        expect(body.token).toMatch(/^[0-9a-f]{64}$/)
        expect(body.exchangePath).toBe(`/api/auth/login-tokens/exchange?token=${body.token}`)

        const context = await browser.newContext({ baseURL: baseUrl() })
        try {
          const page = await context.newPage()
          await page.goto(body.exchangePath)
          await page.waitForURL(/\/backend(?:[/?#].*)?$/, { timeout: 30_000 })
          await expect(page.getByTestId('appshell-root')).toHaveAttribute('data-embedded', 'true')
          const cookieNames = (await context.cookies()).map((cookie) => cookie.name)
          expect(cookieNames).toEqual(expect.arrayContaining(['auth_token', 'session_token', 'om_embedded']))
        } finally {
          await context.close()
        }

        const replay = await request.get(`${baseUrl()}${body.exchangePath}`, { maxRedirects: 0 })
        expect(replay.status()).toBe(303)
        expect(new URL(replay.headers()['location'] ?? '', baseUrl()).pathname).toBe('/login')
      } finally {
        await deleteUserIfExists(request, adminToken, userId)
      }
    })

    test('a browser signed in as someone else must confirm the account switch', async ({ browser, request }) => {
      test.setTimeout(120_000)
      const adminToken = await getAuthToken(request, 'admin')
      const superadminToken = await getAuthToken(request, 'superadmin')
      const { organizationId } = getTokenContext(adminToken)
      const stamp = Date.now()
      let userId: string | null = null
      try {
        userId = await createUserFixture(request, adminToken, {
          email: `qa-login-token-switch-${stamp}@example.com`,
          password: `Secret-${stamp}-Aa1!`,
          organizationId,
          roles: ['employee'],
        })
        const issued = await issueToken(request, baseUrl(), superadminToken, { userId, redirect: '/backend', ttlSeconds: 120 })
        expect(issued.status()).toBe(201)
        const body = (await issued.json()) as IssueResponse

        const context = await browser.newContext({ baseURL: baseUrl() })
        try {
          await context.addCookies([{ name: 'auth_token', value: adminToken, url: baseUrl(), httpOnly: true, sameSite: 'Lax' }])
          const page = await context.newPage()
          await page.goto(body.exchangePath)
          await page.waitForURL(/\/login\/switch-account(?:#.*)?$/, { timeout: 30_000 })
          const authCookieBefore = (await context.cookies()).find((cookie) => cookie.name === 'auth_token')
          expect(authCookieBefore?.value).toBe(adminToken)

          await page.getByRole('button', { name: 'Continue as the other user' }).click()
          await page.waitForURL(/\/backend(?:[/?#].*)?$/, { timeout: 30_000 })
          const authCookieAfter = (await context.cookies()).find((cookie) => cookie.name === 'auth_token')
          expect(authCookieAfter && readJwtSubject(authCookieAfter.value)).toBe(userId)
        } finally {
          await context.close()
        }
      } finally {
        await deleteUserIfExists(request, adminToken, userId)
      }
    })

    test('an interactive admin session cannot issue tokens', async ({ request }) => {
      const adminToken = await getAuthToken(request, 'admin')
      const response = await issueToken(request, baseUrl(), adminToken, { userId: readJwtSubject(adminToken) })
      expect(response.status()).toBe(403)
    })

    test('super-admin targets are refused', async ({ request }) => {
      const superadminToken = await getAuthToken(request, 'superadmin')
      const response = await issueToken(request, baseUrl(), superadminToken, { userId: readJwtSubject(superadminToken) })
      expect(response.status()).toBe(403)
    })
  })
})
