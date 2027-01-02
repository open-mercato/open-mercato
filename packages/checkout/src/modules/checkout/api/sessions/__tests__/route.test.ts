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

const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => false,
  isModuleEnabled: () => true,
}))

const mockRunRouteMutationGuards = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

const mockResolveSessionDeliveryOptions = jest.fn()
jest.mock('../../../lib/sessionDeliveryOptions', () => ({
  resolveSessionDeliveryOptions: (...args: unknown[]) => mockResolveSessionDeliveryOptions(...args),
}))

type Row = Record<string, unknown>
let sessions: Row[] = []
let links: Row[] = []

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, _entity: unknown, where: Row) =>
    ('slug' in where ? links : sessions).find((row) => Object.entries(where).every(([key, value]) => (key === 'deletedAt' ? row.deletedAt == null : row[key] === value))) ?? null,
}))

import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { hashCheckoutSessionToken } from '../../../lib/sessionToken'
import { POST as createSession } from '../route'
import { GET as getCurrent, PATCH as patchCurrent } from '../current/route'
import { POST as stepCurrent } from '../current/step/route'
import { POST as cancelCurrent } from '../current/cancel/route'
import { POST as deliveryCurrent } from '../current/delivery/route'
import { POST as paymentCurrent } from '../current/payment/route'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const CART_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TOKEN = 'session-token-1'
const BUYER = '55555555-5555-4555-8555-555555555555'

const allowed = { allowed: true, remainingPoints: 10, msBeforeNext: 0, consumedPoints: 1 }
const rejected = { allowed: false, remainingPoints: 0, msBeforeNext: 5_000, consumedPoints: 99 }

let consume: jest.Mock
let limiterRegistered: boolean
let execute: jest.Mock
let cartService: Record<string, unknown> | undefined
let cartView: Row | null
let runAfterSuccess: jest.Mock
let trustProxyDepth: number
let storeContextService: Record<string, unknown> | undefined
let sqlExecute: jest.Mock
const mockGetCurrency = jest.fn()

function sessionRow(overrides: Row = {}): Row {
  return {
    id: SESSION_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: hashCheckoutSessionToken(TOKEN),
    cartId: CART_ID,
    storeId: null,
    linkId: null,
    channel: 'storefront',
    status: 'open',
    step: 'contact',
    currencyCode: 'EUR',
    locale: 'en',
    email: 'buyer@example.com',
    phone: null,
    billingSameAsShipping: false,
    submitAttempt: 0,
    creditReservationKey: 'credit-secret',
    paymentIntentRef: 'pi_secret',
    failureDetail: 'detail-secret',
    expiresAt: new Date('2026-12-18T11:00:00.000Z'),
    createdAt: new Date('2026-12-18T09:00:00.000Z'),
    updatedAt: new Date('2026-12-18T09:30:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

function makeContainer() {
  const em = {
    fork: (): unknown => em,
    execute: sqlExecute,
    findOne: jest.fn(async (_entity: unknown, where: Row) => {
      const row = sessions.find((entry) => entry.tokenHash === where.tokenHash && entry.deletedAt == null)
      return row ? { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId, cartId: row.cartId } : null
    }),
  }
  const registrations = (): Record<string, unknown> => ({
    em,
    cartService,
    salesDocumentLookupService: { findDocumentByCreationKey: jest.fn(async () => null) },
    commandBus: { execute },
    salesCalculationService: new DefaultSalesCalculationService(),
    paymentGatewayDescriptorService: {
      listResolved: jest.fn(async () => [{ providerKey: 'stripe', label: 'Stripe', isConfigured: true, sessionConfig: { supportedCurrencies: '*' } }]),
    },
    rateLimiterService: { trustProxyDepth, consume },
    currencyPrecisionService: { getCurrency: mockGetCurrency },
    ...(storeContextService ? { storeContextService } : {}),
  })
  return {
    hasRegistration: (name: string) => name !== 'rateLimiterService' || limiterRegistered,
    resolve: (name: string) => {
      if (name === 'rateLimiterService' && !limiterRegistered) throw new Error('not registered')
      return registrations()[name]
    },
  }
}

function request(path: string, init: { method: string; body?: unknown; headers?: Record<string, string> }) {
  return new Request(`https://shop.example.com/api/checkout/sessions${path}`, {
    method: init.method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10', ...(init.headers ?? {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
}

const withToken = (headers: Record<string, string> = {}) => ({ 'X-Checkout-Session-Token': TOKEN, ...headers })

const NOT_FOUND = { error: 'not_found', message: 't(checkout.sessions.errors.not_found)' }

type WriteRoute = { name: string; call: (headers?: Record<string, string>, body?: unknown) => Promise<Response>; body: unknown }

const writeRoutes: WriteRoute[] = [
  { name: 'PATCH /current', body: { email: 'new@example.com' }, call: (headers = withToken(), body = { email: 'new@example.com' }) => patchCurrent(request('/current', { method: 'PATCH', headers, body })) },
  { name: 'POST /current/step', body: { to: 'contact' }, call: (headers = withToken(), body = { to: 'contact' }) => stepCurrent(request('/current/step', { method: 'POST', headers, body })) },
  { name: 'POST /current/cancel', body: {}, call: (headers = withToken(), body = {}) => cancelCurrent(request('/current/cancel', { method: 'POST', headers, body })) },
  { name: 'POST /current/payment', body: { paymentMethodCode: 'stripe' }, call: (headers = withToken(), body = { paymentMethodCode: 'stripe' }) => paymentCurrent(request('/current/payment', { method: 'POST', headers, body })) },
  { name: 'POST /current/delivery', body: { deliveryMethodCode: 'flat_rate' }, call: (headers = withToken(), body = { deliveryMethodCode: 'flat_rate' }) => deliveryCurrent(request('/current/delivery', { method: 'POST', headers, body })) },
]

beforeEach(() => {
  jest.clearAllMocks()
  mockGetCurrency.mockResolvedValue({ code: 'EUR', decimalPlaces: 2, symbol: null })
  sessions = [sessionRow()]
  links = []
  consume = jest.fn(async () => allowed)
  limiterRegistered = true
  trustProxyDepth = 1
  storeContextService = undefined
  sqlExecute = jest.fn(async () => ({ affectedRows: 1 }))
  cartView = { customerUserId: null, status: 'active', updatedAt: '2026-12-18T09:00:00.000Z' }
  cartService = {
    getCheckoutView: jest.fn(async () => cartView),
    resolveCheckoutCartByToken: jest.fn(async ({ token }: { token: string }) =>
      token === 'cart-token' ? { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID } : null),
  }
  execute = jest.fn(async (commandId: string) => {
    if (commandId === 'checkout.session.create') return { result: { token: 'plaintext-token', session: sessionRow() } }
    if (commandId === 'checkout.session.cancel') return { result: { session: sessionRow({ status: 'canceled' }) } }
    return { result: { session: sessionRow({ email: 'new@example.com' }) } }
  })
  runAfterSuccess = jest.fn(async () => undefined)
  mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })
  mockGetCustomerAuthFromRequest.mockResolvedValue(null)
  mockCreateRequestContainer.mockImplementation(async () => makeContainer())
  mockResolveSessionDeliveryOptions.mockResolvedValue([{
    deliveryMethodCode: 'flat_rate',
    providerKey: null,
    serviceCode: null,
    label: 'checkout.delivery.flatRateLabel',
    labelKey: 'checkout.delivery.flatRateLabel',
    cost: restoreMoney({ amount: '9.90', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
    estimatedDays: null,
    source: 'flat_rate',
    taxRate: null,
  }])
})

describe('POST /api/checkout/sessions', () => {
  const create = (headers: Record<string, string> = { 'X-Cart-Token': 'cart-token' }, body: unknown = { source: 'cart' }) =>
    createSession(request('', { method: 'POST', headers, body }))

  it('creates a session from the cart token, returns the token once and runs the guards before the command', async () => {
    const response = await create()
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.token).toBe('plaintext-token')
    expect(body.session.id).toBe(SESSION_ID)
    expect(JSON.stringify(body)).not.toMatch(/tokenHash|credit-secret|pi_secret|detail-secret/)
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: { userId: 'anonymous', tenantId: TENANT_ID, organizationId: ORG_ID, userFeatures: [] },
      input: expect.objectContaining({ resourceKind: 'checkout.session', operation: 'create' }),
    }))
    expect(execute).toHaveBeenCalledWith('checkout.session.create', expect.objectContaining({
      input: expect.objectContaining({ source: 'cart', cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }),
      ctx: expect.objectContaining({ selectedOrganizationId: ORG_ID, tenantId: TENANT_ID, auth: null }),
    }))
    expect(runAfterSuccess).toHaveBeenCalledWith(SESSION_ID)
  })

  it.each([
    ['without X-Cart-Token', {}],
    ['with an unknown cart token', { 'X-Cart-Token': 'unknown' }],
  ])('answers the uniform 404 %s', async (_label, headers) => {
    const response = await create(headers)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(NOT_FOUND)
    expect(execute).not.toHaveBeenCalled()
  })

  it('maps the command 404 (binding mismatch) to the same body', async () => {
    execute.mockRejectedValueOnce(new CrudHttpError(404, { error: '[internal] cart not found' }))
    const response = await create()
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(NOT_FOUND)
  })

  it('answers 503 checkout_sessions_unavailable without resolveCheckoutCartByToken', async () => {
    cartService = { getCheckoutView: jest.fn() }
    const response = await create()
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'checkout_sessions_unavailable',
      message: 't(checkout.sessions.errors.checkout_sessions_unavailable)',
    })
  })

  it('answers 400 invalid_request for an unknown key on either body', async () => {
    for (const body of [{ source: 'link', slug: 'promo', cartId: CART_ID }, { source: 'cart', cartId: CART_ID }]) {
      const response = await create({ 'X-Cart-Token': 'cart-token' }, body)
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe('invalid_request')
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not open a cart session for a link body', async () => {
    const response = await create({ 'X-Cart-Token': 'cart-token' }, { source: 'link', slug: 'promo' })
    expect(response.status).toBe(404)
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns a guard refusal unchanged', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: false,
      response: Response.json({ error: 'Blocked', code: 'guard_blocked' }, { status: 423 }),
    })
    const response = await create()
    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'Blocked', code: 'guard_blocked' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('maps §9.2 codes from the command, e.g. 409 submit_in_progress', async () => {
    execute.mockRejectedValueOnce(new CrudHttpError(409, { error: '[internal] x', code: 'submit_in_progress' }))
    const response = await create()
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'submit_in_progress', message: 't(checkout.sessions.errors.submit_in_progress)' })
  })

  it('is limited at 20/min per IP, fail-closed', async () => {
    consume.mockResolvedValueOnce(rejected)
    expect((await create()).status).toBe(429)
    expect(consume.mock.calls[0][0]).toBe('checkout-session-create:203.0.113.10')
    limiterRegistered = false
    expect((await create()).status).toBe(503)
    expect(execute).not.toHaveBeenCalled()
  })

  it('keys the create limit by the cart token hash, never one shared bucket, when no client IP is known', async () => {
    trustProxyDepth = 0
    await create()
    await create({ 'X-Cart-Token': 'other-cart-token' })
    const keys = consume.mock.calls.map(([key]) => key as string)
    expect(keys[0]).toMatch(/^checkout-session-create:cart:[0-9a-f]{64}$/)
    expect(keys[1]).toMatch(/^checkout-session-create:cart:[0-9a-f]{64}$/)
    expect(keys[0]).not.toBe(keys[1])
    expect(keys.join(' ')).not.toContain('cart-token')
  })

  it('answers the uniform 404 for a cart of another tenant or organization on this storefront host, before the command', async () => {
    storeContextService = { resolve: jest.fn(async () => ({ tenantId: 'other-tenant', organizationId: ORG_ID })) }
    const foreign = await create()
    expect(foreign.status).toBe(404)
    expect(await foreign.json()).toEqual(NOT_FOUND)
    expect(execute).not.toHaveBeenCalled()

    storeContextService = { resolve: jest.fn(async () => ({ tenantId: TENANT_ID, organizationId: ORG_ID })) }
    expect((await create()).status).toBe(201)
  })
})

describe('POST /api/checkout/sessions with a link', () => {
  const LINK_ID = '66666666-6666-4666-8666-666666666666'
  const createFromLink = (body: unknown = { source: 'link', slug: 'spring-bundle' }, headers: Record<string, string> = {}) =>
    createSession(request('', { method: 'POST', headers, body }))

  beforeEach(() => {
    links = [{ id: LINK_ID, slug: 'spring-bundle', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }]
  })

  it('opens the link in its own scope, runs the guards with it and ignores X-Cart-Token', async () => {
    const response = await createFromLink(undefined, { 'X-Cart-Token': 'cart-token' })

    expect(response.status).toBe(201)
    expect((await response.json()).token).toBe('plaintext-token')
    expect(cartService?.resolveCheckoutCartByToken).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: { userId: 'anonymous', tenantId: TENANT_ID, organizationId: ORG_ID, userFeatures: [] },
      input: expect.objectContaining({ resourceKind: 'checkout.session', resourceId: null, operation: 'create' }),
    }))
    expect(execute).toHaveBeenCalledWith('checkout.session.create', expect.objectContaining({
      input: { source: 'link', linkId: LINK_ID, tenantId: TENANT_ID, organizationId: ORG_ID, request: expect.any(Request) },
      ctx: expect.objectContaining({ selectedOrganizationId: ORG_ID, tenantId: TENANT_ID, auth: null }),
    }))
    expect(runAfterSuccess).toHaveBeenCalledWith(SESSION_ID)
  })

  it('answers the uniform 404 for an unknown slug', async () => {
    const response = await createFromLink({ source: 'link', slug: 'unknown' })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(NOT_FOUND)
    expect(execute).not.toHaveBeenCalled()
  })

  it('answers 400 invalid_request for a link body outside the strict union', async () => {
    for (const body of [{ source: 'link' }, { source: 'link', slug: 'x'.repeat(201) }, { source: 'link', slug: 'spring-bundle', lines: [] }]) {
      const response = await createFromLink(body)
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe('invalid_request')
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it('answers the uniform 404 for a link of another tenant behind this storefront host, before the guards', async () => {
    storeContextService = { resolve: jest.fn(async () => ({ tenantId: 'other-tenant', organizationId: ORG_ID })) }
    const response = await createFromLink()
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(NOT_FOUND)
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['link_password_required', 403],
    ['link_unavailable', 422],
    ['link_usage_limit_reached', 409],
    ['sales_channel_unresolved', 422],
  ])('maps the command refusal %s to its §9.2 body', async (code, status) => {
    execute.mockRejectedValueOnce(new CrudHttpError(status, { error: '[internal] x', code }))
    const response = await createFromLink()
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: code, message: `t(checkout.sessions.errors.${code})` })
  })

  it('keys the create limit per IP when one is known, and by the slug hash when none is', async () => {
    await createFromLink()
    expect(consume.mock.calls[0][0]).toBe('checkout-session-create:203.0.113.10')

    trustProxyDepth = 0
    links.push({ id: 'link-2', slug: 'autumn-bundle', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null })
    await createFromLink()
    await createFromLink({ source: 'link', slug: 'autumn-bundle' })
    const keys = consume.mock.calls.slice(1).map(([key]) => key as string)
    expect(keys[0]).toMatch(/^checkout-session-create:link:[0-9a-f]{64}$/)
    expect(keys[1]).toMatch(/^checkout-session-create:link:[0-9a-f]{64}$/)
    expect(keys[0]).not.toBe(keys[1])
    expect(keys.join(' ')).not.toContain('bundle')
  })
})

describe('GET /api/checkout/sessions/current', () => {
  const get = (headers: Record<string, string> = withToken(), path = '/current') => getCurrent(request(path, { method: 'GET', headers }))

  it('returns the session view to the token holder', async () => {
    const response = await get()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.session).toEqual(expect.objectContaining({ id: SESSION_ID, email: 'buyer@example.com', requiredSteps: expect.any(Array) }))
    expect(JSON.stringify(body)).not.toMatch(/tokenHash|credit-secret|pi_secret|detail-secret/)
  })

  it.each([
    ['no token', {}, '/current'],
    ['a token in the query only', {}, `/current?token=${TOKEN}`],
    ['an unknown token', { 'X-Checkout-Session-Token': 'unknown' }, '/current'],
  ])('answers the uniform 404 for %s', async (_label, headers, path) => {
    const response = await get(headers, path)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(NOT_FOUND)
  })

  it('answers the uniform 404 on a binding mismatch and when the cart is gone', async () => {
    cartView = { customerUserId: BUYER, status: 'active' }
    const mismatch = await get()
    expect(mismatch.status).toBe(404)
    expect(await mismatch.json()).toEqual(NOT_FOUND)

    cartView = null
    const gone = await get()
    expect(await gone.json()).toEqual(NOT_FOUND)
  })

  it('answers 503 without cartService.getCheckoutView', async () => {
    cartService = { resolveCheckoutCartByToken: jest.fn() }
    expect((await get()).status).toBe(503)
  })

  const eur = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })
  const storedTotals = (cartUpdatedAt: string) => ({
    goodsGross: eur('123'), deliveryCost: eur('10'), deliveryDiscount: eur('0'), payableGross: eur('133'),
    currencyCode: 'EUR', appliedPromotionIds: [], cartUpdatedAt, evaluatedAt: '2026-12-18T09:10:00.000Z',
  })

  it('clears totals priced against an older cart version in one conditional update and shows the cleared state', async () => {
    sessions = [sessionRow({ quotedTotals: storedTotals('2026-12-18T08:00:00.000Z') })]

    const body = await (await get()).json()

    expect(body.session.quotedTotals).toBeNull()
    expect(body.session.invalidation).toEqual({ reason: 'cart_changed' })
    expect(body.session.updatedAt).toBe('2026-12-18T09:30:00.000Z')
    expect(sqlExecute).toHaveBeenCalledTimes(1)
    const [sql, params, method] = sqlExecute.mock.calls[0] as [string, unknown[], string]
    expect(sql).toMatch(/set quoted_totals = null, invalidation_reason = 'cart_changed'/)
    expect(sql).toMatch(/quoted_totals->>'cartUpdatedAt' = \?/)
    expect(sql).not.toMatch(/updated_at/)
    expect(params).toEqual([SESSION_ID, TENANT_ID, ORG_ID, '2026-12-18T08:00:00.000Z'])
    expect(method).toBe('run')
  })

  it('leaves totals of the live cart version alone', async () => {
    sessions = [sessionRow({ quotedTotals: storedTotals('2026-12-18T09:00:00.000Z') })]

    const body = await (await get()).json()

    expect(body.session.quotedTotals).toEqual(expect.objectContaining({ payableGross: '133', payableGrossMoney: { amount: '133', currencyCode: 'EUR' } }))
    expect(body.session.invalidation).toBeNull()
    expect(sqlExecute).not.toHaveBeenCalled()
  })

  it('is limited at 120/min per session by the token hash, and fails open without a limiter', async () => {
    await get()
    expect(consume.mock.calls[0][0]).toBe(`checkout-session-other-get:session:${hashCheckoutSessionToken(TOKEN)}`)
    expect(consume.mock.calls[0][0]).not.toContain(TOKEN)
    consume.mockResolvedValueOnce(rejected)
    expect((await get()).status).toBe(429)
    limiterRegistered = false
    expect((await get()).status).toBe(200)
  })
})

describe.each(writeRoutes)('$name', ({ call, body }) => {
  it('runs the per-session then the per-IP limit, resolves, guards and executes with the request', async () => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(consume.mock.calls.map(([key]) => key)).toEqual([
      `checkout-session-mutate:session:${hashCheckoutSessionToken(TOKEN)}`,
      'checkout-session-mutate-ip:203.0.113.10',
    ])
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: { userId: 'anonymous', tenantId: TENANT_ID, organizationId: ORG_ID, userFeatures: [] },
      input: { resourceKind: 'checkout.session', resourceId: SESSION_ID, operation: 'update', mutationPayload: body },
    }))
    expect(execute).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      ctx: expect.objectContaining({ request: expect.any(Request), selectedOrganizationId: ORG_ID }),
    }))
    expect(runAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('passes the identified buyer to the guards', async () => {
    cartView = { customerUserId: BUYER, status: 'active' }
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: BUYER, tenantId: TENANT_ID, orgId: ORG_ID })
    expect((await call()).status).toBe(200)
    expect(mockRunRouteMutationGuards.mock.calls[0][0].auth.userId).toBe(BUYER)
  })

  it.each([
    ['no token', {}],
    ['an unknown token', { 'X-Checkout-Session-Token': 'unknown' }],
  ])('answers the uniform 404 for %s', async (_label, headers) => {
    const response = await call(headers)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(NOT_FOUND)
    expect(execute).not.toHaveBeenCalled()
  })

  it('answers the uniform 404 on a binding mismatch before the guards', async () => {
    cartView = { customerUserId: BUYER, status: 'active' }
    const response = await call()
    expect(await response.json()).toEqual(NOT_FOUND)
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
  })

  it('answers 503 without cartService.getCheckoutView', async () => {
    cartService = undefined
    expect((await call()).status).toBe(503)
    expect(execute).not.toHaveBeenCalled()
  })

  it('answers 429 from either limit and 503 fail-closed without a limiter', async () => {
    consume.mockResolvedValueOnce(rejected)
    expect((await call()).status).toBe(429)
    consume.mockResolvedValueOnce(allowed).mockResolvedValueOnce(rejected)
    expect((await call()).status).toBe(429)
    limiterRegistered = false
    expect((await call()).status).toBe(503)
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns a guard refusal unchanged', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: false,
      response: Response.json({ error: 'Blocked', code: 'guard_blocked' }, { status: 422 }),
    })
    const response = await call()
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'Blocked', code: 'guard_blocked' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('passes the stale-updatedAt 409 through unchanged and skips the after-success hooks', async () => {
    const conflict = { error: 'Record changed', code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-12-18T09:31:00.000Z' }
    execute.mockRejectedValueOnce(new CrudHttpError(409, conflict))
    const response = await call()
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual(conflict)
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('answers 409 session_not_open with the §9.2 body', async () => {
    execute.mockRejectedValueOnce(new CrudHttpError(409, { error: '[internal] not open', code: 'session_not_open' }))
    const response = await call()
    expect(await response.json()).toEqual({ error: 'session_not_open', message: 't(checkout.sessions.errors.session_not_open)' })
  })

  it('keys the per-IP layer by the session when no client IP is known', async () => {
    trustProxyDepth = 0
    expect((await call()).status).toBe(200)
    expect(consume.mock.calls.map(([key]) => key)).toEqual([
      `checkout-session-mutate:session:${hashCheckoutSessionToken(TOKEN)}`,
      `checkout-session-mutate-ip:session:${hashCheckoutSessionToken(TOKEN)}`,
    ])
  })

  it('rejects an unknown body key with 400 invalid_request', async () => {
    const response = await call(withToken(), { unexpected: true })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('invalid_request')
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/checkout/sessions/current consent flags', () => {
  it('caps consent flags at 50 keys of at most 64 characters', async () => {
    const tooMany = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`flag_${index}`, true]))
    const longKey = { ['k'.repeat(65)]: true }
    for (const consentFlags of [tooMany, longKey]) {
      const response = await patchCurrent(request('/current', { method: 'PATCH', headers: withToken(), body: { consentFlags } }))
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe('invalid_request')
    }
    expect(execute).not.toHaveBeenCalled()
    const allowedFlags = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`flag_${index}`, true]))
    expect((await patchCurrent(request('/current', { method: 'PATCH', headers: withToken(), body: { consentFlags: allowedFlags } }))).status).toBe(200)
  })
})

describe('POST /api/checkout/sessions/current/step', () => {
  it('sends the target as the internal step input with an empty patch', async () => {
    await stepCurrent(request('/current/step', { method: 'POST', headers: withToken(), body: { to: 'addresses' } }))
    expect(execute).toHaveBeenCalledWith('checkout.session.update', expect.objectContaining({
      input: { sessionId: SESSION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, patch: {}, step: 'addresses' },
    }))
  })

  it('answers 422 steps_incomplete with details.steps', async () => {
    execute.mockRejectedValueOnce(new CrudHttpError(422, {
      error: '[internal] incomplete',
      code: 'steps_incomplete',
      details: { steps: ['contact', 'addresses'] },
    }))
    const response = await stepCurrent(request('/current/step', { method: 'POST', headers: withToken(), body: { to: 'delivery' } }))
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: 'steps_incomplete',
      message: 't(checkout.sessions.errors.steps_incomplete)',
      details: { steps: ['contact', 'addresses'] },
    })
  })
})

describe('POST /api/checkout/sessions/current/step to review (§5.2 review entry)', () => {
  const address = { addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }
  const shippingMethod = {
    deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
    cost: { amount: '10', currencyCode: 'EUR', currencyDecimalPlaces: 2 }, estimatedDays: null,
    quotedAt: '2026-12-18T09:10:00.000Z', source: 'flat_rate', taxRate: null,
  }
  const pricingInput = {
    lines: [{ cartLineId: 'line-1', snapshot: { kind: 'product', productId: 'product-1', productVariantId: null, name: 'Widget', quantity: 1, currencyCode: 'EUR', unitPriceNet: 100, unitPriceGross: 123, taxRate: 23 } }],
    adjustments: [],
    totals: { grandTotalGrossAmount: 123, grandTotalGrossAmountExact: '123.00' },
    currencyCode: 'EUR',
    updatedAt: '2026-12-18T09:00:00.000Z',
    promotion: { items: [], buyer: { customerId: null, customerIds: [], customerGroupIds: [] }, codes: [] },
  }
  const toReview = () => stepCurrent(request('/current/step', { method: 'POST', headers: withToken(), body: { to: 'review' } }))

  it('re-prices from the stored method and sends the totals with the session version', async () => {
    sessions = [sessionRow({ step: 'payment', shippingAddress: address, billingSameAsShipping: true, shippingMethod, paymentMethodCode: 'stripe' })]
    cartService = { ...cartService, getCheckoutPricingInput: jest.fn(async () => pricingInput) }

    expect((await toReview()).status).toBe(200)

    const input = (execute.mock.calls[0][1] as { input: Record<string, unknown> }).input
    expect(input).toMatchObject({ step: 'review', patch: {} })
    expect(input.quotedTotals).toEqual({
      value: expect.objectContaining({
        goodsGross: { amount: '123', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        deliveryCost: { amount: '10', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        payableGross: { amount: '133', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        cartUpdatedAt: '2026-12-18T09:00:00.000Z',
      }),
      pricedAgainstUpdatedAt: '2026-12-18T09:30:00.000Z',
    })
  })

  it('re-prices a legacy method with currency precision resolved in the session scope', async () => {
    sessions = [sessionRow({
      step: 'payment', shippingAddress: address, billingSameAsShipping: true,
      shippingMethod: { ...shippingMethod, cost: '10.00', currencyCode: 'EUR' }, paymentMethodCode: 'stripe',
    })]
    cartService = { ...cartService, getCheckoutPricingInput: jest.fn(async () => pricingInput) }

    expect((await toReview()).status).toBe(200)
    expect(mockGetCurrency).toHaveBeenCalledWith({ code: 'EUR', tenantId: TENANT_ID, organizationId: ORG_ID })
    const input = (execute.mock.calls[0][1] as { input: Record<string, unknown> }).input
    expect(input.quotedTotals).toMatchObject({ value: { deliveryCost: { amount: '10', currencyCode: 'EUR', currencyDecimalPlaces: 2 } } })
  })

  it('sends no totals without a stored method, so the command answers 422', async () => {
    sessions = [sessionRow({ step: 'delivery', shippingAddress: address, billingSameAsShipping: true })]

    await toReview()

    expect((execute.mock.calls[0][1] as { input: Record<string, unknown> }).input).not.toHaveProperty('quotedTotals')
  })
})

describe('POST /api/checkout/sessions/current/payment (§5.5)', () => {
  const pay = (paymentMethodCode: string) => paymentCurrent(request('/current/payment', { method: 'POST', headers: withToken(), body: { paymentMethodCode } }))

  it('sends a listed gateway code to the command', async () => {
    expect((await pay('stripe')).status).toBe(200)
    expect(execute).toHaveBeenCalledWith('checkout.session.update', expect.objectContaining({
      input: { sessionId: SESSION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, patch: {}, paymentMethodCode: 'stripe' },
    }))
  })

  it.each(['on_account', 'request_quote', 'tpay'])('refuses %s with 422 payment_method_unavailable before the command', async (code) => {
    const response = await pay(code)
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: 'payment_method_unavailable',
      message: 't(checkout.sessions.errors.payment_method_unavailable)',
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects a purchase order number until CH6a', async () => {
    const response = await paymentCurrent(request('/current/payment', { method: 'POST', headers: withToken(), body: { paymentMethodCode: 'stripe', purchaseOrderNumber: 'PO-1' } }))
    expect(response.status).toBe(400)
  })
})

describe('POST /api/checkout/sessions/current/cancel', () => {
  it.each(['open', 'awaiting_approval'])('cancels a session that is %s with reason buyer', async (status) => {
    sessions = [sessionRow({ status })]
    const response = await cancelCurrent(request('/current/cancel', { method: 'POST', headers: withToken(), body: {} }))
    expect(response.status).toBe(200)
    expect((await response.json()).session.status).toBe('canceled')
    expect(execute).toHaveBeenCalledWith('checkout.session.cancel', expect.objectContaining({
      input: { sessionId: SESSION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, reason: 'buyer' },
    }))
  })
})
