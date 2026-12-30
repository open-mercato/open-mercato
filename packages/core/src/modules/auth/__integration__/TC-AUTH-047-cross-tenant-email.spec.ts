import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

type CreateResponse = { id?: string }
type LoginResponse = { ok?: boolean; token?: string; error?: string }

async function postAuthForm(
  request: APIRequestContext,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) {
  return request.post(path, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    data: new URLSearchParams(fields).toString(),
  })
}

async function isAuthRateLimitingEnabled(request: APIRequestContext, clientAddress: string): Promise<boolean> {
  const email = `qa-auth-limit-probe-${Date.now()}@test.invalid`
  const headers = { 'x-om-test-rate-limit': 'on', 'x-forwarded-for': clientAddress }
  let status = 0
  for (let attempt = 0; attempt < 6; attempt += 1) {
    status = (await postAuthForm(request, '/api/auth/login', { email, password: 'WrongSecret!' }, headers)).status()
  }
  return status === 429
}

async function apiRequestWithCookie(
  request: APIRequestContext,
  method: string,
  path: string,
  options: { token: string; cookie: string; data?: unknown },
) {
  return request.fetch(path, {
    method,
    headers: {
      Authorization: `Bearer ${options.token}`,
      'Content-Type': 'application/json',
      Cookie: options.cookie,
    },
    data: options.data,
  })
}

function scopeCookie(tenantId: string, organizationId: string | null): string {
  return [
    `om_selected_tenant=${encodeURIComponent(tenantId)}`,
    `om_selected_org=${encodeURIComponent(organizationId ?? '__all__')}`,
  ].join('; ')
}

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } })
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  const body = await readJsonSafe<CreateResponse>(response)
  return expectId(body?.id, 'Tenant create response should contain an id')
}

async function createOrganization(
  request: APIRequestContext,
  token: string,
  cookie: string,
  tenantId: string,
  name: string,
): Promise<string> {
  const response = await apiRequestWithCookie(request, 'POST', '/api/directory/organizations', {
    token,
    cookie,
    data: { name, tenantId },
  })
  expect(response.status(), 'POST /api/directory/organizations should return 201').toBe(201)
  const body = await readJsonSafe<CreateResponse>(response)
  return expectId(body?.id, 'Organization create response should contain an id')
}

function createUser(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  email: string,
  options: { password?: string; sendInviteEmail?: boolean } = {},
) {
  return apiRequest(request, 'POST', '/api/auth/users', {
    token,
    data: {
      email,
      organizationId,
      ...(options.sendInviteEmail
        ? { sendInviteEmail: true }
        : { password: options.password ?? 'StrongSecret123!' }),
    },
  })
}

async function readActiveResetIds(userId: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from password_resets where user_id = $1 and used_at is null and expires_at > now()',
      [userId],
    )
    return result.rows.map((row) => row.id)
  })
}

/**
 * TC-AUTH-047: User email uniqueness is scoped per-tenant, not globally (#2934).
 *
 * Before the fix the `users_email_unique` global constraint (and a globally-scoped
 * application duplicate check) let one tenant's email registration block any other tenant
 * from using the same address and leaked cross-tenant account existence. The same email must
 * now be usable across tenants, while remaining unique within a single tenant.
 *
 * Covers: POST /api/auth/users (create command duplicate-email handling + DB constraint).
 */
test.describe('TC-AUTH-047: Per-tenant user email uniqueness', () => {
  test('allows the same email in different tenants but rejects duplicates within a tenant', async ({ request }) => {
    const stamp = Date.now()
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId: actorTenantId, organizationId: actorOrganizationId } = getTokenContext(token)
    const actorCookie = scopeCookie(actorTenantId, actorOrganizationId || null)
    const sharedEmail = `qa-auth-047-${stamp}@example.com`

    let tenantA: string | null = null
    let tenantB: string | null = null
    let organizationA: string | null = null
    let organizationB: string | null = null
    let userAId: string | null = null
    let userBId: string | null = null

    try {
      tenantA = await createTenant(request, token, `QA AUTH 047 Tenant A ${stamp}`)
      tenantB = await createTenant(request, token, `QA AUTH 047 Tenant B ${stamp}`)
      organizationA = await createOrganization(request, token, actorCookie, tenantA, `QA AUTH 047 Org A ${stamp}`)
      organizationB = await createOrganization(request, token, actorCookie, tenantB, `QA AUTH 047 Org B ${stamp}`)

      // 1) Create the user in tenant A.
      const firstResponse = await createUser(request, token, organizationA, sharedEmail)
      expect(firstResponse.status(), 'first user create in tenant A should succeed').toBe(201)
      userAId = expectId((await readJsonSafe<CreateResponse>(firstResponse))?.id, 'first user id')

      // 2) The SAME email in a DIFFERENT tenant must succeed (the #2934 fix). Before the fix
      //    this returned 400 (global app check) or 500 (global unique constraint).
      const crossTenantResponse = await createUser(request, token, organizationB, sharedEmail)
      expect(
        crossTenantResponse.status(),
        'same email in a separate tenant should succeed under per-tenant uniqueness',
      ).toBe(201)
      userBId = expectId((await readJsonSafe<CreateResponse>(crossTenantResponse))?.id, 'second user id')

      // 3) Reusing the email a second time WITHIN tenant A must still be rejected.
      const sameTenantDuplicate = await createUser(request, token, organizationA, sharedEmail)
      expect(
        sameTenantDuplicate.status(),
        'duplicate email within the same tenant should be rejected',
      ).toBe(400)
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', userAId)
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', userBId)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', organizationA)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', organizationB)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantA)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantB)
    }
  })

  test('does not let a colliding row in another tenant block unhinted sign-in or password reset (#14643)', async ({ request }) => {
    const stamp = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId: actorTenantId, organizationId: actorOrganizationId } = getTokenContext(token)
    const actorCookie = scopeCookie(actorTenantId, actorOrganizationId || null)
    const sharedEmail = `qa-auth-14643-${stamp}@example.com`
    const victimPassword = 'VictimSecret123!'
    const otherPassword = 'OtherTenantSecret456!'

    let tenantA: string | null = null
    let tenantB: string | null = null
    let organizationA: string | null = null
    let organizationB: string | null = null
    let userAId: string | null = null
    let userBId: string | null = null

    try {
      tenantA = await createTenant(request, token, `QA AUTH 14643 Tenant A ${stamp}`)
      tenantB = await createTenant(request, token, `QA AUTH 14643 Tenant B ${stamp}`)
      organizationA = await createOrganization(request, token, actorCookie, tenantA, `QA AUTH 14643 Org A ${stamp}`)
      organizationB = await createOrganization(request, token, actorCookie, tenantB, `QA AUTH 14643 Org B ${stamp}`)

      // 1) Create victim in tenant A with a local password.
      const victimCreate = await createUser(request, token, organizationA, sharedEmail, { password: victimPassword })
      expect(victimCreate.status(), 'victim user create in tenant A should succeed').toBe(201)
      userAId = expectId((await readJsonSafe<CreateResponse>(victimCreate))?.id, 'victim user id')

      // 2) Invite the SAME email in tenant B (passwordless row — Way 2 in #14643).
      const inviteCreate = await createUser(request, token, organizationB, sharedEmail, { sendInviteEmail: true })
      expect(inviteCreate.status(), 'invited user create in tenant B should succeed').toBe(201)
      userBId = expectId((await readJsonSafe<CreateResponse>(inviteCreate))?.id, 'invited user id')

      // Victim must still sign in without a tenantId despite the open invitation in tenant B.
      const loginWithInvite = await postAuthForm(request, '/api/auth/login', {
        email: sharedEmail,
        password: victimPassword,
      })
      expect(loginWithInvite.status(), 'unhinted sign-in must succeed when another tenant only has an open invite').toBe(200)
      const inviteLoginBody = await readJsonSafe<LoginResponse>(loginWithInvite)
      expect(inviteLoginBody?.ok).toBe(true)
      expect(getTokenContext(inviteLoginBody!.token!).tenantId).toBe(tenantA)

      // 3) Give tenant B's colliding row its own distinct password (Way 1/2 active password collision).
      const setOtherPassword = await apiRequest(request, 'PUT', '/api/auth/users', {
        token,
        data: { id: userBId, password: otherPassword },
      })
      expect(setOtherPassword.status(), 'updating tenant B user password should succeed').toBe(200)

      // Victim signs into tenant A without tenantId; tenant B user signs into tenant B without tenantId.
      const victimLogin = await postAuthForm(request, '/api/auth/login', {
        email: sharedEmail,
        password: victimPassword,
      })
      expect(victimLogin.status(), 'unhinted sign-in should resolve tenant A by unique password').toBe(200)
      expect(getTokenContext((await readJsonSafe<LoginResponse>(victimLogin))!.token!).tenantId).toBe(tenantA)

      const otherLogin = await postAuthForm(request, '/api/auth/login', {
        email: sharedEmail,
        password: otherPassword,
      })
      expect(otherLogin.status(), 'unhinted sign-in should resolve tenant B by unique password').toBe(200)
      expect(getTokenContext((await readJsonSafe<LoginResponse>(otherLogin))!.token!).tenantId).toBe(tenantB)

      // Wrong password must return the uniform 401 body matching an unknown address.
      const wrongLogin = await postAuthForm(request, '/api/auth/login', {
        email: sharedEmail,
        password: 'DefinitelyWrongPassword789!',
      })
      const unknownLogin = await postAuthForm(request, '/api/auth/login', {
        email: `qa-auth-14643-unknown-${stamp}@example.com`,
        password: 'DefinitelyWrongPassword789!',
      })
      expect(wrongLogin.status()).toBe(401)
      expect(unknownLogin.status()).toBe(401)
      expect(await readJsonSafe(wrongLogin)).toEqual(await readJsonSafe(unknownLogin))

      // 4) Unhinted password reset must issue an active reset token for BOTH active accounts.
      const resetsBeforeA = await readActiveResetIds(userAId)
      const resetsBeforeB = await readActiveResetIds(userBId)
      const resetRes = await postAuthForm(request, '/api/auth/reset', { email: sharedEmail })
      expect(resetRes.status()).toBe(200)
      expect(await readJsonSafe<{ ok?: boolean }>(resetRes)).toEqual({ ok: true })

      await expect.poll(async () => {
        const afterA = await readActiveResetIds(userAId!)
        const afterB = await readActiveResetIds(userBId!)
        const hasNewA = afterA.some((id) => !resetsBeforeA.includes(id))
        const hasNewB = afterB.some((id) => !resetsBeforeB.includes(id))
        return hasNewA && hasNewB
      }, { timeout: 10_000 }).toBe(true)

      // 5) Same password in both active tenants must fail closed with 401 when unhinted,
      //    while hinted login with tenantId still succeeds.
      const setSamePassword = await apiRequest(request, 'PUT', '/api/auth/users', {
        token,
        data: { id: userBId, password: victimPassword },
      })
      expect(setSamePassword.status()).toBe(200)

      const ambiguousLogin = await postAuthForm(request, '/api/auth/login', {
        email: sharedEmail,
        password: victimPassword,
      })
      expect(ambiguousLogin.status(), 'same password across two active tenants must return 401 without tenantId').toBe(401)

      const hintedLogin = await postAuthForm(request, '/api/auth/login', {
        email: sharedEmail,
        password: victimPassword,
        tenantId: tenantA,
      })
      expect(hintedLogin.status(), 'hinted login with tenantId must still succeed').toBe(200)
      expect(getTokenContext((await readJsonSafe<LoginResponse>(hintedLogin))!.token!).tenantId).toBe(tenantA)

      // 6) Deactivating tenant B's row (`isConfirmed: false`, SCIM delete state) must unblock
      //    unhinted login for tenant A even while both share the same password hash, and omit
      //    the deactivated account from unhinted password resets.
      const deactivateB = await apiRequest(request, 'PUT', '/api/auth/users', {
        token,
        data: { id: userBId, isConfirmed: false },
      })
      expect(deactivateB.status()).toBe(200)

      const loginAfterDeactivate = await postAuthForm(request, '/api/auth/login', {
        email: sharedEmail,
        password: victimPassword,
      })
      expect(loginAfterDeactivate.status(), 'deactivated colliding account must not block unhinted sign-in').toBe(200)
      expect(getTokenContext((await readJsonSafe<LoginResponse>(loginAfterDeactivate))!.token!).tenantId).toBe(tenantA)

      const resetsBeforeDeactivatedCheckA = await readActiveResetIds(userAId)
      const resetsBeforeDeactivatedCheckB = await readActiveResetIds(userBId)
      const resetAfterDeactivate = await postAuthForm(request, '/api/auth/reset', { email: sharedEmail })
      expect(resetAfterDeactivate.status()).toBe(200)

      await expect.poll(async () => {
        const afterA = await readActiveResetIds(userAId!)
        return afterA.some((id) => !resetsBeforeDeactivatedCheckA.includes(id))
      }, { timeout: 10_000 }).toBe(true)
      expect(await readActiveResetIds(userBId)).toEqual(resetsBeforeDeactivatedCheckB)
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', userAId)
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', userBId)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', organizationA)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', organizationB)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantA)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantB)
    }
  })

  test('limits password guesses per account when an address is used in two tenants (#14643)', async ({ request, playwright, baseURL }) => {
    const stamp = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId: actorTenantId, organizationId: actorOrganizationId } = getTokenContext(token)
    const actorCookie = scopeCookie(actorTenantId, actorOrganizationId || null)
    const sharedEmail = `qa-auth-14643-limit-${stamp}@example.com`
    const passwordA = 'FirstTenantSecret123!'
    const passwordB = 'SecondTenantSecret456!'
    const accountLimit = 15
    const addressPrefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}`
    let addressSequence = 0

    test.skip(process.env.OM_INTEGRATION_AUTH_RATE_LIMIT_FIXTURE === '1', 'Uses the default endpoint quotas')
    test.skip(!(await isAuthRateLimitingEnabled(request, `${addressPrefix}:ffff::1`)), 'Auth rate limiting is disabled in this runtime')

    let tenantA: string | null = null
    let tenantB: string | null = null
    let organizationA: string | null = null
    let organizationB: string | null = null
    let userAId: string | null = null
    let userBId: string | null = null

    async function signInFromNewBrowser(password: string, options: { tenantId?: string; cookie?: string } = {}) {
      addressSequence += 1
      const browser = await playwright.request.newContext({ baseURL })
      try {
        const response = await postAuthForm(
          browser,
          '/api/auth/login',
          { email: sharedEmail, password, ...(options.tenantId ? { tenantId: options.tenantId } : {}) },
          {
            'x-om-test-rate-limit': 'on',
            'x-forwarded-for': `${addressPrefix}:${addressSequence.toString(16)}::1`,
            ...(options.cookie ? { Cookie: options.cookie } : {}),
          },
        )
        const clientCookie = response.headersArray()
          .filter((header) => header.name.toLowerCase() === 'set-cookie')
          .map((header) => header.value.split(';')[0])
          .find((cookie) => cookie.startsWith('om_rl_client='))
        return { status: response.status(), clientCookie }
      } finally {
        await browser.dispose()
      }
    }

    try {
      tenantA = await createTenant(request, token, `QA AUTH 14643 Limit A ${stamp}`)
      tenantB = await createTenant(request, token, `QA AUTH 14643 Limit B ${stamp}`)
      organizationA = await createOrganization(request, token, actorCookie, tenantA, `QA AUTH 14643 Limit Org A ${stamp}`)
      organizationB = await createOrganization(request, token, actorCookie, tenantB, `QA AUTH 14643 Limit Org B ${stamp}`)
      const createA = await createUser(request, token, organizationA, sharedEmail, { password: passwordA })
      expect(createA.status()).toBe(201)
      userAId = expectId((await readJsonSafe<CreateResponse>(createA))?.id, 'account A id')
      const createB = await createUser(request, token, organizationB, sharedEmail, { password: passwordB })
      expect(createB.status()).toBe(201)
      userBId = expectId((await readJsonSafe<CreateResponse>(createB))?.id, 'account B id')

      const returningB = await signInFromNewBrowser(passwordB, { tenantId: tenantB })
      expect(returningB.status).toBe(200)
      expect(returningB.clientCookie, 'sign-in should issue a returning-browser cookie').toBeTruthy()

      let clientCookieA: string | undefined
      for (let attempt = 0; attempt < accountLimit; attempt += 1) {
        const guess = await signInFromNewBrowser(`WrongSecret-${attempt}!`, {
          tenantId: attempt % 2 === 0 ? tenantB : undefined,
          cookie: clientCookieA,
        })
        expect(guess.status).toBe(401)
        const signInA = await signInFromNewBrowser(passwordA, { tenantId: tenantA })
        expect(signInA.status).toBe(200)
        clientCookieA = signInA.clientCookie
      }

      expect((await signInFromNewBrowser(passwordB, { tenantId: tenantB })).status).toBe(401)
      expect((await signInFromNewBrowser(passwordB, { cookie: clientCookieA })).status).toBe(401)
      expect((await signInFromNewBrowser(passwordB, { tenantId: tenantB, cookie: returningB.clientCookie })).status).toBe(200)
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', userAId)
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', userBId)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', organizationA)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', organizationB)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantA)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantB)
    }
  })
})
