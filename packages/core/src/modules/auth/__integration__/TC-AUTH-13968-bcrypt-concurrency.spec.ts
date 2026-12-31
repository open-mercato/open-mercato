import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isolatedAppInstanceUnavailableReason, startIsolatedAppInstance, type IsolatedAppInstance } from '@open-mercato/core/helpers/integration/appInstance'

export const integrationMeta = { requiredModules: ['auth'] }

test.describe('TC-AUTH-13968: bcrypt password checks run off-thread behind concurrency limits', () => {
  let adminToken: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  let userEmail = ''
  let userPassword = ''
  let tenantId = ''
  let instance: IsolatedAppInstance | undefined
  let serving: APIRequestContext | undefined

  test.beforeAll(async ({ request }) => {
    const unavailableReason = isolatedAppInstanceUnavailableReason()
    test.skip(Boolean(unavailableReason), unavailableReason ?? '')
    expect(process.env.OM_INTEGRATION_TEST, 'requires the owned ephemeral integration runner').toBe('true')
    expect(process.env.DATABASE_URL, 'runner must supply its DB explicitly; never fall back to a developer .env').toBeTruthy()

    adminToken = await getAuthToken(request)
    const scope = getTokenContext(adminToken)
    tenantId = scope.tenantId
    const organizationId = scope.organizationId
    expect(tenantId).toBeTruthy()
    expect(organizationId).toBeTruthy()

    const stamp = randomUUID()
    userEmail = `qa-13968-${stamp}@test.local`
    userPassword = `Bcrypt13968!${stamp}`
    roleId = await createRoleFixture(request, adminToken, { name: `qa-13968-${stamp}` })
    userId = await createUserFixture(request, adminToken, {
      email: userEmail,
      password: userPassword,
      organizationId,
      roles: [roleId],
    })

    instance = await startIsolatedAppInstance({
      env: {
        OM_PASSWORD_HASH: 'bcrypt',
        OM_PASSWORD_ARGON2_MAX_CONCURRENCY: '1',
        OM_PASSWORD_ARGON2_MAX_QUEUE: '1',
      },
    })
    serving = await playwrightRequest.newContext({ baseURL: instance.baseUrl })
  })

  test.afterAll(async ({ request }) => {
    try {
      await serving?.dispose()
    } finally {
      try {
        await instance?.stop()
      } finally {
        try {
          await deleteUserIfExists(request, adminToken, userId)
        } finally {
          await deleteRoleIfExists(request, adminToken, roleId)
        }
      }
    }
  })

  test('bounds parallel default bcrypt logins with 503 backpressure, keeps /api/healthz responsive, and preserves existing hashes', async () => {
    if (!serving) throw new Error('[internal] isolated serving client did not initialize')

    // Warm up the worker thread and verify an existing bcrypt user authenticates and wrong password rejects.
    const validInitial = await serving.post('/api/auth/login', {
      form: { email: userEmail, password: userPassword, tenantId },
    })
    expect(validInitial.status()).toBe(200)

    const wrongInitial = await serving.post('/api/auth/login', {
      form: { email: userEmail, password: 'WrongPassword13968!', tenantId },
    })
    expect(wrongInitial.status()).toBe(401)

    // Send 8 parallel login requests (mix of existing user + distinct unknown emails so rate limits do not trip)
    // alongside an unrelated /api/healthz check. With maxConcurrency=1 and maxQueue=1, excess attempts must get 503.
    const burstTag = randomUUID()
    const burstPromise = Promise.all(
      Array.from({ length: 8 }, (_unused, index) => (
        serving!.post('/api/auth/login', {
          form: {
            email: index === 0 ? userEmail : `qa-13968-miss-${index}-${burstTag}@test.local`,
            password: 'WrongPassword13968!',
            tenantId,
          },
        })
      )),
    )
    const [healthResponse, burstResponses] = await Promise.all([
      serving.get('/api/healthz'),
      burstPromise,
    ])
    expect(healthResponse.status()).toBe(200)
    const healthBody = await readJsonSafe<{ status?: string }>(healthResponse)
    expect(healthBody?.status).toBe('ok')
    const statuses = burstResponses.map((res) => res.status())
    expect(statuses.some((status) => status === 503)).toBe(true)
    for (const response of burstResponses) {
      expect([401, 503]).toContain(response.status())
      if (response.status() === 503) {
        expect(response.headers()['retry-after']).toBe('1')
        const body = await readJsonSafe<{ ok?: boolean; error?: string }>(response)
        expect(body?.ok).toBe(false)
        expect(typeof body?.error).toBe('string')
      }
    }

    // After the burst drains, the existing bcrypt user must still authenticate cleanly.
    const recovered = await serving.post('/api/auth/login', {
      form: { email: userEmail, password: userPassword, tenantId },
    })
    expect(recovered.status()).toBe(200)
  })
})
