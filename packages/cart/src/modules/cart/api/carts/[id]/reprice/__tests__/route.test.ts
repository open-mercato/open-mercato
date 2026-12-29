/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const CART_ID = '44444444-4444-4444-8444-444444444444'
const STORE_ID = '55555555-5555-4555-8555-555555555555'
const CUSTOMER_ID = '66666666-6666-4666-8666-666666666666'
const CUSTOMER_USER_ID = '77777777-7777-4777-8777-777777777777'

type Row = Record<string, unknown>

let seededCart: Row | null = null

function makeCartRow(overrides: Row = {}): Row {
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    kind: 'basket',
    status: 'active',
    channel: 'pos',
    storeId: null,
    customerId: null,
    customerUserId: null,
    salesChannelId: null,
    currencyCode: 'USD',
    locale: 'en-US',
    taxMode: 'gross',
    checkoutSessionId: null,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Row) => {
  if (!seededCart) return null
  if (where.id !== seededCart.id || where.tenantId !== seededCart.tenantId) return null
  const orgFilter = where.organizationId as { $in: string[] } | undefined
  if (orgFilter && !orgFilter.$in.includes(seededCart.organizationId as string)) return null
  if (where.kind && where.kind !== seededCart.kind) return null
  return seededCart
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Row])),
}))

let mockStoreContextService: Row | null = null

const mockCommandBusExecute = jest.fn(async (_id: string, _options: { input: Row }) => ({
  result: { cart: {}, priceChanges: [{ lineId: 'line-1', reason: 'admin_reprice' }], warnings: [{ code: 'product_unavailable', lineId: 'line-1' }] },
}))
const fakeEm: Row = {}
fakeEm.fork = jest.fn(() => fakeEm)
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return fakeEm
    if (name === 'commandBus') return { execute: mockCommandBusExecute }
    if (name === 'storeContextService') return mockStoreContextService ?? undefined
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

let mockAuth: { sub: string; tenantId: string | null; orgId: string | null } | null = null

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => mockAuth),
}))

let mockOrgScope: { selectedId: string | null; filterIds: string[] | null; allowedIds: string[] | null; tenantId: string | null } | null = null

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => mockOrgScope),
}))

const mockRunAfterSuccess = jest.fn(async () => undefined)
const mockRunRouteMutationGuards = jest.fn(async (_params: Row) => ({ ok: true, runAfterSuccess: mockRunAfterSuccess }) as Row)

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (params: Row) => mockRunRouteMutationGuards(params),
}))

const mockBuildCartResponseEnvelope = jest.fn(async (params: Row) => ({
  cart: { id: CART_ID, updatedAt: new Date('2026-01-02T00:00:00.000Z'), lines: [], totals: {}, requiresApproval: false },
  ...(params.versionBumpReason ? { versionBumpReason: params.versionBumpReason } : {}),
  ...(params.priceChanges ? { priceChanges: params.priceChanges } : {}),
  ...(params.warnings ? { warnings: params.warnings } : {}),
}))

jest.mock('../../../../../lib/cartView', () => ({
  buildCartResponseEnvelope: (params: Row) => mockBuildCartResponseEnvelope(params),
}))

import { metadata, POST } from '../route'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import { CartLineMutationLockTimeoutError } from '../../../../../lib/lineMutationLock'

const expectedHeader = { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-01-01T00:00:00.000Z' }

function callPost(id: string = CART_ID, headers: Record<string, string> = expectedHeader, body = '{}') {
  return POST(
    new Request(`http://localhost/api/cart/carts/${id}/reprice`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }),
    { params: Promise.resolve({ id }) },
  )
}

function resolvedBuyer(overrides: Row = {}): Row {
  return {
    customerId: CUSTOMER_ID,
    customerIds: [CUSTOMER_ID],
    customerUserId: CUSTOMER_USER_ID,
    customerGroupIds: ['group-1'],
    priceKindId: 'price-kind-1',
    taxMode: 'net',
    buyerDigest: 'digest-new',
    assortmentScope: { kind: 'restricted', categoryIds: ['category-1'] },
    ...overrides,
  }
}

function commandInput(): Row {
  const [, options] = mockCommandBusExecute.mock.calls[0]
  return options.input
}

describe('POST /api/cart/carts/:id/reprice', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    seededCart = makeCartRow()
    mockStoreContextService = null
    mockAuth = { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_ID }
    mockOrgScope = { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }
    mockRunRouteMutationGuards.mockImplementation(async () => ({ ok: true, runAfterSuccess: mockRunAfterSuccess }))
  })

  it('declares cart.carts.manage on the ACL gate (§10.2)', () => {
    expect(metadata.POST.requireFeatures).toEqual(['cart.carts.manage'])
  })

  describe('optimistic lock', () => {
    it('answers 400 when the header is missing (required, not fail-open)', async () => {
      const response = await callPost(CART_ID, {})
      expect(response.status).toBe(400)
      expect(mockCommandBusExecute).not.toHaveBeenCalled()
    })

    it('answers 409 with the current cart embedded when the header is stale (§8.1, ADM-05)', async () => {
      const response = await callPost(CART_ID, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' })
      expect(response.status).toBe(409)
      const body = await response.json()
      expect(body).toMatchObject({ currentUpdatedAt: '2026-01-01T00:00:00.000Z', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })
      expect(body.cart).toMatchObject({ updatedAt: '2026-01-02T00:00:00.000Z' })
      expect(mockBuildCartResponseEnvelope).toHaveBeenCalledWith(expect.objectContaining({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }))
      expect(mockCommandBusExecute).not.toHaveBeenCalled()
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    })
  })

  it('answers 400 for a non-empty body (.strict())', async () => {
    const response = await callPost(CART_ID, expectedHeader, JSON.stringify({ trigger: 'manual' }))
    expect(response.status).toBe(400)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('answers 404 for a malformed id, an unknown cart, and a cart of another organization', async () => {
    expect((await callPost('not-a-uuid')).status).toBe(404)
    seededCart = null
    expect((await callPost()).status).toBe(404)
    seededCart = makeCartRow()
    mockOrgScope = { selectedId: OTHER_ORG_ID, filterIds: [OTHER_ORG_ID], allowedIds: [OTHER_ORG_ID], tenantId: TENANT_ID }
    expect((await callPost()).status).toBe(404)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('answers 404 for a proposal id (basket only)', async () => {
    seededCart = makeCartRow({ kind: 'proposal' })
    expect((await callPost()).status).toBe(404)
    const [, , where] = mockFindOneWithDecryption.mock.calls[0] as unknown as [unknown, unknown, Row]
    expect(where.kind).toBe('basket')
  })

  it('answers 401 when unauthenticated', async () => {
    mockAuth = null
    expect((await callPost()).status).toBe(401)
  })

  it('answers 423 for a locked cart', async () => {
    seededCart = makeCartRow({ status: 'locked', checkoutSessionId: 'session-1' })
    expect((await callPost()).status).toBe(423)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it.each(['converted', 'merged', 'expired'])('answers 409 cart_not_active for a %s cart', async (status) => {
    seededCart = makeCartRow({ status })
    const response = await callPost()
    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('cart_not_active')
  })

  it('accepts an abandoned cart (K6: active OR abandoned)', async () => {
    seededCart = makeCartRow({ status: 'abandoned' })
    expect((await callPost()).status).toBe(200)
    expect(mockCommandBusExecute).toHaveBeenCalledWith('cart.reprice', expect.objectContaining({
      input: expect.objectContaining({ trigger: 'admin_reprice', cartId: CART_ID }),
    }))
  })

  it('returns the §10.1 envelope with versionBumpReason "repricing", priceChanges and mapped warnings', async () => {
    const response = await callPost()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.versionBumpReason).toBe('repricing')
    expect(body.priceChanges).toEqual([{ lineId: 'line-1', reason: 'admin_reprice' }])
    expect(body.warnings).toEqual([{ code: 'product_unavailable', message: expect.any(String) }])
    expect(mockRunAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('runs the mutation guards without a userFeatures override', async () => {
    await callPost()
    const [params] = mockRunRouteMutationGuards.mock.calls[0]
    expect(params.auth).toEqual({ userId: 'staff-1', tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(params.auth).not.toHaveProperty('userFeatures')
    expect(params.input).toMatchObject({ resourceKind: 'cart.cart', resourceId: CART_ID, operation: 'update' })
  })

  it('returns the guard rejection and never re-prices', async () => {
    mockRunRouteMutationGuards.mockImplementation(async () => ({
      ok: false,
      response: Response.json({ error: 'blocked' }, { status: 422 }),
    }))
    expect((await callPost()).status).toBe(422)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('answers 503 cart_busy with Retry-After when the cart lock times out', async () => {
    mockCommandBusExecute.mockImplementationOnce(async () => {
      throw new CartLineMutationLockTimeoutError()
    })
    const response = await callPost()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect((await response.json()).code).toBe('cart_busy')
  })

  describe('TRUST-07: the stored buyer identity refresh (§6a.4 admin row)', () => {
    it('re-prices with no refresh when storeContextService is not registered', async () => {
      seededCart = makeCartRow({ channel: 'storefront', storeId: STORE_ID, customerId: CUSTOMER_ID })
      expect((await callPost()).status).toBe(200)
      expect(commandInput()).toEqual({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'admin_reprice' })
    })

    it('answers 503 buyer_resolution_unavailable when the service has no resolveForBuyer', async () => {
      seededCart = makeCartRow({ channel: 'storefront', storeId: STORE_ID })
      mockStoreContextService = { resolve: jest.fn() }
      const response = await callPost()
      expect(response.status).toBe(503)
      expect((await response.json()).code).toBe('buyer_resolution_unavailable')
      expect(mockCommandBusExecute).not.toHaveBeenCalled()
    })

    it('answers 503 store_misconfigured for that refusal', async () => {
      seededCart = makeCartRow({ channel: 'storefront', storeId: STORE_ID, customerId: CUSTOMER_ID })
      mockStoreContextService = { resolveForBuyer: jest.fn(async () => { throw new StorefrontResolutionError(503, 'store_misconfigured') }) }
      const response = await callPost()
      expect(response.status).toBe(503)
      expect((await response.json()).code).toBe('store_misconfigured')
      expect(mockCommandBusExecute).not.toHaveBeenCalled()
    })

    it.each(['buyer_out_of_scope', 'store_out_of_scope'] as const)('answers 409 cart_buyer_unresolvable for %s', async (code) => {
      seededCart = makeCartRow({ channel: 'api', customerId: CUSTOMER_ID })
      mockStoreContextService = { resolveForBuyer: jest.fn(async () => { throw new StorefrontResolutionError(404, code) }) }
      const response = await callPost()
      expect(response.status).toBe(409)
      expect((await response.json()).code).toBe('cart_buyer_unresolvable')
      expect(mockCommandBusExecute).not.toHaveBeenCalled()
    })

    it('sends customerUserId alone when the cart has one, and omits storeId for a cart without one', async () => {
      seededCart = makeCartRow({ channel: 'api', customerId: CUSTOMER_ID, customerUserId: CUSTOMER_USER_ID })
      const resolveForBuyer = jest.fn(async () => resolvedBuyer())
      mockStoreContextService = { resolveForBuyer }
      expect((await callPost()).status).toBe(200)
      expect(resolveForBuyer).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: ORG_ID, customerUserId: CUSTOMER_USER_ID })
    })

    it('passes the refreshed identity, never customerUserId, taxMode or currencyCode, and no scope for a non-storefront cart', async () => {
      seededCart = makeCartRow({ channel: 'api', storeId: STORE_ID, customerId: CUSTOMER_ID })
      const resolveForBuyer = jest.fn(async () => resolvedBuyer())
      mockStoreContextService = { resolveForBuyer }
      expect((await callPost()).status).toBe(200)
      expect(resolveForBuyer).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: ORG_ID, storeId: STORE_ID, customerId: CUSTOMER_ID })
      expect(commandInput()).toEqual({
        cartId: CART_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        trigger: 'admin_reprice',
        buyerDigest: 'digest-new',
        customerId: CUSTOMER_ID,
        customerIds: [CUSTOMER_ID],
        customerGroupIds: ['group-1'],
        priceKindId: 'price-kind-1',
      })
    })

    it("passes the buyer's current assortment scope for a storefront cart", async () => {
      seededCart = makeCartRow({ channel: 'storefront', storeId: STORE_ID, customerId: CUSTOMER_ID, currencyCode: 'EUR' })
      mockStoreContextService = { resolveForBuyer: jest.fn(async () => resolvedBuyer()) }
      expect((await callPost()).status).toBe(200)
      expect(commandInput().routeContext).toMatchObject({
        storeId: STORE_ID,
        channel: 'storefront',
        assortmentScope: { kind: 'restricted', categoryIds: ['category-1'] },
        buyerDigest: 'digest-new',
        currencyCode: 'EUR',
        taxMode: 'gross',
      })
    })

    it('refreshes a storefront guest cart with its storeId alone', async () => {
      seededCart = makeCartRow({ channel: 'storefront', storeId: STORE_ID })
      const resolveForBuyer = jest.fn(async () => resolvedBuyer({ customerId: null, customerIds: [], customerUserId: null, customerGroupIds: [] }))
      mockStoreContextService = { resolveForBuyer }
      expect((await callPost()).status).toBe(200)
      expect(resolveForBuyer).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: ORG_ID, storeId: STORE_ID, customerId: null })
    })

    it('does not refresh a non-storefront guest cart', async () => {
      seededCart = makeCartRow({ channel: 'pos', storeId: STORE_ID })
      const resolveForBuyer = jest.fn(async () => resolvedBuyer())
      mockStoreContextService = { resolveForBuyer }
      expect((await callPost()).status).toBe(200)
      expect(resolveForBuyer).not.toHaveBeenCalled()
      expect(commandInput()).toEqual({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'admin_reprice' })
    })
  })
})
