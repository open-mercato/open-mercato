import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCustomerUserFixture, deleteCustomerUserFixture, portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isolatedAppInstanceUnavailableReason, startIsolatedAppInstance, type IsolatedAppInstance } from '@open-mercato/core/helpers/integration/appInstance'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

export const integrationMeta = { requiredModules: ['auth', 'customer_accounts', 'dashboards'] }

const creation = { algorithm: 'argon2id' as const, version: 19 as const, memoryCost: 19456, timeCost: 2, parallelism: 1, saltLength: 16, outputLength: 32 }
const audit = { ...creation, memoryCost: 2048, timeCost: 3 }
const profiles = [
  { name: 'bcrypt10', algorithm: 'bcrypt' as const, cost: 10 },
  { name: 'creation', ...creation },
  { name: 'above-work', ...audit, timeCost: 4 },
  { name: 'lanes', ...audit, timeCost: 1, parallelism: 2 },
  { name: 'version16', ...audit, version: 16 as const, timeCost: 1 },
  { name: 'tiny-gap', ...audit, memoryCost: 6140, timeCost: 1 },
  { name: 'alignment', ...audit, memoryCost: 1028 },
  { name: 'equal-work', ...audit, memoryCost: 3072, timeCost: 2 },
  { name: 'salt-output', ...audit, saltLength: 8, outputLength: 64 },
  { name: 'padding-control', ...audit, memoryCost: 1024 },
]

type Actor = { id: string; email: string; password: string; kind: 'staff' | 'portal'; originalHash: string }

test.describe('TC-AUTH-11489: existing credentials in an opted-in serving process', () => {
  const actors = new Map<string, Actor>()
  let adminToken: string | null = null
  let roleId: string | null = null
  let browserRoleId: string | null = null
  let tenantId = ''
  let organizationId = ''
  let instance: IsolatedAppInstance | undefined
  let serving: APIRequestContext | undefined

  async function storedHash(actor: Actor): Promise<string> {
    return withClient(async (client) => {
      const table = actor.kind === 'staff' ? 'users' : 'customer_users'
      const result = await client.query<{ password_hash: string }>(
        `select password_hash from ${table} where id = $1 and tenant_id = $2 and organization_id = $3 and deleted_at is null`,
        [actor.id, tenantId, organizationId],
      )
      expect(result.rows).toHaveLength(1)
      return result.rows[0].password_hash
    })
  }

  test.beforeAll(async ({ request }) => {
    const unavailableReason = isolatedAppInstanceUnavailableReason()
    test.skip(Boolean(unavailableReason), unavailableReason ?? '')
    expect(process.env.OM_INTEGRATION_TEST, 'requires the owned ephemeral integration runner').toBe('true')
    expect(process.env.DATABASE_URL, 'runner must supply its DB explicitly; never fall back to a developer .env').toBeTruthy()
    const native = await import('@node-rs/argon2')
    const bcrypt = await import('bcryptjs')
    adminToken = await getAuthToken(request)
    const scope = getTokenContext(adminToken)
    tenantId = scope.tenantId
    organizationId = scope.organizationId
    expect(tenantId).toBeTruthy()
    expect(organizationId).toBeTruthy()
    roleId = await createRoleFixture(request, adminToken, { name: `qa-schedule-${randomUUID()}` })

    for (const profile of profiles) {
      for (const kind of ['staff', 'portal'] as const) {
        const stamp = randomUUID()
        const password = `Schedule1!${stamp}`
        const email = `qa-schedule-${stamp}@test.local`
        const id = kind === 'staff'
          ? await createUserFixture(request, adminToken, { email, password, organizationId, roles: [roleId] })
          : (await createCustomerUserFixture(request, adminToken, { email, password })).id
        const actor: Actor = { id, email, password, kind, originalHash: '' }
        actors.set(`${kind}:${profile.name}`, actor)
        actor.originalHash = profile.algorithm === 'bcrypt'
          ? await bcrypt.hash(password, profile.cost)
          : await native.hash(password, {
            memoryCost: profile.memoryCost, timeCost: profile.timeCost, parallelism: profile.parallelism,
            algorithm: 2, version: profile.version === 16 ? 0 : 1,
            salt: Buffer.alloc(profile.saltLength, 7), outputLen: profile.outputLength,
          })
        await withClient(async (client) => {
          const table = kind === 'staff' ? 'users' : 'customer_users'
          const result = await client.query(
            `update ${table} set password_hash = $1, updated_at = now() where id = $2 and tenant_id = $3 and organization_id = $4 and deleted_at is null`,
            [actor.originalHash, id, tenantId, organizationId],
          )
          expect(result.rowCount).toBe(1)
        })
        expect(await storedHash(actor) === actor.originalHash, 'fixture hash must remain unchanged').toBe(true)
      }
    }

    browserRoleId = await createRoleFixture(request, adminToken, { name: `qa-browser-${randomUUID()}` })
    await setRoleAclFeatures(request, adminToken, { roleId: browserRoleId, features: ['dashboards.view'] })
    for (const mode of ['scheduled', 'bare']) {
      const password = `Browser1!${randomUUID()}`
      const email = `qa-first-browser-${randomUUID()}@test.local`
      const id = await createUserFixture(request, adminToken, { email, password, organizationId, roles: [browserRoleId] })
      const actor: Actor = { id, email, password, kind: 'staff', originalHash: '' }
      actors.set(`browser:${mode}`, actor)
      actor.originalHash = await bcrypt.hash(password, 10)
      await withClient(async (client) => {
        const result = await client.query('update users set password_hash = $1, updated_at = now() where id = $2 and tenant_id = $3 and organization_id = $4 and deleted_at is null', [actor.originalHash, id, tenantId, organizationId])
        expect(result.rowCount).toBe(1)
      })
      expect(await storedHash(actor) === actor.originalHash, 'untouched browser fixture must start with its bcrypt hash').toBe(true)
    }

    const argonProfiles = profiles.filter((profile) => profile.algorithm === 'argon2id')
    const schedule = {
      profiles: profiles.map(({ name: _name, ...profile }) => profile),
      budgets: {
        maxProfileCount: profiles.length, maxMemoryKiB: creation.memoryCost,
        maxWorkKiBPasses: 3 * argonProfiles.reduce((sum, profile) => sum + profile.memoryCost * profile.timeCost, 0),
        maxBcryptWork: 3 * 2 ** 10, maxSaltLength: 16, maxOutputLength: 64,
        maxConcurrentMemoryKiB: creation.memoryCost, maxConcurrency: 1, maxQueue: 2,
      },
    }
    instance = await startIsolatedAppInstance({ env: {
      OM_PASSWORD_HASH: 'argon2id', OM_PASSWORD_ARGON2_MEMORY_KIB: String(creation.memoryCost),
      OM_PASSWORD_ARGON2_TIME_COST: String(creation.timeCost), OM_PASSWORD_ARGON2_PARALLELISM: String(creation.parallelism),
      OM_PASSWORD_VERIFY_SCHEDULE: JSON.stringify(schedule),
    } })
    serving = await playwrightRequest.newContext({ baseURL: instance.baseUrl })
  })

  test.afterAll(async ({ request }) => {
    try {
      await serving?.dispose()
    } finally {
      try {
        await instance?.stop()
      } finally {
        for (const actor of actors.values()) {
          if (actor.kind === 'staff') await deleteUserIfExists(request, adminToken, actor.id)
          else await deleteCustomerUserFixture(request, adminToken, actor.id)
        }
        await deleteRoleIfExists(request, adminToken, browserRoleId)
        await deleteRoleIfExists(request, adminToken, roleId)
      }
    }
  })

  for (const mode of ['scheduled', 'bare'] as const) {
    test(`TC-AUTH-11462 (${mode}): first browser submission of an untouched bcrypt credential signs in and persists migration`, async ({ browser }) => {
      const actor = actors.get(`browser:${mode}`)
      if (!actor || !instance) throw new Error('[internal] first browser login fixture did not initialize')
      expect(await storedHash(actor) === actor.originalHash, 'API journeys must not premigrate the browser fixture').toBe(true)
      const countSessions = () => withClient(async (client) => {
        const result = await client.query<{ total: string }>('select count(*)::text as total from sessions s join users u on u.id = s.user_id where u.id = $1 and u.tenant_id = $2 and u.organization_id = $3 and s.deleted_at is null and s.expires_at > now()', [actor.id, tenantId, organizationId])
        return Number(result.rows[0].total)
      })
      expect(await countSessions()).toBe(0)
      let bareInstance: IsolatedAppInstance | undefined
      let context: Awaited<ReturnType<typeof browser.newContext>> | undefined
      try {
        if (mode === 'bare') {
          expect(process.env.OM_PASSWORD_VERIFY_SCHEDULE === undefined, 'bare-mode runner must not inherit schedule opt-in').toBe(true)
          bareInstance = await startIsolatedAppInstance({ env: {
            OM_PASSWORD_HASH: 'argon2id', OM_PASSWORD_ARGON2_MEMORY_KIB: String(creation.memoryCost),
            OM_PASSWORD_ARGON2_TIME_COST: String(creation.timeCost), OM_PASSWORD_ARGON2_PARALLELISM: String(creation.parallelism),
          } })
        }
        const baseURL = bareInstance?.baseUrl ?? instance.baseUrl
        context = await browser.newContext({ baseURL, locale: 'en-US' })
        const page = await context.newPage()
        await acknowledgeGlobalNotices(page, baseURL)
        await page.goto(`/login?tenant=${encodeURIComponent(tenantId)}`)
        const form = page.locator('form[data-auth-ready="1"]')
        await expect(form).toBeVisible()
        await form.getByLabel('Email').fill(actor.email)
        await form.getByLabel('Password', { exact: true }).fill(actor.password)
        let loginRequests = 0
        page.on('request', (request) => {
          if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/login') loginRequests += 1
        })
        const [response] = await Promise.all([
          page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/auth/login'),
          form.getByRole('button', { name: /sign in|login/i }).click(),
        ])
        expect(response.status()).toBe(200)
        expect(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/.test(await storedHash(actor)), 'first browser request must persist creation-profile migration').toBe(true)
        await expect(page).toHaveURL(/\/backend(?:[/?#]|$)/)
        const authenticated = await page.evaluate(async (email) => {
          const response = await fetch('/api/auth/profile', { credentials: 'same-origin' })
          const identity: unknown = response.ok ? await response.json() : null
          return {
            status: response.status,
            matchesFixture: typeof identity === 'object' && identity !== null && 'email' in identity && identity.email === email,
          }
        }, actor.email)
        expect(authenticated.status).toBe(200)
        expect(authenticated.matchesFixture, 'browser cookies must authenticate this fixture').toBe(true)
        expect(await countSessions()).toBe(1)
        expect(loginRequests, 'no second login submission may repair the first attempt').toBe(1)
        await expect(page.locator('form[data-auth-ready="1"]')).toHaveCount(0)
      } finally {
        try {
          await context?.close()
        } finally {
          await bareInstance?.stop()
        }
      }
    })
  }

  for (const profile of profiles) {
    for (const kind of ['staff', 'portal'] as const) {
      test(`${kind} ${profile.name}: wrong password preserves hash, first and repeated correct login establish sessions`, async () => {
        const actor = actors.get(`${kind}:${profile.name}`)
        if (!actor || !serving) throw new Error('[internal] serving schedule fixture did not initialize')
        const wrong = kind === 'staff'
          ? await serving.post('/api/auth/login', { form: { email: actor.email, password: 'Wrong1!Password', tenantId } })
          : await serving.post('/api/customer_accounts/login', { data: { email: actor.email, password: 'Wrong1!Password', tenantId } })
        expect(wrong.status()).toBe(401)
        expect(/(?:auth_token|session_token)=[^;]/.test(wrong.headers()['set-cookie'] ?? ''), 'wrong password must not issue session cookies').toBe(false)
        expect(await storedHash(actor) === actor.originalHash, 'wrong password must not migrate the fixture hash').toBe(true)

        let firstMigratedHash: string | undefined
        const assertPersistedMigration = async (attempt: 'first' | 'repeat') => {
          const persistedHash = await storedHash(actor)
          expect(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/.test(persistedHash), `${attempt} login must persist the creation profile`).toBe(true)
          expect(persistedHash === actor.originalHash, 'only a current-profile fixture must retain its original hash').toBe(profile.name === 'creation')
          if (attempt === 'first') firstMigratedHash = persistedHash
          else {
            expect(firstMigratedHash !== undefined, 'first-login migration must be checked before repeat').toBe(true)
            expect(persistedHash === firstMigratedHash, 'repeat login must retain the first migrated hash').toBe(true)
          }
        }

        for (const attempt of ['first', 'repeat'] as const) {
          if (kind === 'staff') {
            const response = await serving.post('/api/auth/login', { form: { email: actor.email, password: actor.password, tenantId, remember: '1' } })
            expect(response.status(), `${attempt} correct login`).toBe(200)
            const body = await readJsonSafe<{ ok?: boolean; token?: string; refreshToken?: string }>(response)
            expect(body?.ok).toBe(true)
            expect(body?.token).toBeTruthy()
            expect(body?.refreshToken).toBeTruthy()
            await assertPersistedMigration(attempt)
            const authenticated = await serving.get('/api/auth/profile', { headers: { Authorization: `Bearer ${body!.token}` } })
            expect(authenticated.status()).toBe(200)
            const identity = await readJsonSafe<{ email?: string }>(authenticated)
            expect(identity?.email).toBe(actor.email)
            const refresh = await serving.post('/api/auth/session/refresh', { data: { refreshToken: body!.refreshToken } })
            expect(refresh.status()).toBe(200)
            const refreshed = await readJsonSafe<{ accessToken?: string }>(refresh)
            expect(refreshed?.accessToken).toBeTruthy()
          } else {
            const session = await portalLogin(serving, { email: actor.email, password: actor.password, tenantId })
            await assertPersistedMigration(attempt)
            const authenticated = await serving.get('/api/customer_accounts/portal/sessions', { headers: { Cookie: session.cookieHeader } })
            expect(authenticated.status()).toBe(200)
            const refresh = await serving.post('/api/customer_accounts/portal/sessions-refresh', { headers: { Cookie: session.cookieHeader } })
            expect(refresh.status()).toBe(200)
          }
        }
      })
    }
  }
})
