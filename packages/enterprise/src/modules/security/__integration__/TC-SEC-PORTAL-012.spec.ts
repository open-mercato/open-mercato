import { createHash } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createPasskeyAuthenticator } from './helpers/securityFixtures'
import {
  CUSTOMER_AUTH_COOKIE,
  CUSTOMER_SESSION_COOKIE,
  PORTAL_LOGIN_PATH,
  PORTAL_MFA_BASE_PATH,
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  expectNoSessionCookies,
  expectPortalMfaChallenge,
  fetchAdminOrganizationSlug,
  type PortalMfaPendingSignIn,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type PreparedPasskeyChallenge = {
  ok?: boolean
  clientData?: { challenge?: string; allowCredentials?: Array<{ id?: string }> }
}

function resolveWebAuthnBaseUrl(): URL {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl
}

function absolute(baseUrl: URL, path: string): string {
  return new URL(path, baseUrl).href
}

async function postJson(
  request: APIRequestContext,
  url: string,
  data: Record<string, unknown>,
  cookieHeader?: string,
): Promise<APIResponse> {
  return request.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookieHeader ? { Cookie: cookieHeader } : {}) },
    data,
  })
}

function buildForgedAssertion(credentialId: string, challenge: string, baseUrl: URL): Record<string, unknown> {
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: 'webauthn.get',
    challenge,
    origin: baseUrl.origin,
    crossOrigin: false,
  }), 'utf8')
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(baseUrl.hostname).digest(),
    Buffer.from([0x05]),
    Buffer.from([0x00, 0x00, 0x00, 0x09]),
  ])
  return {
    id: credentialId,
    rawId: credentialId,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: clientDataJSON.toString('base64url'),
      authenticatorData: authenticatorData.toString('base64url'),
      signature: Buffer.from('forged-signature').toString('base64url'),
    },
  }
}

async function enrolPasskeyThroughSecurityPage(
  page: Page,
  request: APIRequestContext,
  baseUrl: URL,
  orgSlug: string,
  fixture: PortalMfaUserFixture,
): Promise<void> {
  const session = await portalLogin(request, {
    email: fixture.user.email,
    password: fixture.user.password,
    tenantId: fixture.tenantId,
  })
  await page.context().clearCookies()
  await page.context().addCookies([
    { name: CUSTOMER_AUTH_COOKIE, value: session.authToken, url: baseUrl.origin, sameSite: 'Lax' },
    { name: CUSTOMER_SESSION_COOKIE, value: session.sessionToken, url: baseUrl.origin, sameSite: 'Lax' },
  ])
  await page.goto(absolute(baseUrl, `/${orgSlug}/portal/security`), { waitUntil: 'domcontentloaded' })
  const addPasskey = page.getByRole('button', { name: 'Add passkey', exact: true })
  await expect(addPasskey).toBeVisible({ timeout: 15_000 })
  await expect
    .poll(
      () => addPasskey.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactFiber'))),
      { timeout: 15_000 },
    )
    .toBe(true)
  await addPasskey.click()
  const reauthDialog = page.getByRole('dialog')
  await expect(reauthDialog).toBeVisible()
  await reauthDialog.getByLabel('Current password', { exact: true }).fill(fixture.user.password)
  await reauthDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(reauthDialog).toBeHidden({ timeout: 15_000 })
  await expect(page.getByText('Verification method added.')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(`${fixture.user.email} (${baseUrl.hostname})`)).toBeVisible({ timeout: 15_000 })
}

async function startPendingSignIn(
  request: APIRequestContext,
  baseUrl: URL,
  fixture: PortalMfaUserFixture,
): Promise<PortalMfaPendingSignIn> {
  const response = await postJson(request, absolute(baseUrl, PORTAL_LOGIN_PATH), {
    email: fixture.user.email,
    password: fixture.user.password,
    tenantId: fixture.tenantId,
  })
  return expectPortalMfaChallenge(response, 'POST /login (passkey user)')
}

async function signInThroughPortalUi(page: Page, baseUrl: URL, orgSlug: string, fixture: PortalMfaUserFixture): Promise<void> {
  await page.context().clearCookies()
  await page.goto(absolute(baseUrl, `/${orgSlug}/portal/login`), { waitUntil: 'domcontentloaded' })
  const emailInput = page.getByLabel('Email', { exact: true })
  await expect(emailInput).toBeVisible({ timeout: 15_000 })
  await expect
    .poll(
      () => emailInput.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactFiber'))),
      { timeout: 15_000 },
    )
    .toBe(true)
  await emailInput.fill(fixture.user.email)
  await page.getByLabel('Password', { exact: true }).fill(fixture.user.password)
  await expect(emailInput).toHaveValue(fixture.user.email)
  await page.getByRole('button', { name: 'Log In', exact: true }).click()
  await page.waitForURL(new RegExp(`/${orgSlug}/portal/mfa/challenge`), { timeout: 15_000 })
}

test.describe('TC-SEC-PORTAL-012: portal passkey enrolment and sign-in', () => {
  test('a passkey enrolled on the Security page signs the user in and a forged assertion is rejected', async ({ page, request, browserName }) => {
    test.skip(browserName !== 'chromium', 'Passkey coverage relies on the Chromium CDP virtual authenticator.')
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const baseUrl = resolveWebAuthnBaseUrl()
    let fixture: PortalMfaUserFixture | null = null
    let removeAuthenticator: (() => Promise<void>) | undefined

    try {
      const orgSlug = await fetchAdminOrganizationSlug(request, adminToken)
      fixture = await createPortalMfaUserFixture(request, adminToken)

      await page.goto(absolute(baseUrl, `/${orgSlug}/portal/login`), { waitUntil: 'domcontentloaded' })
      const browserHasWebAuthn = await page.evaluate(() => typeof window.PublicKeyCredential !== 'undefined')
      expect(browserHasWebAuthn, 'Chromium must support the WebAuthn ceremonies').toBe(true)
      removeAuthenticator = await createPasskeyAuthenticator(page)

      await enrolPasskeyThroughSecurityPage(page, request, baseUrl, orgSlug, fixture)

      const forgedSignIn = await startPendingSignIn(request, baseUrl, fixture)
      const prepareResponse = await postJson(
        request,
        absolute(baseUrl, `${PORTAL_MFA_BASE_PATH}/prepare`),
        { challengeId: forgedSignIn.challengeId, methodType: 'passkey' },
        forgedSignIn.pendingCookieHeader,
      )
      expect(prepareResponse.status(), 'portal passkey prepare').toBe(200)
      const prepared = (await readJsonSafe<PreparedPasskeyChallenge>(prepareResponse)) ?? {}
      const challenge = prepared.clientData?.challenge
      const credentialId = prepared.clientData?.allowCredentials?.[0]?.id
      expect(typeof challenge, 'prepared assertion options carry a challenge').toBe('string')
      expect(typeof credentialId, 'prepared assertion options name the enrolled credential').toBe('string')

      for (const payload of [
        { credentialId, challenge },
        { response: buildForgedAssertion(credentialId as string, challenge as string, baseUrl) },
      ]) {
        const forgedVerify = await postJson(
          request,
          absolute(baseUrl, `${PORTAL_MFA_BASE_PATH}/verify`),
          { challengeId: forgedSignIn.challengeId, methodType: 'passkey', payload },
          forgedSignIn.pendingCookieHeader,
        )
        expect(forgedVerify.status(), 'forged passkey assertion is rejected').toBe(401)
        const forgedBody = (await readJsonSafe<{ ok?: boolean }>(forgedVerify)) ?? {}
        expect(forgedBody.ok).toBe(false)
        expectNoSessionCookies(forgedVerify, 'forged passkey assertion')
      }

      await signInThroughPortalUi(page, baseUrl, orgSlug, fixture)
      await page.getByRole('button', { name: 'Verify with passkey', exact: true }).click()
      await page.waitForURL(new RegExp(`/${orgSlug}/portal/dashboard`), { timeout: 15_000 })
      await expect(page.getByTestId('portal-nav-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })
      await expect(page.getByRole('link', { name: 'Log In' })).toHaveCount(0)
    } finally {
      await removeAuthenticator?.().catch(() => undefined)
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })

  test('a passwordless user can regenerate recovery codes with a fresh passkey assertion', async ({ page, request, browserName }) => {
    test.skip(browserName !== 'chromium', 'Passkey coverage relies on the Chromium CDP virtual authenticator.')
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const baseUrl = resolveWebAuthnBaseUrl()
    const orgSlug = await fetchAdminOrganizationSlug(request, adminToken)
    const fixture = await createPortalMfaUserFixture(request, adminToken)
    let removeAuthenticator: (() => Promise<void>) | undefined

    try {
      await page.goto(absolute(baseUrl, `/${orgSlug}/portal/login`), { waitUntil: 'domcontentloaded' })
      removeAuthenticator = await createPasskeyAuthenticator(page)
      await enrolPasskeyThroughSecurityPage(page, request, baseUrl, orgSlug, fixture)

      const token = generateSecureToken()
      await withClient(async (client) => {
        await client.query('update customer_users set password_hash = null where id = $1', [fixture.user.id])
        await client.query(
          `insert into customer_user_email_verifications (id, user_id, token, purpose, expires_at, created_at)
           values (gen_random_uuid(), $1, $2, 'magic_link', now() + interval '15 minutes', now())`,
          [fixture.user.id, hashToken(token)],
        )
      })
      await page.context().clearCookies()
      const magicLink = await postJson(page.request, absolute(baseUrl, '/api/customer_accounts/magic-link/verify'), { token })
      await expectPortalMfaChallenge(magicLink, 'POST /magic-link/verify (passwordless passkey user)')
      await page.goto(absolute(baseUrl, `/${orgSlug}/portal/mfa/challenge`))
      await page.getByRole('button', { name: 'Verify with passkey', exact: true }).click()
      await page.waitForURL(new RegExp(`/${orgSlug}/portal/dashboard`), { timeout: 15_000 })

      await page.goto(absolute(baseUrl, `/${orgSlug}/portal/security`))
      await page.getByRole('button', { name: 'Regenerate', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Verify with passkey', exact: true }).click()
      await expect(page.getByText('New recovery codes generated. Your old codes no longer work.')).toBeVisible({ timeout: 15_000 })
    } finally {
      await removeAuthenticator?.().catch(() => undefined)
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
