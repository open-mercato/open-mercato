import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')
const PASSWORD = `Confirm-Email-123!${randomUUID()}`

type LoginResult = { token: string; refreshToken: string }

async function login(email: string): Promise<LoginResult> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await isolated.post('/api/auth/login', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({ email, password: PASSWORD, remember: 'on' }).toString(),
    })
    expect(response.status()).toBe(200)
    const body = await readJsonSafe<Partial<LoginResult>>(response)
    expect(typeof body?.token).toBe('string')
    expect(typeof body?.refreshToken).toBe('string')
    return { token: body?.token ?? '', refreshToken: body?.refreshToken ?? '' }
  })
}

async function loginStatus(email: string): Promise<number> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await isolated.post('/api/auth/login', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({ email, password: PASSWORD }).toString(),
    })
    return response.status()
  })
}

async function readProfile(token: string) {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await apiRequest(isolated, 'GET', '/api/auth/profile', { token })
    return {
      status: response.status(),
      body: await readJsonSafe<{ email?: string; pendingEmail?: string | null }>(response),
    }
  })
}

async function waitForConfirmEmailChangeUrl(recipient: string, minCount = 1): Promise<{ url: URL; token: string }> {
  let matched: Array<{ url: URL; token: string }> = []
  await expect.poll(async () => {
    let raw: string
    try {
      raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw error
    }
    const found: Array<{ url: URL; token: string }> = []
    for (const line of raw.trim().split('\n')) {
      if (!line) continue
      let message: { to?: string; links?: unknown }
      try {
        message = JSON.parse(line) as { to?: string; links?: unknown }
      } catch {
        continue
      }
      if (message.to?.toLowerCase() !== recipient.toLowerCase() || !Array.isArray(message.links)) continue
      for (const link of message.links) {
        if (typeof link !== 'string') continue
        const url = new URL(link)
        const tokenMatch = /^\/confirm-email-change\/([0-9a-f]{64})$/.exec(url.pathname)
        if (tokenMatch) {
          found.push({ url, token: tokenMatch[1] })
        }
      }
    }
    matched = found
    return found.length
  }, { timeout: 20_000, message: `Expected at least ${minCount} confirmation email(s) for ${recipient}` }).toBeGreaterThanOrEqual(minCount)
  return matched[matched.length - 1]
}

async function createStaffFixture(request: APIRequestContext, adminToken: string, suffix: string) {
  const { organizationId } = getTokenContext(adminToken)
  const roleId = await createRoleFixture(request, adminToken, { name: `qa-email-confirm-${suffix}` })
  const email = `qa-confirm-old-${suffix}@example.test`
  try {
    const userId = await createUserFixture(request, adminToken, { email, password: PASSWORD, organizationId, roles: [roleId] })
    return { roleId, userId, email }
  } catch (error) {
    await deleteRoleIfExists(request, adminToken, roleId)
    throw error
  }
}

test.describe('TC-AUTH-14981: self-service staff email changes require confirmation of the new address', () => {
  test('keeps old email active until explicit POST confirmation, and rejects expired, used, superseded, and foreign tokens', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8)
    const primary = await createStaffFixture(request, adminToken, `${suffix}-a`)
    const other = await createStaffFixture(request, adminToken, `${suffix}-b`)
    const supersededEmail = `qa-confirm-superseded-${suffix}@example.test`
    const targetEmail = `qa-confirm-new-${suffix}@example.test`
    const expiredEmail = `qa-confirm-expired-${suffix}@example.test`

    try {
      const firstSession = await login(primary.email)
      const secondSession = await login(primary.email)
      const otherSession = await login(other.email)

      // 1. Initiate first pending request — email must stay unchanged and sessions must stay valid.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
          token: firstSession.token,
          data: { email: supersededEmail, currentPassword: PASSWORD },
        })
        expect(res.status()).toBe(200)
        expect(await readJsonSafe(res)).toMatchObject({
          ok: true,
          email: primary.email,
          pendingEmail: supersededEmail,
          emailChangePending: true,
        })
      })
      const supersededLink = await waitForConfirmEmailChangeUrl(supersededEmail)

      expect((await readProfile(firstSession.token)).body).toMatchObject({
        email: primary.email,
        pendingEmail: supersededEmail,
      })
      expect(await loginStatus(primary.email)).toBe(200)
      expect(await loginStatus(supersededEmail)).toBe(401)

      // 2. Initiate a newer pending request — supersedes the previous token.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
          token: firstSession.token,
          data: { email: targetEmail, currentPassword: PASSWORD },
        })
        expect(res.status()).toBe(200)
        expect(await readJsonSafe(res)).toMatchObject({
          ok: true,
          email: primary.email,
          pendingEmail: targetEmail,
          emailChangePending: true,
        })
      })
      const activeLink = await waitForConfirmEmailChangeUrl(targetEmail)

      // 3. Superseded token is rejected without changing the email.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.post('/api/auth/profile/email-change/confirm', {
          data: { token: supersededLink.token },
        })
        expect(res.status()).toBe(400)
      })
      expect((await readProfile(firstSession.token)).body?.email).toBe(primary.email)

      // 4. GET against the confirmation API endpoint is rejected (404/405) so link scanners cannot confirm.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.get(`/api/auth/profile/email-change/confirm?token=${activeLink.token}`)
        expect([404, 405]).toContain(res.status())
      })
      expect((await readProfile(firstSession.token)).body?.email).toBe(primary.email)

      // 5. Foreign signed-in user cannot redeem another user's token.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await apiRequest(isolated, 'POST', '/api/auth/profile/email-change/confirm', {
          token: otherSession.token,
          data: { token: activeLink.token },
        })
        expect(res.status()).toBe(400)
      })
      expect((await readProfile(firstSession.token)).body?.email).toBe(primary.email)
      expect((await readProfile(otherSession.token)).body?.email).toBe(other.email)

      // 6. Explicit POST confirmation applies the new email, clears cookies, and revokes all prior sessions.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.post('/api/auth/profile/email-change/confirm', {
          data: { token: activeLink.token },
        })
        expect(res.status()).toBe(200)
        expect(await readJsonSafe(res)).toMatchObject({
          ok: true,
          email: targetEmail,
        })
        const cookies = res.headersArray()
          .filter((header) => header.name.toLowerCase() === 'set-cookie')
          .map((header) => header.value)
          .join('\n')
        expect(cookies).toMatch(/auth_token=;.*Max-Age=0/i)
        expect(cookies).toMatch(/session_token=;.*Max-Age=0/i)
      })

      expect((await readProfile(firstSession.token)).status).toBe(401)
      expect((await readProfile(secondSession.token)).status).toBe(401)
      for (const prior of [firstSession, secondSession]) {
        await withCredentialIsolatedRequest(async (isolated) => {
          expect(
            (await isolated.post('/api/auth/session/refresh', { data: { refreshToken: prior.refreshToken } })).status(),
          ).toBe(401)
        })
      }

      expect(await loginStatus(primary.email)).toBe(401)
      const confirmedSession = await login(targetEmail)
      expect((await readProfile(confirmedSession.token)).body?.email).toBe(targetEmail)

      // 7. Replaying the already-used token is rejected.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.post('/api/auth/profile/email-change/confirm', {
          data: { token: activeLink.token },
        })
        expect(res.status()).toBe(400)
      })

      // 8. An expired token is rejected and leaves the email untouched.
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
          token: confirmedSession.token,
          data: { email: expiredEmail, currentPassword: PASSWORD },
        })
        expect(res.status()).toBe(200)
      })
      const expiredLink = await waitForConfirmEmailChangeUrl(expiredEmail)
      await withClient(async (client) => {
        await client.query(
          `update email_change_requests set expires_at = now() - interval '5 minutes' where user_id = $1 and used_at is null`,
          [primary.userId],
        )
      })
      await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.post('/api/auth/profile/email-change/confirm', {
          data: { token: expiredLink.token },
        })
        expect(res.status()).toBe(400)
      })
      expect((await readProfile(confirmedSession.token)).body?.email).toBe(targetEmail)
      expect(await loginStatus(expiredEmail)).toBe(401)
    } finally {
      await deleteUserIfExists(request, adminToken, primary.userId)
      await deleteRoleIfExists(request, adminToken, primary.roleId)
      await deleteUserIfExists(request, adminToken, other.userId)
      await deleteRoleIfExists(request, adminToken, other.roleId)
    }
  })

  test('profile UI shows pending banner and confirmation page applies change only after clicking the button', async ({ request, page, baseURL }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8)
    const fixture = await createStaffFixture(request, adminToken, `${suffix}-ui`)
    const nextEmail = `qa-confirm-ui-${suffix}@example.test`
    const profilePath = '/backend/profile/change-password'

    try {
      const session = await login(fixture.email)
      await page.context().addCookies([{ name: 'auth_token', value: session.token, url: baseURL ?? 'http://localhost:3000' }])
      await page.goto(profilePath)
      test.skip(new URL(page.url()).pathname !== profilePath, 'An overlay module redirects this profile page; core API coverage still ran.')

      await page.getByRole('textbox', { name: /^Email/i }).fill(nextEmail)
      await page.getByLabel(/^Current password/i).fill(PASSWORD)
      const saveResponse = page.waitForResponse((res) => res.url().endsWith('/api/auth/profile') && res.request().method() === 'PUT')
      await page.getByRole('button', { name: /save changes/i }).click()
      expect((await saveResponse).status()).toBe(200)

      // Stays on profile page with pending banner while current email remains active.
      await expect(page.getByTestId('pending-email-change-banner')).toBeVisible()
      await expect(page.getByTestId('pending-email-change-banner')).toContainText(nextEmail)
      expect((await readProfile(session.token)).body?.email).toBe(fixture.email)

      // Opening the confirmation page via GET must NOT change the email before clicking Confirm.
      const { url } = await waitForConfirmEmailChangeUrl(nextEmail)
      await page.goto(`${url.pathname}${url.search}`)
      const confirmButton = page.getByRole('button', { name: /confirm new email address/i })
      await expect(confirmButton).toBeVisible()
      expect((await readProfile(session.token)).body?.email).toBe(fixture.email)

      // Clicking the button sends explicit POST and completes the email change.
      const confirmResponse = page.waitForResponse(
        (res) => res.url().endsWith('/api/auth/profile/email-change/confirm') && res.request().method() === 'POST',
      )
      await confirmButton.click()
      expect((await confirmResponse).status()).toBe(200)
      await expect(page.locator('[data-auth-email-confirm-state="confirmed"]')).toBeVisible()

      expect((await readProfile(session.token)).status).toBe(401)
      expect(await loginStatus(fixture.email)).toBe(401)
      expect(await loginStatus(nextEmail)).toBe(200)
    } finally {
      await deleteUserIfExists(request, adminToken, fixture.userId)
      await deleteRoleIfExists(request, adminToken, fixture.roleId)
    }
  })
})
