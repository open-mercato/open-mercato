import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { enrollTotp, generateTotpCode, loginViaApi } from '../../../security/__integration__/helpers/securityFixtures'
import { activateConfigFixture, createScimTokenFixture, createSsoConfigFixture, scimRequest } from '../helpers/ssoFixtures'

export const integrationMeta = {
  dependsOnModules: ['sso', 'security'],
  requiredEnvVars: [
    'OM_SSO_TEST_KEYCLOAK_ORIGIN', 'OM_SSO_TEST_KEYCLOAK_ADMIN_PASSWORD',
    'OM_SSO_TEST_BROWSER_HOME', 'OM_AUTOLOGIN_EMAIL', 'OM_AUTOLOGIN_PASSWORD',
  ],
}

test.use({ launchOptions: { env: { ...process.env, HOME: process.env.OM_SSO_TEST_BROWSER_HOME } } })

const clientId = 'mercato-browser'
const presentedMethod = 'fixture-password'

async function createRealm(request: APIRequestContext, baseURL: string) {
  const origin = process.env.OM_SSO_TEST_KEYCLOAK_ORIGIN!
  const issuerUrl = new URL(origin)
  expect(process.env.OM_INTEGRATION_TEST, 'Run against the isolated integration app').toBe('true')
  expect(new URL(baseURL).hostname).toBe('127.0.0.1')
  expect(issuerUrl.hostname).toBe('127.0.0.1')
  expect(issuerUrl.protocol).toBe('https:')
  expect(issuerUrl.origin).toBe(origin)
  const response = await request.post(`${origin}/realms/master/protocol/openid-connect/token`, {
    form: {
      client_id: 'admin-cli', grant_type: 'password', username: 'fixture-admin',
      password: process.env.OM_SSO_TEST_KEYCLOAK_ADMIN_PASSWORD!,
    },
  })
  expect(response.status(), 'Authenticate to disposable Keycloak').toBe(200)
  const { access_token: token } = await response.json() as { access_token: string }
  const headers = { Authorization: `Bearer ${token}` }
  const realm = `qa-${randomUUID()}`
  const clientSecret = randomUUID()
  const created = await request.post(`${origin}/admin/realms`, {
    headers,
    data: {
      realm, enabled: true, sslRequired: 'all',
      clients: [{
        clientId, secret: clientSecret, protocol: 'openid-connect', standardFlowEnabled: true,
        redirectUris: [new URL('/api/sso/callback/oidc', baseURL).toString()],
        protocolMappers: [
          { name: 'groups', protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper', config: {
            'claim.name': 'groups', 'claim.value': '["fixture-employees"]',
            'jsonType.label': 'JSON', 'id.token.claim': 'true',
          } },
          { name: 'assurance', protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper', config: {
            'claim.name': 'amr', 'claim.value': '["fixture-password"]',
            'jsonType.label': 'JSON', 'id.token.claim': 'true',
          } },
        ],
      }],
    },
  })
  expect(created.status(), 'Create test-owned OIDC realm').toBe(201)
  const adminURL = `${origin}/admin/realms/${realm}`
  return {
    issuer: `${origin}/realms/${realm}`,
    clientSecret,
    async createUser(email: string, password: string) {
      const result = await request.post(`${adminURL}/users`, {
        headers,
        data: {
          username: email, email, firstName: 'Synthetic', lastName: 'User', emailVerified: true, enabled: true,
          credentials: [{ type: 'password', value: password, temporary: false }],
        },
      })
      expect(result.status(), 'Create synthetic IdP user').toBe(201)
      const location = new URL(result.headers().location)
      return location.pathname.split('/').at(-1)!
    },
    async cleanup() {
      expect((await request.delete(adminURL, { headers })).status(), 'Delete test-owned OIDC realm').toBe(204)
    },
  }
}

async function signIn(page: Page, email: string, password: string, issuer: string, returnUrl = '/backend') {
  await page.goto(`/login?returnUrl=${encodeURIComponent(returnUrl)}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('form[data-auth-ready="1"]')).toBeVisible()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByRole('button', { name: 'Continue with SSO' }).click()
  await expect(page).toHaveURL((url) => `${url.origin}${url.pathname}` === `${issuer}/protocol/openid-connect/auth`)
  expect((await page.context().cookies()).find(({ name }) => name === 'sso_state')?.secure).toBe(true)
  await page.getByLabel('Username or email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Sign In', exact: true }).click()
}

async function readProfile(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch('/api/auth/profile')
    return { status: response.status, body: await response.json() as { email?: string } }
  })
}

async function assertProfile(page: Page, email: string) {
  expect(await readProfile(page)).toMatchObject({ status: 200, body: { email } })
  expect((await page.context().cookies()).find(({ name }) => name === 'auth_token')?.secure).toBe(true)
}

async function assertNoSession(page: Page) {
  const cookies = await page.context().cookies()
  expect(cookies.find(({ name }) => name === 'session_token')).toBeUndefined()
  expect((await readProfile(page)).status).toBe(401)
}

async function inFreshBrowser(browser: Browser, baseURL: string, run: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ baseURL })
  try {
    await run(await context.newPage())
  } finally {
    await context.close()
  }
}

async function linkRows(configId: string) {
  return withClient(async (client) => (await client.query<{ id: string }>(
    'select id, user_id, idp_subject, first_login_at, last_login_at, updated_at from sso_identities where sso_config_id = $1 and deleted_at is null order by id',
    [configId],
  )).rows)
}

async function activeSessionIds(userIds: string[]) {
  return withClient(async (client) => (await client.query(
    'select id from sessions where user_id = any($1::uuid[]) and deleted_at is null order by id',
    [userIds],
  )).rows)
}

test.describe('TC-SSO-UI-002 Keycloak sign-in', () => {
  for (const scenario of ['valid TOTP', 'invalid TOTP', 'trusted assurance', 'unenrolled'] as const) {
    test(`handles ${scenario} after the normal OIDC callback (#11541)`, async ({ request, page, baseURL }) => {
      const admin = await getAuthToken(request, 'admin')
      const { organizationId } = getTokenContext(admin)
      const domain = `${randomUUID()}.example.test`
      const email = `mfa@${domain}`
      const password = `Qa1!${randomUUID()}`
      const realm = await createRealm(request, baseURL!)
      let userId: string | null = null
      let config: Awaited<ReturnType<typeof createSsoConfigFixture>> | undefined
      try {
        userId = await createUserFixture(request, admin, { email, password, organizationId, roles: ['employee'] })
        await realm.createUser(email, password)
        const secret = scenario === 'unenrolled' ? null : (await enrollTotp(
          request, (await loginViaApi(request, email, password)).token,
        )).secret
        config = await createSsoConfigFixture(request, admin, {
          issuer: realm.issuer, clientId, clientSecret: realm.clientSecret,
          allowedDomains: [domain], jitEnabled: false, appRoleMappings: { 'fixture-employees': 'employee' },
          mfaAssuranceAmrValues: scenario === 'trusted assurance' ? [presentedMethod] : ['fixture-otp'],
        })
        await activateConfigFixture(request, admin, config.configId)

        await signIn(page, email, password, realm.issuer)
        if (scenario === 'trusted assurance' || !secret) {
          await expect(page).toHaveURL(/\/backend(?:\/|\?|$)/)
          await assertProfile(page, email)
          expect((await page.context().cookies()).find(({ name }) => name === 'session_token')?.secure).toBe(true)
        } else {
          await expect(page).toHaveURL(/\/login\?mfa=sso&challengeId=/)
          const panel = page.getByTestId('security-mfa-challenge-panel')
          await expect(panel).toBeVisible()
          const pendingCookies = await page.context().cookies()
          expect(pendingCookies.find(({ name }) => name === 'auth_token')?.secure).toBe(true)
          expect(pendingCookies.find(({ name }) => name === 'session_token')).toBeUndefined()

          const now = Date.now()
          const codes = [-30_000, 0, 30_000].map((delta) => generateTotpCode(secret, now + delta))
          const badCode = ['000000', '000001', '000002', '000003'].find((code) => !codes.includes(code))!
          await panel.locator('#totp-code').fill(scenario === 'valid TOTP' ? codes[2] : badCode)
          const verification = page.waitForResponse((response) =>
            new URL(response.url()).pathname === '/api/security/mfa/verify' && response.request().method() === 'POST',
          )
          await panel.getByRole('button', { name: 'Verify' }).click()
          if (scenario === 'valid TOTP') {
            expect((await verification).status()).toBe(200)
            await expect(page).toHaveURL(/\/backend(?:\/|\?|$)/)
            await assertProfile(page, email)
          } else {
            const denied = await verification
            expect(denied.status()).toBe(401)
            expect(await denied.json()).toMatchObject({ error: 'Invalid MFA verification code.' })
            await expect(panel).toBeVisible()
            expect((await page.context().cookies()).find(({ name }) => name === 'session_token')).toBeUndefined()
            await page.goto('/api/auth/session/refresh?redirect=%2Fbackend', { waitUntil: 'domcontentloaded' })
            await expect(page).toHaveURL(/\/login\?redirect=%2Fbackend$/)
            await assertNoSession(page)
          }
        }
      } finally {
        await config?.cleanup()
        await deleteUserIfExists(request, admin, userId)
        await realm.cleanup()
      }
    })
  }

  test('denies SCIM-deactivated users and restores OIDC and autologin on reactivation (#8345)', async ({ browser, request, baseURL }) => {
    const admin = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(admin)
    const email = process.env.OM_AUTOLOGIN_EMAIL!
    const password = process.env.OM_AUTOLOGIN_PASSWORD!
    const domain = email.split('@')[1]
    const unlinkedEmail = `unlinked-${randomUUID()}@${domain}`
    const realm = await createRealm(request, baseURL!)
    const users: string[] = []
    let config: Awaited<ReturnType<typeof createSsoConfigFixture>> | undefined
    let scim: Awaited<ReturnType<typeof createScimTokenFixture>> | undefined
    try {
      const subjects: string[] = []
      for (const account of [email, unlinkedEmail]) {
        users.push(await createUserFixture(request, admin, { email: account, password, organizationId, roles: ['employee'] }))
        subjects.push(await realm.createUser(account, password))
      }
      config = await createSsoConfigFixture(request, admin, {
        issuer: realm.issuer, clientId, clientSecret: realm.clientSecret,
        allowedDomains: [domain], jitEnabled: false, appRoleMappings: { 'fixture-employees': 'employee' },
      })
      const configId = config.configId
      await activateConfigFixture(request, admin, configId)

      const oidc = (account: string, active: boolean) => inFreshBrowser(browser, baseURL!, async (page) => {
        await signIn(page, account, password, realm.issuer, '/api/auth/profile')
        if (active) {
          await expect(page).toHaveURL(/\/api\/auth\/profile$/)
          await assertProfile(page, account)
          expect((await page.context().cookies()).find(({ name }) => name === 'session_token')?.secure).toBe(true)
        } else {
          await expect(page).toHaveURL(/\/login\?error=sso_failed$/)
          await assertNoSession(page)
        }
      })
      const autologin = (active: boolean) => inFreshBrowser(browser, baseURL!, async (page) => {
        await page.goto('/api/auth/autologin?redirect=%2Fapi%2Fauth%2Fprofile', { waitUntil: 'domcontentloaded' })
        if (active) {
          await expect(page).toHaveURL(/\/api\/auth\/profile$/)
          await assertProfile(page, email)
        } else {
          await expect(page).toHaveURL(/\/login(?:\?|$)/)
          await assertNoSession(page)
        }
      })

      await oidc(email, true)
      const activeLinks = await linkRows(configId)
      expect(activeLinks).toEqual([expect.objectContaining({ user_id: users[0], idp_subject: subjects[0] })])
      const linkedIdentityId = activeLinks[0]!.id
      await autologin(true)

      scim = await createScimTokenFixture(request, admin, configId)
      const setLinkedActive = (active: boolean) => scimRequest(
        request, 'PATCH', `/api/sso/scim/v2/Users/${linkedIdentityId}`, scim!.rawToken,
        {
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'replace', path: 'active', value: active }],
        },
      )
      const deactivated = await setLinkedActive(false)
      expect(deactivated.status()).toBe(200)
      expect(await deactivated.json()).toMatchObject({ active: false })

      const provisioned = await scimRequest(request, 'POST', '/api/sso/scim/v2/Users', scim.rawToken, {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: unlinkedEmail, externalId: randomUUID(), active: false,
      })
      expect(provisioned.status()).toBe(201)
      const unlinked = await provisioned.json() as { id: string; active: boolean }
      expect(unlinked.active).toBe(false)
      await withClient(async (client) => {
        const result = await client.query(
          'update sso_identities set deleted_at = now() where id = $1 and sso_config_id = $2 and user_id = $3',
          [unlinked.id, configId, users[1]],
        )
        expect(result.rowCount, 'Leave the SCIM deactivation in place with no live identity link').toBe(1)
      })
      const before = await linkRows(configId)
      expect(before).toEqual([expect.objectContaining({ id: linkedIdentityId })])
      const sessionsBefore = await activeSessionIds(users)
      expect(sessionsBefore).toEqual([])
      await oidc(email, false)
      await oidc(unlinkedEmail, false)
      await autologin(false)
      expect(await linkRows(configId)).toEqual(before)
      expect(await activeSessionIds(users)).toEqual(sessionsBefore)

      const reactivated = await setLinkedActive(true)
      expect(reactivated.status()).toBe(200)
      expect(await reactivated.json()).toMatchObject({ active: true })
      await oidc(email, true)
      await autologin(true)
    } finally {
      await scim?.cleanup()
      await config?.cleanup()
      for (const id of users) await deleteUserIfExists(request, admin, id)
      await realm.cleanup()
    }
  })
})
