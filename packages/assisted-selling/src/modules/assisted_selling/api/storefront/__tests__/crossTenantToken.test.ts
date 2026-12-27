/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => jest.requireActual('./harness').encryptionFindModule)
jest.mock('@open-mercato/shared/lib/di/container', () => jest.requireActual('./harness').containerModule)
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => jest.requireActual('./harness').customerAuthModule)
jest.mock('@open-mercato/shared/lib/i18n/server', () => jest.requireActual('./harness').translationsModule)
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => jest.requireActual('./harness').guardStoreModule)

import { GET as getThread, POST as openThread } from '../thread/route'
import { POST as postMessage } from '../thread/messages/route'
import { GET as getEvents } from '../thread/events/route'
import {
  CUSTOMER_USER_ID,
  HOST_A2,
  HOST_B,
  IDENTIFIED_CART_ID,
  IDENTIFIED_TOKEN,
  OTHER_CUSTOMER_USER_ID,
  PROPOSAL_TOKEN,
  TENANT_B_TOKEN,
  buyerRequest,
  mockCommandExecute,
  mockConsume,
  resetHarness,
  seedThread,
  state,
} from './harness'

type Route = { name: string; method: string; path: string; body?: unknown; handler: (request: Request) => Promise<Response> }

const ROUTES: Route[] = [
  { name: 'GET /thread', method: 'GET', path: '/thread', handler: getThread },
  { name: 'POST /thread', method: 'POST', path: '/thread', body: {}, handler: openThread },
  { name: 'POST /thread/messages', method: 'POST', path: '/thread/messages', body: { body: 'Hi' }, handler: postMessage },
  { name: 'GET /thread/events', method: 'GET', path: '/thread/events', handler: getEvents },
]

type Credential = { name: string; options: Parameters<typeof buyerRequest>[1] }

const FAILURES: Credential[] = [
  { name: 'no X-Cart-Token header', options: { token: null } },
  { name: 'an unknown token', options: { token: 'unknown-token' } },
  { name: "a proposal cart's token", options: { token: PROPOSAL_TOKEN } },
  { name: "another tenant's token on this host", options: { token: TENANT_B_TOKEN } },
  { name: "this tenant's token on another tenant's host", options: { host: HOST_B } },
  { name: "this tenant's token on another store's host", options: { host: HOST_A2 } },
  { name: 'an unknown host', options: { host: 'unknown.example' } },
  { name: 'a cookie named X-Cart-Token without the header', options: { token: null, headers: { cookie: 'X-Cart-Token=guest-token-a' } } },
  { name: 'an identified basket with the token only', options: { token: IDENTIFIED_TOKEN } },
  { name: "an identified basket with another customer's session", options: { token: IDENTIFIED_TOKEN, headers: { authorization: `Bearer ${OTHER_CUSTOMER_USER_ID}` } } },
]

function call(route: Route, options: Parameters<typeof buyerRequest>[1]) {
  return route.handler(buyerRequest(route.path, { method: route.method, body: route.body, ...options }))
}

beforeEach(() => {
  resetHarness()
  seedThread()
  seedThread({ id: 'f0000000-0000-4000-8000-000000000002', buyerCartId: IDENTIFIED_CART_ID, customerUserId: CUSTOMER_USER_ID })
})

describe('buyer routes answer one unknown-cart body for every unusable credential (§6.2, S8)', () => {
  it('is byte-equal across all four routes and every failure, and runs no command', async () => {
    const bodies = new Set<string>()
    for (const route of ROUTES) {
      for (const failure of FAILURES) {
        const response = await call(route, failure.options)
        expect({ route: route.name, failure: failure.name, status: response.status }).toEqual({ route: route.name, failure: failure.name, status: 404 })
        expect(response.headers.get('Cache-Control')).toBe('no-store')
        bodies.add(await response.text())
      }
    }
    expect([...bodies]).toEqual([JSON.stringify({ error: 'Basket not found.', code: 'cart_not_found' })])
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it.each(ROUTES.map((route) => [route.name, route] as const))('%s reads no conversation row for an unusable credential', async (_name, route) => {
    for (const failure of FAILURES) {
      state.findCalls = []
      await call(route, failure.options)
      expect(state.findCalls).toEqual([])
    }
  })

  it.each(ROUTES.map((route) => [route.name, route] as const))('%s accepts the own session as cookie and as Bearer', async (_name, route) => {
    mockCommandExecute.mockResolvedValue({ result: { threadId: 'f0000000-0000-4000-8000-000000000002', status: 'open', alreadyOpen: true, messageId: 'm', participantId: 'p' } })
    for (const headers of [{ cookie: `customer_auth_token=${CUSTOMER_USER_ID}` }, { authorization: `Bearer ${CUSTOMER_USER_ID}` }]) {
      const response = await call(route, { token: IDENTIFIED_TOKEN, headers })
      expect(response.status).toBeLessThan(300)
    }
  })
})

describe('buyer routes fail closed on the rate limiter', () => {
  it.each(ROUTES.map((route) => [route.name, route] as const))('%s answers 503 rate_limiter_unavailable without a limiter', async (_name, route) => {
    delete state.services.rateLimiterService
    const response = await call(route, {})
    expect(response.status).toBe(503)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toMatchObject({ code: 'rate_limiter_unavailable' })
    expect(state.findCalls).toEqual([])
  })

  it.each(ROUTES.map((route) => [route.name, route] as const))('%s answers 503 for a degraded limiter', async (_name, route) => {
    mockConsume.mockResolvedValue({ allowed: true, degraded: true, remainingPoints: 0, msBeforeNext: 0 })
    const response = await call(route, {})
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'rate_limiter_unavailable' })
  })

  it.each(ROUTES.map((route) => [route.name, route] as const))('%s answers 503 for a throwing limiter', async (_name, route) => {
    mockConsume.mockRejectedValue(new Error('[internal] redis down'))
    const response = await call(route, {})
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'rate_limiter_unavailable' })
  })

  it.each(ROUTES.map((route) => [route.name, route] as const))('%s answers 429 from the token bucket alone', async (_name, route) => {
    mockConsume.mockImplementation(async (key: string) =>
      key.startsWith('token:') ? { allowed: false, remainingPoints: 0, msBeforeNext: 2000 } : { allowed: true, remainingPoints: 1, msBeforeNext: 0 },
    )
    const response = await call(route, {})
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('2')
    expect(mockConsume.mock.calls.map((consumeCall) => consumeCall[0]).join(' ')).not.toContain('guest-token-a')
  })
})
