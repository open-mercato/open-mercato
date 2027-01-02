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
  description: 'Payment webhook rate-limit isolation at trustProxyDepth=0 (including steady invalid floods, #13897/#14974) and per-IP enforcement at depth=1',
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

test.describe('TC-PGWY-14974: payment webhook isolation under steady novel invalid flood at trustProxyDepth=0', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_pgwy_14974_d0_${randomUUID().slice(0, 8)}`,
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

  test('keeps genuine callbacks for stored payments accepted during a steady flow of novel invalid callbacks at trustProxyDepth=0 (#14974)', async ({
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    const createdSessions: Array<{ transactionId: string; sessionId: string }> = []
    const anonRequest = await playwrightRequest.newContext()

    try {
      const token = await getAuthToken(request)
      const floodedSession = await createSessionOnInstance(request, app.baseUrl, token)
      createdSessions.push({ transactionId: floodedSession.transactionId, sessionId: floodedSession.sessionId })

      const genuineSessions: Array<{ transactionId: string; sessionId: string }> = []
      for (let i = 0; i < 4; i += 1) {
        const session = await createSessionOnInstance(request, app.baseUrl, token)
        createdSessions.push({ transactionId: session.transactionId, sessionId: session.sessionId })
        genuineSessions.push({ transactionId: session.transactionId, sessionId: session.sessionId })
      }

      const mockWebhookUrl = `${app.baseUrl}/api/payment_gateways/webhook/mock`

      // 1. Fully exhaust floodedSession's per-reference bucket (60) + provider unverified bucket (60)
      //    and drain floodedSession's 10-per-10s admission bucket with 72 novel invalid callbacks.
      for (let i = 0; i < 60; i += 1) {
        const invalidBody = JSON.stringify({
          type: 'payment.captured',
          id: floodedSession.sessionId,
          data: { id: floodedSession.sessionId, status: 'captured', nonce: i },
        })
        const res = await anonRequest.post(mockWebhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_GATEWAY_SIGNATURE_HEADER]: `invalid-sig-${i}`,
          },
          data: invalidBody,
        })
        expect(res.status(), `floodedSession attempt ${i + 1} should return 401`).toBe(401)
      }
      for (let i = 0; i < 12; i += 1) {
        const invalidBody = JSON.stringify({
          type: 'payment.captured',
          id: floodedSession.sessionId,
          data: { id: floodedSession.sessionId, status: 'captured', drain: i },
        })
        const res = await anonRequest.post(mockWebhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_GATEWAY_SIGNATURE_HEADER]: `drain-sig-${i}`,
          },
          data: invalidBody,
        })
        expect(res.status(), `floodedSession drain attempt ${i + 1} should return 429`).toBe(429)
      }

      // 2. Keep sending novel invalid callbacks (invented references + floodedSession probes)
      //    interleaved with genuine signed callbacks for stored payments — every genuine callback MUST return 202.
      for (let idx = 0; idx < genuineSessions.length; idx += 1) {
        for (let burst = 0; burst < 6; burst += 1) {
          const invalidRef = burst % 2 === 0
            ? `steady-flood-${idx}-${burst}-${randomUUID().slice(0, 8)}`
            : floodedSession.sessionId
          const invalidBody = JSON.stringify({
            type: 'payment.captured',
            id: invalidRef,
            data: { id: invalidRef, status: 'captured', idx, burst },
          })
          const noiseRes = await anonRequest.post(mockWebhookUrl, {
            headers: {
              'Content-Type': 'application/json',
              [MOCK_GATEWAY_SIGNATURE_HEADER]: `steady-bad-sig-${idx}-${burst}`,
            },
            data: invalidBody,
          })
          expect(noiseRes.status(), 'steady novel invalid callback should be rate limited (429)').toBe(429)
        }

        const target = genuineSessions[idx]
        const validBody = JSON.stringify({
          type: 'payment.captured',
          id: target.sessionId,
          data: { id: target.sessionId, status: 'captured', amount: 19.99 },
        })
        const validRes = await anonRequest.post(mockWebhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_GATEWAY_SIGNATURE_HEADER]: signMockWebhook(validBody),
          },
          data: validBody,
        })
        expect(validRes.status(), `genuine callback ${idx + 1} was starved: ${await validRes.text()}`).toBe(202)
      }

      // 3. Fire a concurrent burst of rotating fresh unrecognized references alongside a genuine
      //    signed callback for a newly created session — rotating fresh probes are throttled
      //    pre-DB (429) while the established session callback still succeeds (202).
      const concurrentSession = await createSessionOnInstance(request, app.baseUrl, token)
      createdSessions.push({ transactionId: concurrentSession.transactionId, sessionId: concurrentSession.sessionId })
      const concurrentValidBody = JSON.stringify({
        type: 'payment.captured',
        id: concurrentSession.sessionId,
        data: { id: concurrentSession.sessionId, status: 'captured', amount: 19.99 },
      })
      const rotatingPromises = Array.from({ length: 16 }, (_, idx) => {
        const ref = `concurrent-rotating-${idx}-${randomUUID().slice(0, 8)}`
        return anonRequest.post(mockWebhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_GATEWAY_SIGNATURE_HEADER]: `rotating-sig-${idx}`,
          },
          data: JSON.stringify({
            type: 'payment.captured',
            id: ref,
            data: { id: ref, status: 'captured', idx },
          }),
        })
      })
      const [concurrentValidRes, ...rotatingResults] = await Promise.all([
        anonRequest.post(mockWebhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_GATEWAY_SIGNATURE_HEADER]: signMockWebhook(concurrentValidBody),
          },
          data: concurrentValidBody,
        }),
        ...rotatingPromises,
      ])
      expect(concurrentValidRes.status(), `concurrent genuine callback was starved: ${await concurrentValidRes.text()}`).toBe(202)
      for (const res of rotatingResults) {
        expect(res.status(), 'rotating unrecognized callback under exhaustion should be rate limited (429)').toBe(429)
      }

      // 4. Confirm the concurrent genuine payment actually transitioned to captured.
      let currentStatus = 'authorized'
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const statusRes = await request.get(
          `${app.baseUrl}/api/payment_gateways/status?transactionId=${concurrentSession.transactionId}`,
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
      for (const item of createdSessions) {
        await cleanupTransaction(item.transactionId, item.sessionId)
      }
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
