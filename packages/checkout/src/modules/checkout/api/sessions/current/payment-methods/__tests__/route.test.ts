/** @jest-environment node */
const mockCreateRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string) => `t(${key})`,
    t: (key: string) => `t(${key})`,
  })),
}))

const mockResolveCurrentSession = jest.fn()
jest.mock('../../../../../lib/currentSessionRoute', () => ({
  ...jest.requireActual('../../../../../lib/currentSessionRoute'),
  resolveCurrentSession: (...args: unknown[]) => mockResolveCurrentSession(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { hashCheckoutSessionToken } from '../../../../../lib/sessionToken'
import { checkoutPaymentMethodsResponseDocSchema } from '../../../openapi'
import { GET, metadata } from '../route'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TOKEN = 'session-token-1'
const NOT_FOUND = { error: 'not_found', message: 't(checkout.sessions.errors.not_found)' }

const allowed = { allowed: true, remainingPoints: 10, msBeforeNext: 0, consumedPoints: 1 }
const rejected = { allowed: false, remainingPoints: 0, msBeforeNext: 5_000, consumedPoints: 99 }

let consume: jest.Mock
let limiterRegistered: boolean
let listResolved: jest.Mock

function makeContainer() {
  return {
    hasRegistration: (name: string) => name !== 'rateLimiterService' || limiterRegistered,
    resolve: (name: string) => {
      if (name === 'rateLimiterService') {
        if (!limiterRegistered) throw new Error('not registered')
        return { trustProxyDepth: 0, consume }
      }
      if (name === 'paymentGatewayDescriptorService') return { listResolved }
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  }
}

function request(headers: Record<string, string> = { 'X-Checkout-Session-Token': TOKEN }) {
  return new Request('https://shop.example.com/api/checkout/sessions/current/payment-methods', { method: 'GET', headers })
}

beforeEach(() => {
  jest.clearAllMocks()
  consume = jest.fn(async () => allowed)
  limiterRegistered = true
  listResolved = jest.fn(async () => [
    { providerKey: 'stripe', label: 'Stripe', isConfigured: true, sessionConfig: { supportedCurrencies: '*' } },
    { providerKey: 'tpay', label: 'Tpay', isConfigured: true, sessionConfig: { supportedCurrencies: ['PLN'] } },
  ])
  mockCreateRequestContainer.mockImplementation(async () => makeContainer())
  mockResolveCurrentSession.mockResolvedValue({
    session: { id: SESSION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, linkId: null, currencyCode: 'EUR' },
    scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    view: { updatedAt: '2026-12-22T09:00:00.000Z' },
    storeContext: null,
  })
})

describe('GET /api/checkout/sessions/current/payment-methods', () => {
  it('is an anonymous route', () => {
    expect(metadata).toEqual({ path: '/checkout/sessions/current/payment-methods', GET: { requireAuth: false } })
  })

  it('lists the gateways of the session currency in the session scope as { methods }', async () => {
    const response = await GET(request())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ methods: [{ providerKey: 'stripe', label: 'Stripe', kind: 'gateway' }] })
    expect(listResolved).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(checkoutPaymentMethodsResponseDocSchema.strict().safeParse(body).success).toBe(true)
  })

  it('answers the uniform 404 without a token and on a binding mismatch', async () => {
    const noToken = await GET(request({}))
    expect(noToken.status).toBe(404)
    expect(await noToken.json()).toEqual(NOT_FOUND)

    mockResolveCurrentSession.mockRejectedValueOnce(new CrudHttpError(404, { error: '[internal] not found', code: 'not_found' }))
    const mismatch = await GET(request())
    expect(await mismatch.json()).toEqual(NOT_FOUND)
    expect(listResolved).not.toHaveBeenCalled()
  })

  it('is limited at 120/min per session by the token hash, and fails open without a limiter', async () => {
    await GET(request())
    expect(consume.mock.calls[0][0]).toBe(`checkout-session-other-get:session:${hashCheckoutSessionToken(TOKEN)}`)
    consume.mockResolvedValueOnce(rejected)
    expect((await GET(request())).status).toBe(429)
    limiterRegistered = false
    expect((await GET(request())).status).toBe(200)
  })
})
