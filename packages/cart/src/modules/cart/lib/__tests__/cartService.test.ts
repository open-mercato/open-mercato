type FakeRow = Record<string, unknown>

let seededCarts: FakeRow[] = []
let seededLines: FakeRow[] = []

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => row[key] === value)
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
  seededCarts.find((row) => matchesWhere(row, where)) ?? null,
)

const mockFindWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
  'lineNumber' in where || 'deletedAt' in where ? seededLines.filter((row) => row.cartId === where.cartId) : [],
)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CartServiceImpl } from '../cartService'
import type { CartServiceContainer } from '../cartService'

const TENANT_ID = 'tenant-service-1'
const ORG_ID = 'org-service-1'
const CART_ID = 'cart-service-1'

function makeCart(overrides: FakeRow = {}): FakeRow {
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    kind: 'basket',
    channel: 'storefront',
    storeId: 'store-1',
    status: 'active',
    ...overrides,
  }
}

function makeStoreContext() {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    store: { id: 'store-1' },
    channel: { salesChannelId: 'sales-channel-1' },
    digest: 'digest-1',
    currencyCode: 'USD',
    effectiveLocale: 'en-US',
    buyer: {
      assortmentScope: null,
      customerId: null,
      customerIds: [],
      customerGroupIds: [],
      customerUserId: null,
      taxMode: 'gross',
      priceKindId: null,
    },
  }
}

type ServiceSetup = {
  storeContextService?: unknown
  em?: unknown
}

function makeService(setup: ServiceSetup = {}) {
  const em = setup.em ?? { fork: jest.fn() }
  if (!setup.em) (em as { fork: jest.Mock }).fork.mockReturnValue(em)
  const commandBus = { execute: jest.fn(async () => ({ result: { cart: { id: CART_ID }, priceChanges: [], extended: false } })) }
  const container: CartServiceContainer = {
    resolve: <T,>(name: string): T => {
      if (name === 'commandBus') return commandBus as T
      if (name === 'em') return em as T
      if (name === 'storeContextService' && setup.storeContextService) return setup.storeContextService as T
      throw new Error(`[internal] not registered: ${name}`)
    },
  }
  return { service: new CartServiceImpl(container), commandBus, em }
}

function lockInput(overrides: Record<string, unknown> = {}) {
  return {
    cartId: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    checkoutSessionId: 'checkout-session-1',
    ...overrides,
  }
}

function dispatchedInput(commandBus: { execute: jest.Mock }): Record<string, unknown> {
  const [, options] = commandBus.execute.mock.calls[0] as [string, { input: Record<string, unknown> }]
  return options.input
}

function makeContainer(overrides: Record<string, unknown> = {}) {
  const commandBus = { execute: jest.fn(async () => ({ result: { cart: { status: 'locked' }, priceChanges: [], extended: false } })) }
  const registrations: Record<string, unknown> = {
    em: { fork: () => ({}) },
    commandBus,
    ...overrides,
  }
  return {
    commandBus,
    container: { resolve: <T,>(name: string): T => registrations[name] as T },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  seededCarts = [makeCart()]
})

describe('lock — request-based routeContext resolution (C2, I7)', () => {
  it('resolves a fresh context from the request for a storefront cart and forwards it without the request', async () => {
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })
    const request = new Request('https://shop.example.com/checkout')

    await service.lock(lockInput({ request }))

    expect(storeContextService.resolve).toHaveBeenCalledWith(request, { fresh: true })
    const input = dispatchedInput(commandBus)
    expect(input).not.toHaveProperty('request')
    expect(input.routeContext).toMatchObject({ tenantId: TENANT_ID, organizationId: ORG_ID, storeId: 'store-1', channel: 'storefront' })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'basket' },
      {},
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it.each(['pay_link', 'api', 'pos', 'agent'])('never resolves a context from a request for a %s cart', async (channel) => {
    seededCarts = [makeCart({ channel, storeId: null })]
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })

    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))

    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(dispatchedInput(commandBus).routeContext).toBeUndefined()
  })

  it('leaves the context unset when ecommerce is not registered', async () => {
    const { service, commandBus } = makeService()
    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    expect(dispatchedInput(commandBus).routeContext).toBeUndefined()
  })

  it('maps a storefront refusal to its own status and code and dispatches nothing', async () => {
    const storeContextService = {
      resolve: jest.fn(async () => {
        throw new StorefrontResolutionError(403, 'store_out_of_scope')
      }),
    }
    const { service, commandBus } = makeService({ storeContextService })

    let captured: unknown
    try {
      await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    } catch (error) {
      captured = error
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(403)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({ code: 'store_out_of_scope' })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('rethrows any other error', async () => {
    const failure = new Error('database unavailable')
    const storeContextService = { resolve: jest.fn(async () => { throw failure }) }
    const { service, commandBus } = makeService({ storeContextService })
    await expect(service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))).rejects.toBe(failure)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('keeps a context the caller already resolved and reads nothing', async () => {
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })
    const routeContext = { tenantId: TENANT_ID, organizationId: ORG_ID, storeId: 'store-1' }

    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout'), routeContext }))

    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(dispatchedInput(commandBus).routeContext).toBe(routeContext)
  })

  it('resolves no context for an extendOnly heartbeat, so an expired session never fails the extend', async () => {
    seededCarts = [makeCart({ status: 'locked', checkoutSessionId: 'checkout-session-1', lockExpiresAt: new Date(Date.now() + 60_000) })]
    const storeContextService = {
      resolve: jest.fn(async () => {
        throw new StorefrontResolutionError(401, 'customer_session_required')
      }),
    }
    const { service, commandBus } = makeService({ storeContextService })
    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout'), extendOnly: true }))
    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(dispatchedInput(commandBus).routeContext).toBeUndefined()
  })

  it('resolves no context for a same-holder retry on its live lock', async () => {
    seededCarts = [makeCart({ status: 'locked', checkoutSessionId: 'checkout-session-1', lockExpiresAt: new Date(Date.now() + 60_000) })]
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service } = makeService({ storeContextService })
    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    expect(storeContextService.resolve).not.toHaveBeenCalled()
  })

  it.each(['converted', 'merged', 'expired'])('resolves no context for a %s cart, so the command answers 409 cart_not_active first', async (status) => {
    seededCarts = [makeCart({ status })]
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service } = makeService({ storeContextService })
    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    expect(storeContextService.resolve).not.toHaveBeenCalled()
  })

  it('dispatches without a context for an unknown cart, so the command answers the uniform 404', async () => {
    seededCarts = []
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })
    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(dispatchedInput(commandBus).routeContext).toBeUndefined()
  })
})

function makeReadEm() {
  const em = {
    fork: jest.fn(),
    findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) =>
      seededCarts.find((row) => matchesWhere(row, where)) ?? null,
    ),
    persist: jest.fn(),
    flush: jest.fn(),
    nativeUpdate: jest.fn(),
    execute: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return em
}

function expectNoWrite(em: ReturnType<typeof makeReadEm>): void {
  expect(em.persist).not.toHaveBeenCalled()
  expect(em.flush).not.toHaveBeenCalled()
  expect(em.nativeUpdate).not.toHaveBeenCalled()
  expect(em.execute).not.toHaveBeenCalled()
}

function makeViewCart(overrides: FakeRow = {}): FakeRow {
  return makeCart({
    channel: 'api',
    storeId: null,
    salesChannelId: 'sales-channel-1',
    currencyCode: 'EUR',
    locale: 'de-DE',
    customerId: 'person-1',
    customerIds: ['person-1', 'company-1'],
    customerUserId: 'customer-user-1',
    approvalId: null,
    checkoutSessionId: null,
    checkoutAttempt: null,
    lockExpiresAt: null,
    updatedAt: new Date('2026-12-17T10:00:00.000Z'),
    totals: {
      subtotalNetAmount: 10.1234,
      subtotalNetAmountExact: '10.12340000000000000001',
      grandTotalGrossAmount: 12.3456,
      grandTotalGrossAmountExact: '12.3456',
      taxTotalAmount: 2.22,
      shippingNetAmount: null,
    },
    ...overrides,
  })
}

describe('getCheckoutView', () => {
  it('returns the checkout shape with exact decimal totals and writes nothing', async () => {
    seededCarts = [makeViewCart()]
    const em = makeReadEm()
    const { service } = makeService({ em })

    const view = await service.getCheckoutView({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID })

    expect(view).toEqual({
      status: 'active',
      checkoutSessionId: null,
      checkoutAttempt: null,
      lockExpiresAt: null,
      channel: 'api',
      storeId: null,
      salesChannelId: 'sales-channel-1',
      currencyCode: 'EUR',
      locale: 'de-DE',
      customerId: 'person-1',
      customerUserId: 'customer-user-1',
      companyId: 'company-1',
      approvalId: null,
      updatedAt: new Date('2026-12-17T10:00:00.000Z'),
      totals: { subtotalNetAmount: '10.12340000000000000001', grandTotalGrossAmount: '12.3456', taxTotalAmount: '2.22' },
    })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      { id: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'basket' },
      {},
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expectNoWrite(em)
  })

  it('reports the holder pair and expiry only while locked, and a null attempt on an unversioned lock', async () => {
    const lockExpiresAt = new Date('2026-12-17T10:30:00.000Z')
    seededCarts = [makeViewCart({ status: 'locked', checkoutSessionId: 'session-s', checkoutAttempt: 2, lockExpiresAt })]
    const { service } = makeService({ em: makeReadEm() })
    const scope = { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }
    expect(await service.getCheckoutView(scope)).toMatchObject({ status: 'locked', checkoutSessionId: 'session-s', checkoutAttempt: 2, lockExpiresAt })

    seededCarts = [makeViewCart({ status: 'locked', checkoutSessionId: 'session-s', checkoutAttempt: null, lockExpiresAt })]
    expect(await service.getCheckoutView(scope)).toMatchObject({ checkoutSessionId: 'session-s', checkoutAttempt: null })

    seededCarts = [makeViewCart({ status: 'converted', checkoutSessionId: 'session-s', checkoutAttempt: null, lockExpiresAt })]
    expect(await service.getCheckoutView(scope)).toMatchObject({ checkoutSessionId: null, checkoutAttempt: null, lockExpiresAt: null })
  })

  it('reports no company when customer_ids holds only the person', async () => {
    seededCarts = [makeViewCart({ customerIds: ['person-1'] })]
    const { service } = makeService({ em: makeReadEm() })
    const view = await service.getCheckoutView({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(view?.companyId).toBeNull()
  })

  it.each([
    ['an unknown cart', [], {}],
    ['a cart of another organization', [makeViewCart({ organizationId: 'org-other' })], {}],
    ['a cart of another tenant', [makeViewCart({ tenantId: 'tenant-other' })], {}],
    ['a proposal cart', [makeViewCart({ kind: 'proposal' })], {}],
  ])('returns null for %s', async (_label, carts) => {
    seededCarts = carts as FakeRow[]
    const { service } = makeService({ em: makeReadEm() })
    expect(await service.getCheckoutView({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID })).toBeNull()
  })
})

describe('resolveCheckoutCartByToken', () => {
  it('returns the basket id and scope by token hash, selecting no encrypted field and writing nothing', async () => {
    const { hashCartToken } = jest.requireActual('../token')
    seededCarts = [makeViewCart({ tokenHash: hashCartToken('token-1'), status: 'converted' })]
    const em = makeReadEm()
    const { service } = makeService({ em })

    const ref = await service.resolveCheckoutCartByToken({ token: 'token-1' })

    expect(ref).toEqual({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      { tokenHash: hashCartToken('token-1'), kind: 'basket' },
      { fields: ['id', 'tenantId', 'organizationId'] },
    )
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expectNoWrite(em)
  })

  it.each([
    ['an empty token', ''],
    ['a token over 512 characters', 'x'.repeat(513)],
    ['an unknown token', 'token-unknown'],
  ])('returns null for %s', async (_label, token) => {
    seededCarts = [makeViewCart({ tokenHash: 'hash-of-another-token' })]
    const em = makeReadEm()
    const { service } = makeService({ em })
    expect(await service.resolveCheckoutCartByToken({ token })).toBeNull()
    if (token === '' || token.length > 512) expect(em.findOne).not.toHaveBeenCalled()
  })

  it('returns null for a proposal cart', async () => {
    const { hashCartToken } = jest.requireActual('../token')
    seededCarts = [makeViewCart({ tokenHash: hashCartToken('token-1'), kind: 'proposal' })]
    const { service } = makeService({ em: makeReadEm() })
    expect(await service.resolveCheckoutCartByToken({ token: 'token-1' })).toBeNull()
  })
})

describe('getSalesSnapshot (C7)', () => {
  const liveExpiry = () => new Date(Date.now() + 60_000)

  function lockedCart(overrides: FakeRow = {}): FakeRow {
    return makeViewCart({ status: 'locked', checkoutSessionId: 'session-s', checkoutAttempt: 2, lockExpiresAt: liveExpiry(), ...overrides })
  }

  function snapshotInput(overrides: Record<string, unknown> = {}) {
    return { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'session-s', checkoutAttempt: 2, ...overrides }
  }

  beforeEach(() => {
    seededLines = []
  })

  afterEach(() => {
    seededLines = []
  })

  it('returns the snapshot of a live lock held by the given pair and writes nothing', async () => {
    seededCarts = [lockedCart()]
    seededLines = [{
      id: 'line-1', cartId: CART_ID, productId: 'product-1', variantId: null, name: 'Widget', quantity: '1', quantityUnit: null,
      unitPriceNet: '10', unitPriceGross: '12', discountTotalNet: null, taxRate: '20', configuration: null, flagState: null,
      origin: 'customer', deletedAt: null, unitPriceOverride: null, unitPriceOverrideBasis: null,
    }]
    const em = makeReadEm()
    const { service } = makeService({ em })

    const snapshot = await service.getSalesSnapshot(snapshotInput())

    expect(snapshot.lines.map((line) => line.cartLineId)).toEqual(['line-1'])
    expect(snapshot.appliedCodes).toEqual([])
    expect(snapshot.currencyCode).toBe('EUR')
    expectNoWrite(em)
  })

  it.each([
    ['TC-CART-LOCK-03: a missing session id', lockedCart(), { checkoutSessionId: '' }],
    ['TC-CART-LOCK-03: a mismatched session id', lockedCart(), { checkoutSessionId: 'session-other' }],
    ['TC-CART-LOCK-03: an unlocked cart', makeViewCart(), {}],
    ['TC-CART-LOCK-10: a lapsed, unswept lock', lockedCart({ lockExpiresAt: new Date(Date.now() - 1_000) }), {}],
    ['TC-CART-LOCK-10: a swept cart', makeViewCart({ status: 'active', checkoutSessionId: null, checkoutAttempt: null }), {}],
    ['TC-CART-LOCK-13: another attempt of the same session', lockedCart(), { checkoutAttempt: 1 }],
    ['TC-CART-LOCK-13: an omitted attempt on an attempt-scoped lock', lockedCart(), { checkoutAttempt: undefined }],
    ['a converted cart', lockedCart({ status: 'converted' }), {}],
  ])('answers the uniform 404 for %s and changes nothing', async (_label, cart, overrides) => {
    seededCarts = [cart as FakeRow]
    const before = { ...(cart as FakeRow) }
    const em = makeReadEm()
    const { service } = makeService({ em })

    const error = await service.getSalesSnapshot(snapshotInput(overrides)).then(() => null, (caught: unknown) => caught)

    expect(isCrudHttpError(error) && error.status).toBe(404)
    expect(seededCarts[0]).toEqual(before)
    expectNoWrite(em)
  })
})

const READ_TENANT_ID = '6f1c2a3b-4d5e-4f60-8a71-0b2c3d4e5f60'
const OTHER_TENANT_ID = '7a2d3b4c-5e6f-4a70-9b81-1c2d3e4f5a61'
const READ_ORG_ID = '8b3e4c5d-6f70-4b81-8c92-2d3e4f5a6b72'
const OTHER_ORG_ID = '9c4f5d6e-7081-4c92-9da3-3e4f5a6b7c83'
const READ_STORE_ID = 'a15a6e7f-8192-4da3-8eb4-4f5a6b7c8d94'
const READ_CART_ID = 'b26b7f80-92a3-4eb4-9fc5-5a6b7c8d9ea5'
const PROPOSAL_CART_ID = 'c37c8091-a3b4-4fc5-80d6-6b7c8d9eafb6'

const basketScope = { tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, storeId: READ_STORE_ID }

function findOneWhere(callIndex = 0): Record<string, unknown> {
  const [, , where] = mockFindOneWithDecryption.mock.calls[callIndex] as [unknown, unknown, Record<string, unknown>]
  return where
}

describe('getCheckoutPricingInput', () => {
  it('reads the scoped basket on a forked em without a lock and writes nothing', async () => {
    seededCarts = [makeViewCart({ id: READ_CART_ID, tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, status: 'active' })]
    seededLines = []
    const em = makeReadEm()
    const { service } = makeService({ em })

    const input = await service.getCheckoutPricingInput({ cartId: READ_CART_ID, tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID })

    expect(input?.promotion.codes).toEqual([])
    expect(findOneWhere()).toMatchObject({ id: READ_CART_ID, tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, kind: 'basket' })
    expectNoWrite(em)
  })
})

describe('getForOrganizations', () => {
  it('reads a basket within the listed organizations and maps it through toCartSummary', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(makeCart({ id: READ_CART_ID, tenantId: READ_TENANT_ID, organizationId: OTHER_ORG_ID }))
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.getForOrganizations({ tenantId: READ_TENANT_ID, organizationIds: [READ_ORG_ID, OTHER_ORG_ID], cartId: READ_CART_ID })

    expect(result).toMatchObject({ id: READ_CART_ID, tenantId: READ_TENANT_ID, organizationId: OTHER_ORG_ID, kind: 'basket', status: 'active' })
    expect(findOneWhere()).toEqual({
      id: READ_CART_ID,
      tenantId: READ_TENANT_ID,
      kind: 'basket',
      organizationId: { $in: [READ_ORG_ID, OTHER_ORG_ID] },
    })
  })

  it('leaves the organization unrestricted within the tenant when organizationIds is null', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.getForOrganizations({ tenantId: READ_TENANT_ID, organizationIds: null, cartId: READ_CART_ID })

    expect(result).toBeNull()
    expect(findOneWhere()).toEqual({ id: READ_CART_ID, tenantId: READ_TENANT_ID, kind: 'basket' })
    expect(findOneWhere()).not.toHaveProperty('organizationId')
  })

  it('returns null without querying for an empty organization list', async () => {
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.getForOrganizations({ tenantId: READ_TENANT_ID, organizationIds: [], cartId: READ_CART_ID })

    expect(result).toBeNull()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('reads with the tenant scope and dispatches no command', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(makeCart())
    const { container, commandBus } = makeContainer()
    const service = new CartServiceImpl(container)

    await service.getForOrganizations({ tenantId: READ_TENANT_ID, organizationIds: [READ_ORG_ID], cartId: READ_CART_ID })

    const [, , , , scope] = mockFindOneWithDecryption.mock.calls[0] as unknown as [unknown, unknown, unknown, unknown, unknown]
    expect(scope).toEqual({ tenantId: READ_TENANT_ID })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

describe('resolveBasketByToken', () => {
  it('returns null for an unknown token and reads only baskets', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.resolveBasketByToken({ token: 'not-a-real-token', ...basketScope })

    expect(result).toBeNull()
    expect(findOneWhere()).toMatchObject({ kind: 'basket' })
  })

  it('maps the matched basket to its identity fields and filters by tenant, organization, store and token hash', async () => {
    const { hashCartToken } = jest.requireActual('../token')
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: READ_CART_ID,
      tenantId: READ_TENANT_ID,
      organizationId: READ_ORG_ID,
      storeId: READ_STORE_ID,
      status: 'active',
      customerId: 'customer-1',
      customerUserId: 'customer-user-1',
    })
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.resolveBasketByToken({ token: 'a-real-token', ...basketScope })

    expect(result).toEqual({
      id: READ_CART_ID,
      tenantId: READ_TENANT_ID,
      organizationId: READ_ORG_ID,
      storeId: READ_STORE_ID,
      status: 'active',
      customerId: 'customer-1',
      customerUserId: 'customer-user-1',
    })
    expect(findOneWhere()).toEqual({
      tokenHash: hashCartToken('a-real-token'),
      kind: 'basket',
      tenantId: READ_TENANT_ID,
      organizationId: READ_ORG_ID,
      storeId: READ_STORE_ID,
    })
    const [, , , , scope] = mockFindOneWithDecryption.mock.calls[0] as unknown as [unknown, unknown, unknown, unknown, unknown]
    expect(scope).toEqual({ tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID })
  })

  it('refuses to resolve when the caller supplies no tenant/organization scope', async () => {
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.resolveBasketByToken({ token: 'a-real-token', tenantId: '', organizationId: '', storeId: null })

    expect(result).toBeNull()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it.each([
    ['tenant', { sub: 'rep-1', tenantId: OTHER_TENANT_ID, orgId: READ_ORG_ID }],
    ['organization', { sub: 'rep-1', tenantId: READ_TENANT_ID, orgId: OTHER_ORG_ID }],
  ])('returns null without querying when the scope contradicts the authenticated %s', async (_label, auth) => {
    const { container } = makeContainer({ auth })
    const service = new CartServiceImpl(container)

    const result = await service.resolveBasketByToken({ token: 'a-real-token', ...basketScope })

    expect(result).toBeNull()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('scopes the lookup to the given tenant and organization when the authenticated principal matches', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { container } = makeContainer({ auth: { sub: 'rep-1', tenantId: READ_TENANT_ID, orgId: READ_ORG_ID } })
    const service = new CartServiceImpl(container)

    const result = await service.resolveBasketByToken({ token: 'cross-tenant-token', ...basketScope })

    expect(result).toBeNull()
    expect(findOneWhere()).toMatchObject({ kind: 'basket', tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID })
  })

  it('matches a storeless basket only through a null storeId', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    await service.resolveBasketByToken({ token: 'a-real-token', tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, storeId: null })

    expect(findOneWhere()).toMatchObject({ storeId: null })
  })

  it('dispatches no command — a plain read, no re-price', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: READ_CART_ID,
      tenantId: READ_TENANT_ID,
      organizationId: READ_ORG_ID,
      storeId: null,
      status: 'active',
      customerId: null,
      customerUserId: null,
    })
    const { container, commandBus } = makeContainer()
    const service = new CartServiceImpl(container)

    await service.resolveBasketByToken({ token: 'a-real-token', ...basketScope })

    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

const proposalInput = { tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, proposalCartId: PROPOSAL_CART_ID }

function makeProposalCart(overrides: FakeRow = {}): FakeRow {
  return {
    id: PROPOSAL_CART_ID,
    tenantId: READ_TENANT_ID,
    organizationId: READ_ORG_ID,
    kind: 'proposal',
    currencyCode: 'USD',
    status: 'active',
    expiresAt: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  }
}

function makeProposalLine(overrides: FakeRow = {}): FakeRow {
  return {
    id: 'line-1',
    cartId: PROPOSAL_CART_ID,
    tenantId: READ_TENANT_ID,
    organizationId: READ_ORG_ID,
    lineNumber: 1,
    productId: 'product-1',
    variantId: null,
    sku: 'SKU-1',
    name: 'Widget',
    optionValues: null,
    quantity: '2.0000',
    quantityUnit: null,
    unitPriceNet: '19.9900',
    unitPriceGross: '24.5877',
    taxRate: '0.2300',
    priceKindId: 'price-kind-1',
    priceRowId: 'price-row-1',
    priceTierMinQuantity: null,
    pricedAt: new Date(),
    lineTotals: { grandTotalGrossAmount: 49.1754 },
    discountTotalNet: null,
    promotionId: null,
    origin: 'customer',
    configuration: null,
    addedByActorType: 'rep',
    addedByActorId: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  }
}

describe('getProposalCartLines', () => {
  it('reads the proposal cart by kind, then its live lines in line order, in the proposal-create line shape', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(makeProposalCart())
    mockFindWithDecryption.mockResolvedValueOnce([
      makeProposalLine({ id: 'line-1', lineNumber: 1, productId: 'product-1', variantId: undefined, configuration: undefined }),
      makeProposalLine({ id: 'line-2', lineNumber: 2, productId: 'product-2', variantId: 'variant-2', quantity: '1', configuration: { engraving: 'A' } }),
    ])
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.getProposalCartLines(proposalInput)

    expect(result).toEqual([
      { productId: 'product-1', variantId: null, quantity: '2.0000', configuration: null },
      { productId: 'product-2', variantId: 'variant-2', quantity: '1', configuration: { engraving: 'A' } },
    ])
    expect(findOneWhere()).toEqual({ id: PROPOSAL_CART_ID, tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, kind: 'proposal' })
    const [, , linesWhere, linesOptions, linesScope] = mockFindWithDecryption.mock.calls[0] as unknown as [unknown, unknown, unknown, unknown, unknown]
    expect(linesWhere).toEqual({ cartId: PROPOSAL_CART_ID, tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, deletedAt: null })
    expect(linesOptions).toEqual({ orderBy: { lineNumber: 'ASC' } })
    expect(linesScope).toEqual({ tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID })
  })

  it('returns [] without reading lines when no proposal cart matches (a basket id, another scope or a purged proposal)', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.getProposalCartLines(proposalInput)

    expect(result).toEqual([])
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('dispatches no command', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(makeProposalCart())
    mockFindWithDecryption.mockResolvedValueOnce([])
    const { container, commandBus } = makeContainer()
    const service = new CartServiceImpl(container)

    await service.getProposalCartLines(proposalInput)

    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

describe('getProposalCartPricedLines', () => {
  it('returns null when the proposal cart no longer exists or is not a proposal', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.getProposalCartPricedLines(proposalInput)

    expect(result).toBeNull()
    expect(findOneWhere()).toMatchObject({ kind: 'proposal', id: PROPOSAL_CART_ID })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('reads the pricing columns back verbatim, never recomputed', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(makeProposalCart())
    mockFindWithDecryption.mockResolvedValueOnce([makeProposalLine()])
    const { container, commandBus } = makeContainer()
    const service = new CartServiceImpl(container)

    const result = await service.getProposalCartPricedLines(proposalInput)

    expect(result).toMatchObject({ currencyCode: 'USD', status: 'active', expiresAt: new Date('2026-11-01T00:00:00.000Z') })
    expect(result?.lines).toEqual([
      {
        id: 'line-1',
        productId: 'product-1',
        variantId: null,
        sku: 'SKU-1',
        name: 'Widget',
        quantity: '2.0000',
        unitPriceNet: '19.9900',
        unitPriceGross: '24.5877',
        taxRate: '0.2300',
        priceKindId: 'price-kind-1',
        priceRowId: 'price-row-1',
        lineTotals: { grandTotalGrossAmount: 49.1754 },
      },
    ])
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

describe('reads with ids that are not UUIDs', () => {
  it('answer null or [] without querying, so a malformed id never reaches a uuid column', async () => {
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    expect(await service.getForOrganizations({ tenantId: READ_TENANT_ID, organizationIds: null, cartId: 'not-a-uuid' })).toBeNull()
    expect(await service.getForOrganizations({ tenantId: '', organizationIds: null, cartId: READ_CART_ID })).toBeNull()
    expect(await service.getForOrganizations({ tenantId: READ_TENANT_ID, organizationIds: ['not-a-uuid'], cartId: READ_CART_ID })).toBeNull()
    expect(await service.resolveBasketByToken({ token: 'a-real-token', tenantId: READ_TENANT_ID, organizationId: 'org', storeId: null })).toBeNull()
    expect(await service.resolveBasketByToken({ token: 'a-real-token', tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID, storeId: 'store' })).toBeNull()
    expect(await service.getProposalCartLines({ ...proposalInput, proposalCartId: 'not-a-uuid' })).toEqual([])
    expect(await service.getProposalCartPricedLines({ ...proposalInput, organizationId: 'not-a-uuid' })).toBeNull()
    expect(await service.getCheckoutPricingInput({ cartId: 'not-a-uuid', tenantId: READ_TENANT_ID, organizationId: READ_ORG_ID })).toBeNull()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('drops a malformed entry from an organization list without widening it', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { container } = makeContainer()
    const service = new CartServiceImpl(container)

    await service.getForOrganizations({ tenantId: READ_TENANT_ID, organizationIds: ['not-a-uuid', READ_ORG_ID], cartId: READ_CART_ID })

    expect(findOneWhere()).toMatchObject({ organizationId: { $in: [READ_ORG_ID] } })
  })
})
