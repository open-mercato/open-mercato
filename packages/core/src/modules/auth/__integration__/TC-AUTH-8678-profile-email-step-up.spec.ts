import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteChannelIfExists, isChannelSeedingAvailable, seedSystemEmailChannel, waitForCapturedSystemEmail } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'

const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')
const PASSWORD = `Profile-Step-Up-123!${randomUUID()}`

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

async function profileStatus(token: string): Promise<number> {
  return withCredentialIsolatedRequest(async (isolated) => (await apiRequest(isolated, 'GET', '/api/auth/profile', { token })).status())
}

async function waitForConfirmToken(recipient: string): Promise<string> {
  let token: string | null = null
  await expect.poll(async () => {
    let raw: string
    try {
      raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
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
        const match = /^\/confirm-email-change\/([0-9a-f]{64})$/.exec(new URL(link).pathname)
        if (match) token = match[1]
      }
    }
    return token
  }, { timeout: 20_000, message: `Expected confirmation email for ${recipient}` }).toBeTruthy()
  return token!
}

async function createFixture(request: APIRequestContext, adminToken: string, suffix: string) {
  const { organizationId } = getTokenContext(adminToken)
  const roleId = await createRoleFixture(request, adminToken, { name: `qa-profile-step-up-${suffix}` })
  const email = `qa-profile-before-${suffix}@example.test`
  try {
    const userId = await createUserFixture(request, adminToken, { email, password: PASSWORD, organizationId, roles: [roleId] })
    return { roleId, userId, email, changedEmail: `qa-profile-after-${suffix}@example.test` }
  } catch (error) {
    await deleteRoleIfExists(request, adminToken, roleId)
    throw error
  }
}

test.describe('TC-AUTH-8678: email changes require fresh credentials, confirmation, and revoke prior sessions', () => {
  test('denies missing/wrong credentials, preserves a no-op, keeps email pending until confirm, and revokes every access and refresh session on confirm', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const fixture = await createFixture(request, adminToken, randomUUID().slice(0, 8))
    try {
      const first = await login(fixture.email)
      const second = await login(fixture.email)
      await withCredentialIsolatedRequest(async (isolated) => {
        for (const currentPassword of [undefined, 'incorrect-password']) {
          const response = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
            token: first.token,
            data: { email: fixture.changedEmail, ...(currentPassword ? { currentPassword } : {}) },
          })
          expect(response.status()).toBe(400)
        }
        const unchanged = await apiRequest(isolated, 'PUT', '/api/auth/profile', { token: first.token, data: { email: fixture.email } })
        expect(unchanged.status()).toBe(200)
        expect(await readJsonSafe(unchanged)).toMatchObject({ email: fixture.email })
        expect(await profileStatus(first.token)).toBe(200)
        expect(await profileStatus(second.token)).toBe(200)

        const pending = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
          token: first.token,
          data: { email: fixture.changedEmail, currentPassword: PASSWORD },
        })
        expect(pending.status()).toBe(200)
        expect(await readJsonSafe(pending)).toMatchObject({
          ok: true,
          email: fixture.email,
          pendingEmail: fixture.changedEmail,
          emailChangePending: true,
        })
      })
      // Sessions stay valid until the new address is confirmed
      expect(await profileStatus(first.token)).toBe(200)
      expect(await profileStatus(second.token)).toBe(200)

      const confirmToken = await waitForConfirmToken(fixture.changedEmail)
      await withCredentialIsolatedRequest(async (isolated) => {
        const confirmed = await isolated.post('/api/auth/profile/email-change/confirm', {
          data: { token: confirmToken },
        })
        expect(confirmed.status()).toBe(200)
        expect(await readJsonSafe(confirmed)).toMatchObject({ ok: true, email: fixture.changedEmail })
        const clearedCookies = confirmed.headersArray().filter((header) => header.name.toLowerCase() === 'set-cookie').map((header) => header.value).join('\n')
        expect(clearedCookies).toMatch(/auth_token=;.*Max-Age=0/i)
        expect(clearedCookies).toMatch(/session_token=;.*Max-Age=0/i)
      })
      expect(await profileStatus(first.token)).toBe(401)
      expect(await profileStatus(second.token)).toBe(401)
      for (const previous of [first, second]) {
        await withCredentialIsolatedRequest(async (isolated) => {
          expect((await isolated.post('/api/auth/session/refresh', { data: { refreshToken: previous.refreshToken } })).status()).toBe(401)
        })
      }
      const fresh = await login(fixture.changedEmail)
      expect(await profileStatus(fresh.token)).toBe(200)
      await withCredentialIsolatedRequest(async (isolated) => {
        const previousAddressLogin = await isolated.post('/api/auth/login', {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          data: new URLSearchParams({ email: fixture.email, password: PASSWORD }).toString(),
        })
        expect(previousAddressLogin.status()).toBe(401)
      })
    } finally {
      await deleteUserIfExists(request, adminToken, fixture.userId)
      await deleteRoleIfExists(request, adminToken, fixture.roleId)
    }
  })

  test('notifies the previous address, confirms the new address, and delivers password recovery to the new address', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    test.skip(!(await isChannelSeedingAvailable(request, adminToken)), 'The network-free email test transport is not enabled.')
    const suffix = randomUUID().slice(0, 8)
    const fixture = await createFixture(request, adminToken, suffix)
    let channelId: string | null = null
    try {
      channelId = await seedSystemEmailChannel(request, adminToken, { displayName: `QA profile ${suffix}`, externalIdentifier: `profile-${suffix}@example.test` })
      const session = await login(fixture.email)
      await withCredentialIsolatedRequest(async (isolated) => {
        const pending = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
          token: session.token, data: { email: fixture.changedEmail, currentPassword: PASSWORD },
        })
        expect(pending.status()).toBe(200)
      })
      const requestNotice = await waitForCapturedSystemEmail(request, adminToken, (email) => email.metadata?.to === fixture.email && email.metadata?.subject === 'Email address change requested')
      expect(requestNotice.content.text).toContain('remains active until the new address is confirmed')

      const confirmEmail = await waitForCapturedSystemEmail(request, adminToken, (email) => email.metadata?.to === fixture.changedEmail && email.metadata?.subject === 'Confirm your new email address')
      const bodyCombined = `${confirmEmail.content.text ?? ''}\n${confirmEmail.content.html ?? ''}`
      const tokenMatch = /\/confirm-email-change\/([0-9a-f]{64})/.exec(bodyCombined)
      expect(tokenMatch?.[1]).toBeTruthy()

      await withCredentialIsolatedRequest(async (isolated) => {
        const confirmed = await isolated.post('/api/auth/profile/email-change/confirm', {
          data: { token: tokenMatch![1] },
        })
        expect(confirmed.status()).toBe(200)
      })
      const changedNotice = await waitForCapturedSystemEmail(request, adminToken, (email) => email.metadata?.to === fixture.email && email.metadata?.subject === 'Your account email was changed')
      expect(changedNotice.content.text).toContain('existing sessions were signed out')

      await withCredentialIsolatedRequest(async (isolated) => {
        const response = await isolated.post('/api/auth/reset', {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          data: new URLSearchParams({ email: fixture.changedEmail }).toString(),
        })
        expect(response.status()).toBe(200)
      })
      const recovery = await waitForCapturedSystemEmail(request, adminToken, (email) => email.metadata?.to === fixture.changedEmail && email.metadata?.subject === 'Reset your password')
      expect(`${recovery.content.text ?? ''}\n${recovery.content.html ?? ''}`).toContain('/reset/')
    } finally {
      await deleteUserIfExists(request, adminToken, fixture.userId)
      await deleteRoleIfExists(request, adminToken, fixture.roleId)
      await deleteChannelIfExists(request, adminToken, channelId)
    }
  })

  for (const profilePath of ['/backend/profile/change-password', '/backend/auth/profile']) {
    test(`the OSS form ${profilePath} accepts email-only confirmation and shows pending notice until confirmed`, async ({ request, page, baseURL }) => {
      const adminToken = await getAuthToken(request, 'admin')
      const fixture = await createFixture(request, adminToken, randomUUID().slice(0, 8))
      try {
        const session = await login(fixture.email)
        await page.context().addCookies([{ name: 'auth_token', value: session.token, url: baseURL ?? 'http://localhost:3000' }])
        await page.goto(profilePath)
        test.skip(new URL(page.url()).pathname !== profilePath, 'An overlay module redirects this route to its own profile page; the core API regression still runs.')
        await page.getByRole('textbox', { name: /^Email/i }).fill(fixture.changedEmail)
        await page.getByLabel(/^Current password/i).fill(PASSWORD)
        const saved = page.waitForResponse((response) => response.url().endsWith('/api/auth/profile') && response.request().method() === 'PUT')
        await page.getByRole('button', { name: /save changes/i }).click()
        expect((await saved).status()).toBe(200)
        await expect(page.getByTestId('pending-email-change-banner')).toContainText(fixture.changedEmail)
        expect(await profileStatus(session.token)).toBe(200)
      } finally {
        await deleteUserIfExists(request, adminToken, fixture.userId)
        await deleteRoleIfExists(request, adminToken, fixture.roleId)
      }
    })
  }
})
