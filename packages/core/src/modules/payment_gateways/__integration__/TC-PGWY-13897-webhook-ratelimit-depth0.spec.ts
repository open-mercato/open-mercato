import { createHmac, randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  description: 'Payment webhook rate-limit isolation at trustProxyDepth=0 and per-IP enforcement at depth=1 (issue #13897)',
  dependsOnModules: ['payment_gateways', 'sales'],
}

const unavailable = isolatedAppInstanceUnavailableReason()
const MOCK_GATEWAY_WEBHOOK_SECRET = 'open-mercato-mock-dev-webhook-secret'
const MOCK_GATEWAY_SIGNATURE_HEADER = 'x-mock-signature'

function signMockWebhook(rawBody: string): string {
  return createHmac('sha256', MOCK_GATEWAY_WEBHOOK_SECRET).update(rawBody, 'utf-8').digest('hex')
}

async function createSessionOnInstance(
  request: APIRequestContext,
  baseUrl: string,
  token: string,
): Promise<{ transactionId: string; sessionId: string; status: string }> {
  const response = await request.post(`${baseUrl}/api/payment_gateways/sessions`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    data: {
      providerKey: 'mock',
      amount: 19.99,
      currencyCode: 'USD',
      captureMethod: 'manual',
      description: `TC-PGWY-13897 ${Date.now()}`,
    },
  })
  expect(response.ok(), `Failed to create payment session: ${response.status()} ${await response.text()}`).toBeTruthy()
  return response.json()
}

async function cleanupTransaction(transactionId: string | null, sessionId: string | null): Promise<void> {
  if (!transactionId && !sessionId) return
  await withClient(async (client) => {
    if (sessionId) {
      await client.query(
        'delete from gateway_webhook_events where provider_key = $1 and idempotency_key = $2',
        ['mock', sessionId],
      ).catch(() => undefined)
    }
    if (transactionId) {
      await client.query('delete from integration_logs where scope_entity_id = $1', [transactionId]).catch(() => undefined)
      await client.query('delete from gateway_payment_operations where transaction_id = $1', [transactionId]).catch(() => undefined)
      await client.query('delete from gateway_transactions where id = $1', [transactionId]).catch(() => undefined)
    }
  }).catch(() => undefined)
}

test.describe('TC-PGWY-13897: payment webhook rate-limit isolation at trustProxyDepth=0', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_pgwy_13897_d0_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '0',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        MOCK_GATEWAY_WEBHOOK_SECRET,
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('accepts a valid webhook after 60+ unsigned requests at trustProxyDepth=0 and keeps another provider isolated', async ({
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    let transactionId: string | null = null
    let sessionId: string | null = null
    const anonRequest = await playwrightRequest.newContext()

    try {
      const token = await getAuthToken(request)
      const session = await createSessionOnInstance(request, app.baseUrl, token)
      transactionId = session.transactionId
      sessionId = session.sessionId
      expect(session.status).toBe('authorized')

      const mockWebhookUrl = `${app.baseUrl}/api/payment_gateways/webhook/mock`
      const unsignedBody = JSON.stringify({
        type: 'payment.captured',
        id: session.sessionId,
        data: { id: session.sessionId, status: 'captured', amount: 19.99 },
      })

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await anonRequest.post(mockWebhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `198.51.100.${(attempt % 200) + 1}`,
          },
          data: unsignedBody,
        })
        expect(res.status(), `unsigned attempt ${attempt + 1} should fail verification with 401`).toBe(401)
      }

      const throttledUnsigned = await anonRequest.post(mockWebhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.250',
        },
        data: unsignedBody,
      })
      expect(throttledUnsigned.status(), '61st unsigned request should hit unverified bucket 429').toBe(429)
      expect(throttledUnsigned.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
      expect(throttledUnsigned.headers()['x-ratelimit-limit']).toBe('60')
      expect(throttledUnsigned.headers()['x-ratelimit-remaining']).toBe('0')

      // Control: another registered webhook provider stays isolated from mock's unverified bucket.
      const providersRes = await request.get(`${app.baseUrl}/api/payment_gateways/providers`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(providersRes.ok(), `GET /api/payment_gateways/providers failed: ${providersRes.status()}`).toBeTruthy()
      const providersBody = await readJsonSafe<{ items?: Array<{ providerKey?: string }> }>(providersRes)
      const candidateProviders = [
        'mock_usd',
        ...(providersBody?.items ?? [])
          .map((entry) => entry.providerKey)
          .filter((key): key is string => typeof key === 'string' && key !== 'mock' && key !== 'mock_usd'),
      ]

      let verifiedOtherProvider: string | null = null
      for (const providerKey of candidateProviders) {
        const otherRes = await anonRequest.post(`${app.baseUrl}/api/payment_gateways/webhook/${providerKey}`, {
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ id: 'unsigned-isolation-probe' }),
        })
        if (otherRes.status() === 404) continue
        expect(
          otherRes.status(),
          `provider ${providerKey} must not be rate limited by mock's unsigned flood`,
        ).not.toBe(429)
        verifiedOtherProvider = providerKey
        break
      }
      expect(verifiedOtherProvider, 'expected at least one secondary registered webhook provider').toBeTruthy()

      // Valid signed webhook for the flooded provider MUST still be accepted.
      const validBody = JSON.stringify({
        type: 'payment.captured',
        id: session.sessionId,
        data: { id: session.sessionId, status: 'captured', amount: 19.99 },
      })
      const validRes = await anonRequest.post(mockWebhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          [MOCK_GATEWAY_SIGNATURE_HEADER]: signMockWebhook(validBody),
        },
        data: validBody,
      })
      expect(validRes.status(), await validRes.text()).toBe(202)

      let currentStatus = 'authorized'
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const statusRes = await request.get(
          `${app.baseUrl}/api/payment_gateways/status?transactionId=${session.transactionId}`,
          { headers: { Authorization: `Bearer ${token}` } },
        )
        const statusBody = await readJsonSafe<{ status?: string }>(statusRes)
        currentStatus = statusBody?.status ?? currentStatus
        if (currentStatus === 'captured') break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(currentStatus).toBe('captured')
    } finally {
      await anonRequest.dispose()
      await cleanupTransaction(transactionId, sessionId)
    }
  })
})

test.describe('TC-PGWY-13897: payment webhook IP rate limiting at trustProxyDepth=1', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_pgwy_13897_d1_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '1',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        MOCK_GATEWAY_WEBHOOK_SECRET,
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('continues to enforce per-IP pre-body rate limiting when trustProxyDepth=1', async ({ request }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    let transactionId: string | null = null
    let sessionId: string | null = null
    const anonRequest = await playwrightRequest.newContext()

    try {
      const token = await getAuthToken(request)
      const session = await createSessionOnInstance(request, app.baseUrl, token)
      transactionId = session.transactionId
      sessionId = session.sessionId

      const mockWebhookUrl = `${app.baseUrl}/api/payment_gateways/webhook/mock`
      const ipA = '203.0.113.41'
      const ipB = '203.0.113.42'
      const validBody = JSON.stringify({
        type: 'payment.captured',
        id: session.sessionId,
        data: { id: session.sessionId, status: 'captured', amount: 19.99 },
      })
      const validSignature = signMockWebhook(validBody)

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await anonRequest.post(mockWebhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': ipA,
          },
          data: validBody,
        })
        expect(res.status(), `IP A attempt ${attempt + 1} should return 401`).toBe(401)
      }

      const limitedSameIp = await anonRequest.post(mockWebhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': ipA,
          [MOCK_GATEWAY_SIGNATURE_HEADER]: validSignature,
        },
        data: validBody,
      })
      expect(limitedSameIp.status(), 'exhausted trusted IP must be rate limited before verification').toBe(429)
      expect(limitedSameIp.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
      expect(limitedSameIp.headers()['x-ratelimit-limit']).toBe('60')

      const allowedOtherIp = await anonRequest.post(mockWebhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': ipB,
          [MOCK_GATEWAY_SIGNATURE_HEADER]: validSignature,
        },
        data: validBody,
      })
      expect(allowedOtherIp.status(), 'a different trusted IP must remain allowed').toBe(202)
    } finally {
      await anonRequest.dispose()
      await cleanupTransaction(transactionId, sessionId)
    }
  })
})
