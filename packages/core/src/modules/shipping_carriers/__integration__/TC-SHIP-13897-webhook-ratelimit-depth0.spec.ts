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
import { defaultDestination, defaultOrigin, defaultPackage } from './helpers/fixtures'

export const integrationMeta = {
  description: 'Shipping carrier webhook rate-limit isolation at trustProxyDepth=0 (including steady invalid floods, #13897/#14974) and per-IP enforcement at depth=1',
  dependsOnModules: ['shipping_carriers'],
}

const unavailable = isolatedAppInstanceUnavailableReason()
const MOCK_CARRIER_WEBHOOK_SECRET = 'open-mercato-mock-dev-carrier-webhook-secret'
const MOCK_CARRIER_SIGNATURE_HEADER = 'x-mock-carrier-signature'

function signCarrierWebhook(rawBody: string): string {
  return createHmac('sha256', MOCK_CARRIER_WEBHOOK_SECRET).update(rawBody, 'utf-8').digest('hex')
}

async function createShipmentOnInstance(
  request: APIRequestContext,
  baseUrl: string,
  token: string,
): Promise<{ shipmentId: string; carrierShipmentId: string; trackingNumber: string }> {
  const response = await request.post(`${baseUrl}/api/shipping-carriers/shipments`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    data: {
      providerKey: 'mock_carrier',
      orderId: crypto.randomUUID(),
      origin: defaultOrigin(),
      destination: defaultDestination(),
      packages: [defaultPackage()],
      serviceCode: 'standard',
    },
  })
  expect(response.ok(), `Failed to create shipment: ${response.status()} ${await response.text()}`).toBeTruthy()
  return response.json()
}

async function cleanupShipment(shipmentId: string | null): Promise<void> {
  if (!shipmentId) return
  await withClient(async (client) => {
    await client.query('delete from carrier_shipments where id = $1', [shipmentId]).catch(() => undefined)
  }).catch(() => undefined)
}

test.describe('TC-SHIP-13897: carrier webhook rate-limit isolation at trustProxyDepth=0', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_ship_13897_d0_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '0',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        MOCK_CARRIER_WEBHOOK_SECRET,
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('accepts a valid carrier webhook after 60+ unsigned requests at trustProxyDepth=0 and isolates other carriers', async ({
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    let shipmentId: string | null = null
    const anonRequest = await playwrightRequest.newContext()

    try {
      const token = await getAuthToken(request)
      const shipment = await createShipmentOnInstance(request, app.baseUrl, token)
      shipmentId = shipment.shipmentId

      const webhookUrl = `${app.baseUrl}/api/shipping-carriers/webhook/mock_carrier`
      const payload = {
        shipmentId: shipment.carrierShipmentId,
        eventType: 'shipment.in_transit',
        data: {
          trackingNumber: shipment.trackingNumber,
          status: 'in_transit',
        },
      }
      const rawBody = JSON.stringify(payload)

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await anonRequest.post(webhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `198.51.100.${(attempt % 200) + 1}`,
          },
          data: rawBody,
        })
        expect(res.status(), `unsigned attempt ${attempt + 1} should return 401`).toBe(401)
      }

      const throttledUnsigned = await anonRequest.post(webhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.250',
        },
        data: rawBody,
      })
      expect(throttledUnsigned.status(), '61st unsigned request should hit unverified bucket 429').toBe(429)
      expect(throttledUnsigned.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
      expect(throttledUnsigned.headers()['x-ratelimit-limit']).toBe('60')
      expect(throttledUnsigned.headers()['x-ratelimit-remaining']).toBe('0')

      // Control: another registered carrier stays isolated from mock_carrier's unverified bucket.
      const providersRes = await request.get(`${app.baseUrl}/api/shipping-carriers/providers`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(providersRes.ok(), `GET /api/shipping-carriers/providers failed: ${providersRes.status()}`).toBeTruthy()
      const providersBody = await readJsonSafe<{ providers?: Array<{ providerKey?: string }> }>(providersRes)
      const otherCarrier = providersBody?.providers?.find(
        (entry) => typeof entry.providerKey === 'string' && entry.providerKey !== 'mock_carrier',
      )?.providerKey
      if (otherCarrier) {
        const otherRes = await anonRequest.post(`${app.baseUrl}/api/shipping-carriers/webhook/${otherCarrier}`, {
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ shipmentId: 'unsigned-isolation-probe' }),
        })
        expect(
          otherRes.status(),
          `carrier ${otherCarrier} must not be rate limited by mock_carrier's unsigned flood`,
        ).not.toBe(429)
        expect(otherRes.status()).not.toBe(404)
      }

      // Valid signed webhook MUST still be accepted after the unsigned flood.
      const validRes = await anonRequest.post(webhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          [MOCK_CARRIER_SIGNATURE_HEADER]: signCarrierWebhook(rawBody),
        },
        data: rawBody,
      })
      expect(validRes.status(), await validRes.text()).toBe(202)
      expect(await readJsonSafe(validRes)).toEqual({ received: true, queued: true })
    } finally {
      await anonRequest.dispose()
      await cleanupShipment(shipmentId)
    }
  })
})

test.describe('TC-SHIP-14974: carrier webhook isolation under steady novel invalid flood at trustProxyDepth=0', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_ship_14974_d0_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '0',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        MOCK_CARRIER_WEBHOOK_SECRET,
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('keeps genuine carrier callbacks accepted during a steady flow of novel invalid callbacks at trustProxyDepth=0 (#14974)', async ({
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    const createdShipmentIds: string[] = []
    const anonRequest = await playwrightRequest.newContext()

    try {
      const token = await getAuthToken(request)
      const floodedShipment = await createShipmentOnInstance(request, app.baseUrl, token)
      createdShipmentIds.push(floodedShipment.shipmentId)

      const genuineShipments: Array<{ shipmentId: string; carrierShipmentId: string; trackingNumber: string }> = []
      for (let i = 0; i < 4; i += 1) {
        const shipment = await createShipmentOnInstance(request, app.baseUrl, token)
        createdShipmentIds.push(shipment.shipmentId)
        genuineShipments.push(shipment)
      }

      const webhookUrl = `${app.baseUrl}/api/shipping-carriers/webhook/mock_carrier`

      // 1. Fully exhaust floodedShipment's per-reference bucket (60) + provider unverified bucket (60)
      //    and drain floodedShipment's 10-per-10s admission bucket with 72 novel invalid callbacks.
      for (let i = 0; i < 60; i += 1) {
        const invalidBody = JSON.stringify({
          shipmentId: floodedShipment.carrierShipmentId,
          eventType: 'shipment.in_transit',
          data: { status: 'in_transit', nonce: i },
        })
        const res = await anonRequest.post(webhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_CARRIER_SIGNATURE_HEADER]: `invalid-sig-${i}`,
          },
          data: invalidBody,
        })
        expect(res.status(), `floodedShipment attempt ${i + 1} should return 401`).toBe(401)
      }
      for (let i = 0; i < 12; i += 1) {
        const invalidBody = JSON.stringify({
          shipmentId: floodedShipment.carrierShipmentId,
          eventType: 'shipment.in_transit',
          data: { status: 'in_transit', drain: i },
        })
        const res = await anonRequest.post(webhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_CARRIER_SIGNATURE_HEADER]: `drain-sig-${i}`,
          },
          data: invalidBody,
        })
        expect(res.status(), `floodedShipment drain attempt ${i + 1} should return 429`).toBe(429)
      }

      // 2. Interleave a steady flow of novel invalid callbacks (invented references + floodedShipment probes)
      //    with genuine signed callbacks for stored shipments — every genuine callback MUST return 202.
      for (let idx = 0; idx < genuineShipments.length; idx += 1) {
        for (let burst = 0; burst < 6; burst += 1) {
          const invalidRef = burst % 2 === 0
            ? `steady-flood-${idx}-${burst}-${randomUUID().slice(0, 8)}`
            : floodedShipment.carrierShipmentId
          const invalidBody = JSON.stringify({
            shipmentId: invalidRef,
            eventType: 'shipment.in_transit',
            data: { status: 'in_transit', idx, burst },
          })
          const noiseRes = await anonRequest.post(webhookUrl, {
            headers: {
              'Content-Type': 'application/json',
              [MOCK_CARRIER_SIGNATURE_HEADER]: `steady-bad-sig-${idx}-${burst}`,
            },
            data: invalidBody,
          })
          expect(noiseRes.status(), 'steady novel invalid carrier callback should be rate limited (429)').toBe(429)
        }

        const target = genuineShipments[idx]
        const validBody = JSON.stringify({
          shipmentId: target.carrierShipmentId,
          eventType: 'shipment.in_transit',
          data: {
            trackingNumber: target.trackingNumber,
            status: 'in_transit',
          },
        })
        const validRes = await anonRequest.post(webhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_CARRIER_SIGNATURE_HEADER]: signCarrierWebhook(validBody),
          },
          data: validBody,
        })
        expect(validRes.status(), `genuine carrier callback ${idx + 1} was starved: ${await validRes.text()}`).toBe(202)
        expect(await readJsonSafe(validRes)).toEqual({ received: true, queued: true })
      }

      // 3. Fire a concurrent burst of rotating fresh unrecognized references alongside a genuine
      //    signed callback for a newly created shipment — rotating fresh probes are throttled
      //    pre-DB (429) while the established shipment callback still succeeds (202).
      const concurrentShipment = await createShipmentOnInstance(request, app.baseUrl, token)
      createdShipmentIds.push(concurrentShipment.shipmentId)
      const concurrentValidBody = JSON.stringify({
        shipmentId: concurrentShipment.carrierShipmentId,
        eventType: 'shipment.in_transit',
        data: {
          trackingNumber: concurrentShipment.trackingNumber,
          status: 'in_transit',
        },
      })
      const rotatingPromises = Array.from({ length: 16 }, (_, idx) => {
        const ref = `concurrent-rotating-ship-${idx}-${randomUUID().slice(0, 8)}`
        return anonRequest.post(webhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_CARRIER_SIGNATURE_HEADER]: `rotating-sig-${idx}`,
          },
          data: JSON.stringify({
            shipmentId: ref,
            eventType: 'shipment.in_transit',
            data: { status: 'in_transit', idx },
          }),
        })
      })
      const [concurrentValidRes, ...rotatingResults] = await Promise.all([
        anonRequest.post(webhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            [MOCK_CARRIER_SIGNATURE_HEADER]: signCarrierWebhook(concurrentValidBody),
          },
          data: concurrentValidBody,
        }),
        ...rotatingPromises,
      ])
      expect(concurrentValidRes.status(), `concurrent genuine carrier callback was starved: ${await concurrentValidRes.text()}`).toBe(202)
      expect(await readJsonSafe(concurrentValidRes)).toEqual({ received: true, queued: true })
      for (const res of rotatingResults) {
        expect(res.status(), 'rotating unrecognized carrier callback under exhaustion should be rate limited (429)').toBe(429)
      }
    } finally {
      await anonRequest.dispose()
      for (const id of createdShipmentIds) {
        await cleanupShipment(id)
      }
    }
  })
})

test.describe('TC-SHIP-13897: carrier webhook IP rate limiting at trustProxyDepth=1', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_ship_13897_d1_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '1',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        MOCK_CARRIER_WEBHOOK_SECRET,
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

    let shipmentId: string | null = null
    const anonRequest = await playwrightRequest.newContext()

    try {
      const token = await getAuthToken(request)
      const shipment = await createShipmentOnInstance(request, app.baseUrl, token)
      shipmentId = shipment.shipmentId

      const webhookUrl = `${app.baseUrl}/api/shipping-carriers/webhook/mock_carrier`
      const ipA = '203.0.113.51'
      const ipB = '203.0.113.52'
      const rawBody = JSON.stringify({
        shipmentId: shipment.carrierShipmentId,
        eventType: 'shipment.in_transit',
        data: {
          trackingNumber: shipment.trackingNumber,
          status: 'in_transit',
        },
      })
      const validSignature = signCarrierWebhook(rawBody)

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await anonRequest.post(webhookUrl, {
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': ipA,
          },
          data: rawBody,
        })
        expect(res.status(), `IP A attempt ${attempt + 1} should return 401`).toBe(401)
      }

      const limitedSameIp = await anonRequest.post(webhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': ipA,
          [MOCK_CARRIER_SIGNATURE_HEADER]: validSignature,
        },
        data: rawBody,
      })
      expect(limitedSameIp.status(), 'exhausted trusted IP must be rate limited before verification').toBe(429)

      const allowedOtherIp = await anonRequest.post(webhookUrl, {
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': ipB,
          [MOCK_CARRIER_SIGNATURE_HEADER]: validSignature,
        },
        data: rawBody,
      })
      expect(allowedOtherIp.status(), 'a different trusted IP must remain allowed').toBe(202)
    } finally {
      await anonRequest.dispose()
      await cleanupShipment(shipmentId)
    }
  })
})
