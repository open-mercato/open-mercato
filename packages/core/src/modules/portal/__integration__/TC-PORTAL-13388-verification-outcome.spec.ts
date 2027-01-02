import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerUserFixture,
  customerTestPassword,
  deleteCustomerUserFixture,
  portalLogin,
  uniqueSuffix,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { CUSTOMER_SIGNUP_EMAIL_QUEUE } from '@open-mercato/core/modules/customer_accounts/lib/signupEmailQueue'

/**
 * TC-PORTAL-13388: Portal email verification reflects the server's passwordSet outcome (#13388)
 *
 * Covers:
 * - Admin email-change link opened without `mode=email-change`: server preserves the existing
 *   password (`passwordSet: false`), UI shows the "No new password was set" confirmation instead
 *   of claiming the new password works, and only the existing password logs in.
 * - Normal admin email-change link with `mode=email-change`: UI hides password inputs, keeps the
 *   dedicated email-change confirmation copy, and the existing password continues to work.
 * - Pending self-signup verification: server sets the chosen password (`passwordSet: true`),
 *   UI confirms the new password, and the new password logs in.
 * - Legacy server response omitting `passwordSet`: UI confirms email verification without
 *   rendering an unverified password-outcome alert.
 */

type CapturedEmail = {
  to?: string
  links?: string[]
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'

async function readCapturedEmails(): Promise<CapturedEmail[]> {
  const candidates = [
    process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim(),
    join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl'),
    join(tmpdir(), 'open-mercato-email-capture.jsonl'),
  ].filter((value): value is string => Boolean(value))

  for (const capturePath of candidates) {
    try {
      const raw = await readFile(capturePath, 'utf8')
      const lines = raw.split('\n').filter(Boolean)
      if (lines.length > 0) {
        return lines.map((line) => JSON.parse(line) as CapturedEmail)
      }
    } catch {
      continue
    }
  }
  return []
}

async function waitForVerificationLink(to: string): Promise<URL> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const links = (await readCapturedEmails())
      .filter((entry) => entry.to?.toLowerCase() === to.toLowerCase())
      .flatMap((entry) => entry.links ?? [])
      .filter((link) => link.includes('/verify?token='))
    if (links.length > 0) {
      return new URL(links[links.length - 1])
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`[internal] timed out waiting for captured verification email to ${to}`)
}

async function resolveAdminOrgSlug(
  request: APIRequestContext,
  adminToken: string,
  tenantId: string,
  organizationId: string,
): Promise<string> {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const response = await apiRequest(
    request,
    'GET',
    `/api/directory/organizations?view=manage&ids=${encodeURIComponent(organizationId)}&tenantId=${encodeURIComponent(tenantId)}`,
    { token: superadminToken },
  )
  expect(response.ok(), 'organization lookup should succeed').toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ slug?: string | null }> }>(response)
  const slug = body?.items?.[0]?.slug
  if (!slug) throw new Error('[internal] Admin organization has no slug')
  return slug
}

test.describe('TC-PORTAL-13388: portal email verification password outcome', () => {
  test.beforeEach(async ({ page }) => {
    await page.context().addCookies([{ name: 'locale', value: 'en', url: BASE_URL }])
  })

  test('email-change link without mode=email-change reports passwordSet: false and preserves existing password', async ({ page, request }) => {
    const suffix = uniqueSuffix()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {
        email: `qa-13388-old-${suffix}@test.local`,
      })
      userId = user.id
      const newEmail = `qa-13388-new-${suffix}@test.local`
      const submittedPassword = customerTestPassword()

      const changeRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${user.id}/change-email`,
        { token: adminToken, data: { email: newEmail } },
      )
      expect(changeRes.status(), 'admin change-email should succeed').toBe(200)

      const verificationUrl = await waitForVerificationLink(newEmail)
      const verifyToken = verificationUrl.searchParams.get('token')
      expect(verifyToken, 'verification link should carry token').toBeTruthy()
      expect(verificationUrl.searchParams.get('mode')).toBe('email-change')

      // Open the verification page with mode=email-change stripped (#13388 repro).
      await page.goto(`${verificationUrl.pathname}?token=${encodeURIComponent(verifyToken!)}`)
      await page.locator('#reset-password').fill(submittedPassword)
      await page.locator('#confirm-password').fill(submittedPassword)

      const verifyResponsePromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/customer_accounts/email/verify' && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Verify email and set password', exact: true }).click()
      const verifyResponse = await verifyResponsePromise
      expect(verifyResponse.status()).toBe(200)
      expect(await verifyResponse.json()).toEqual({ ok: true, passwordSet: false })

      await expect(page.getByRole('heading', { name: 'Email verified', exact: true })).toBeVisible()
      await expect(page.getByText('No new password was set. Use your existing sign-in method or reset your password.')).toBeVisible()
      await expect(page.getByText('You can now sign in with your new password.')).toHaveCount(0)

      const newPasswordLogin = await request.post('/api/customer_accounts/login', {
        data: { email: newEmail, password: submittedPassword, tenantId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(newPasswordLogin.status(), 'discarded password must not log in').toBe(401)

      const existingPasswordSession = await portalLogin(request, {
        email: newEmail,
        password: user.password,
        tenantId,
      })
      expect(existingPasswordSession.authToken, 'existing password must keep working').toBeTruthy()
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })

  test('normal admin email-change link with mode=email-change keeps dedicated confirmation copy', async ({ page, request }) => {
    const suffix = uniqueSuffix()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {
        email: `qa-13388-mode-old-${suffix}@test.local`,
      })
      userId = user.id
      const newEmail = `qa-13388-mode-new-${suffix}@test.local`

      const changeRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${user.id}/change-email`,
        { token: adminToken, data: { email: newEmail } },
      )
      expect(changeRes.status(), 'admin change-email should succeed').toBe(200)

      const verificationUrl = await waitForVerificationLink(newEmail)
      await page.goto(verificationUrl.pathname + verificationUrl.search)
      await expect(page.locator('input[type="password"]')).toHaveCount(0)

      const verifyResponsePromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/customer_accounts/email/verify' && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Verify email address', exact: true }).click()
      const verifyResponse = await verifyResponsePromise
      expect(verifyResponse.status()).toBe(200)
      expect(await verifyResponse.json()).toEqual({ ok: true, passwordSet: false })

      await expect(page.getByRole('heading', { name: 'Email verified', exact: true })).toBeVisible()
      await expect(page.getByText('Your existing password has not changed. You can now sign in with your updated email address.')).toBeVisible()
      await expect(page.getByText('You can now sign in with your new password.')).toHaveCount(0)

      const session = await portalLogin(request, { email: newEmail, password: user.password, tenantId })
      expect(session.authToken).toBeTruthy()
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })

  test('pending signup verification returns passwordSet: true and enables login with the new password', async ({ page, request }) => {
    const suffix = uniqueSuffix()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const email = `qa-13388-signup-${suffix}@test.local`
    const chosenPassword = customerTestPassword()
    let userId: string | null = null

    try {
      const signupRes = await request.post('/api/customer_accounts/signup', {
        data: { email, displayName: `QA 13388 ${suffix}`, tenantId, organizationId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(signupRes.status()).toBe(202)

      const listRes = await apiRequest(
        request,
        'GET',
        `/api/customer_accounts/admin/users?search=${encodeURIComponent(email)}`,
        { token: adminToken },
      )
      const listBody = await readJsonSafe<{ items?: Array<{ id: string; email: string }> }>(listRes)
      userId = expectId(
        listBody?.items?.find((item) => item.email.toLowerCase() === email.toLowerCase())?.id,
        'pending signup user should exist',
      )

      await drainIntegrationQueue('events')
      await drainIntegrationQueue(CUSTOMER_SIGNUP_EMAIL_QUEUE)
      const verificationUrl = await waitForVerificationLink(email)
      await page.goto(verificationUrl.pathname + verificationUrl.search)
      await page.locator('#reset-password').fill(chosenPassword)
      await page.locator('#confirm-password').fill(chosenPassword)

      const verifyResponsePromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/customer_accounts/email/verify' && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Verify email and set password', exact: true }).click()
      const verifyResponse = await verifyResponsePromise
      expect(verifyResponse.status()).toBe(200)
      expect(await verifyResponse.json()).toEqual({ ok: true, passwordSet: true })

      await expect(page.getByRole('heading', { name: 'Email verified', exact: true })).toBeVisible()
      await expect(page.getByText('You can now sign in with your new password.')).toBeVisible()

      const session = await portalLogin(request, { email, password: chosenPassword, tenantId })
      expect(session.authToken).toBeTruthy()
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })

  test('legacy verify response without passwordSet hides the password-outcome alert', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const orgSlug = await resolveAdminOrgSlug(request, adminToken, tenantId, organizationId)
    const password = customerTestPassword()

    await page.route('**/api/customer_accounts/email/verify', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      })
    })

    await page.goto(`/${orgSlug}/portal/verify?token=${randomUUID()}`)
    await page.locator('#reset-password').fill(password)
    await page.locator('#confirm-password').fill(password)
    await page.getByRole('button', { name: 'Verify email and set password', exact: true }).click()

    await expect(page.getByRole('heading', { name: 'Email verified', exact: true })).toBeVisible()
    await expect(page.getByText('You can now sign in with your new password.')).toHaveCount(0)
    await expect(page.getByText(/no new password was set/i)).toHaveCount(0)
  })
})
