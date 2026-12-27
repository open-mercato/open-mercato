/** @jest-environment node */
process.env.AUTH_SECRET = process.env.AUTH_SECRET ?? 'pay-link-cart-seed-test-secret'

const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => false,
  isModuleEnabled: () => true,
}))

const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutLinkCartTemplate, type CheckoutLink } from '../../data/entities'
import { CHECKOUT_PASSWORD_COOKIE } from '../constants'
import {
  assertCheckoutLinkOpenable,
  checkoutLinkUsageLimitReachedError,
  loadCheckoutLinkCartTemplate,
  probeCheckoutLinkCapacity,
  resolveCheckoutLinkCartBuyer,
  seedCartFromCheckoutLink,
} from '../payLinkCartSeed'
import { signCheckoutAccessToken } from '../utils'

const mockReportError = jest.fn()
const stopReportingErrors = registerTelemetryRuntime({
  canUseGlobalTracePropagation: () => false,
  captureTraceContext: () => ({}),
  continueTrace: (_carrier, _name, work) => work(),
  recordHttpDuration: () => undefined,
  reportError: mockReportError,
  shutdown: async () => undefined,
})
afterAll(stopReportingErrors)

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const LINK_ID = 'link-1'
const CART_TOKEN = 'plaintext-cart-token-must-not-leak'

type Row = Record<string, unknown>

function makeLink(overrides: Partial<CheckoutLink> = {}): CheckoutLink {
  return {
    id: LINK_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    slug: 'spring-bundle',
    status: 'active',
    checkoutType: 'simple_checkout',
    salesChannelId: 'sales-channel-1',
    passwordHash: null,
    maxCompletions: null,
    completionCount: 0,
    activeReservationCount: 0,
    deletedAt: null,
    ...overrides,
  } as CheckoutLink
}

function makeLine(overrides: Row = {}): CheckoutLinkCartTemplate {
  return {
    id: 'line-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    linkId: LINK_ID,
    productId: 'product-1',
    variantId: null,
    name: 'Widget',
    quantity: 1,
    unitPriceOverride: null,
    currencyCode: 'EUR',
    sortOrder: 0,
    deletedAt: null,
    ...overrides,
  } as unknown as CheckoutLinkCartTemplate
}

function makeBus(lineOutcomes: Array<Row> = []) {
  const execute = jest.fn(async (commandId: string, _options: { input: Row; ctx: CommandRuntimeContext; metadata?: Row }) => {
    if (commandId === 'cart.create') {
      return { result: { cartId: 'cart-1', token: CART_TOKEN, channel: 'pay_link', tenantId: TENANT_ID, organizationId: ORG_ID } }
    }
    if (commandId === 'cart.lines.add') return { result: lineOutcomes.shift() ?? { status: 'added' } }
    throw new Error(`[internal] unexpected command ${commandId}`)
  })
  return { execute, bus: { execute } as unknown as CommandBus }
}

const container = { resolve: jest.fn() } as unknown as CommandRuntimeContext['container']

function seed(bus: CommandBus, lines: CheckoutLinkCartTemplate[], customerUserId: string | null = null) {
  return seedCartFromCheckoutLink({ container, commandBus: bus, link: makeLink(), lines, customerUserId, locale: 'pl' })
}

function cookieRequest(token: string | null): Request {
  return new Request('https://shop.example.com/api/checkout/sessions', {
    headers: token ? { cookie: `${CHECKOUT_PASSWORD_COOKIE}=${encodeURIComponent(token)}` } : {},
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetCustomerAuthFromRequest.mockResolvedValue(null)
})

describe('seedCartFromCheckoutLink', () => {
  it('builds the trusted context from the link row only', async () => {
    const { bus, execute } = makeBus()
    await seed(bus, [makeLine()])

    for (const [, options] of execute.mock.calls) {
      expect(options.ctx).toEqual(expect.objectContaining({
        auth: null,
        systemActor: true,
        tenantId: TENANT_ID,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        container,
      }))
      expect(options.ctx.request ?? null).toBeNull()
      expect(options.metadata).toEqual(expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID }))
      expect(JSON.stringify(options.metadata)).toContain(`checkout.pay_link:${LINK_ID}`)
    }
  })

  it('creates a gross pay_link cart on the link sales channel with only the given customerUserId', async () => {
    const { bus, execute } = makeBus()
    await seed(bus, [makeLine()], 'buyer-1')

    expect(execute.mock.calls[0][0]).toBe('cart.create')
    expect(execute.mock.calls[0][1].input).toEqual({
      channel: 'pay_link',
      storeId: null,
      salesChannelId: 'sales-channel-1',
      currencyCode: 'EUR',
      locale: 'pl',
      taxMode: 'gross',
      customerUserId: 'buyer-1',
      customerId: null,
      email: null,
      tenantId: TENANT_ID,
    })
  })

  it('adds the lines in order with template metadata and a gross Money override only where set', async () => {
    const { bus, execute } = makeBus()
    const override = { amount: '19.99', currencyCode: 'EUR', currencyDecimalPlaces: 2 }
    await seed(bus, [
      makeLine({ id: 'line-a', productId: 'product-a', variantId: 'variant-a', quantity: 2, unitPriceOverride: override }),
      makeLine({ id: 'line-b', productId: 'product-b', sortOrder: 1 }),
    ])

    const adds = execute.mock.calls.filter(([commandId]) => commandId === 'cart.lines.add').map(([, options]) => options.input)
    expect(adds).toHaveLength(2)
    expect(adds[0]).toEqual(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: 'cart-1',
      productId: 'product-a',
      variantId: 'variant-a',
      quantity: 2,
      addedByActorType: 'system',
      addedByActorId: null,
      metadata: { source: 'checkout_link_cart_template', checkoutLinkId: LINK_ID, templateLineId: 'line-a' },
    }))
    const first = adds[0].unitPriceOverride as { amount: { amount: { toFixed: (places: number) => string }; currency: { code: string } }; basis: string }
    expect(first.basis).toBe('gross')
    expect(first.amount.currency.code).toBe('EUR')
    expect(first.amount.amount.toFixed(2)).toBe('19.99')
    expect(adds[1]).toEqual(expect.objectContaining({ productId: 'product-b', variantId: null }))
    expect(adds[1]).not.toHaveProperty('unitPriceOverride')
  })

  it('stops with 422 link_unavailable and reports a line the cart rejects', async () => {
    const { bus, execute } = makeBus([{ status: 'added' }, { status: 'rejected', reason: 'product_unavailable' }])
    await expect(seed(bus, [makeLine({ id: 'line-a' }), makeLine({ id: 'line-b' }), makeLine({ id: 'line-c' })]))
      .rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'link_unavailable' }) })

    expect(execute.mock.calls.filter(([commandId]) => commandId === 'cart.lines.add')).toHaveLength(2)
    expect(mockReportError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      module: 'checkout',
      attributes: { linkId: LINK_ID, templateLineId: 'line-b', reason: 'product_unavailable' },
    }))
  })

  it('never returns the cart token', async () => {
    const { bus } = makeBus()
    const result = await seed(bus, [makeLine()])
    expect(result).toEqual({ cartId: 'cart-1' })
    expect(JSON.stringify(result)).not.toContain(CART_TOKEN)
  })

  it.each([
    ['10', '20'],
    ['20', '10'],
    ['10', null],
    [null, '10'],
  ])('refuses duplicate product/variant prices %p and %p before creating a cart', async (firstPrice, secondPrice) => {
    const { bus, execute } = makeBus()
    const override = (amount: string | null) => amount === null ? null : { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 }

    await expect(seed(bus, [
      makeLine({ id: 'line-a', unitPriceOverride: override(firstPrice) }),
      makeLine({ id: 'line-b', unitPriceOverride: override(secondPrice) }),
    ])).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'link_unavailable' }) })

    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['10', '10.0'],
    [null, null],
  ])('allows equal prices %p and %p to merge onto the same cart line', async (firstPrice, secondPrice) => {
    const { bus, execute } = makeBus([
      { status: 'added', line: { id: 'cart-line-1' } },
      { status: 'merged', line: { id: 'cart-line-1' } },
    ])
    const override = (amount: string | null) => amount === null ? null : { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 }

    await expect(seed(bus, [
      makeLine({ id: 'line-a', unitPriceOverride: override(firstPrice) }),
      makeLine({ id: 'line-b', unitPriceOverride: override(secondPrice) }),
    ])).resolves.toEqual({ cartId: 'cart-1' })

    expect(execute.mock.calls.filter(([commandId]) => commandId === 'cart.lines.add')).toHaveLength(2)
  })

  it.each([
    ['10', '20'],
    ['20', '10'],
    ['10', null],
    [null, '10'],
  ])('refuses conflicting prices %p and %p when an implicit variant merges with an explicit one', async (firstPrice, secondPrice) => {
    const { bus, execute } = makeBus([
      { status: 'added', line: { id: 'cart-line-1' } },
      { status: 'merged', line: { id: 'cart-line-1' } },
    ])
    const override = (amount: string | null) => amount === null ? null : { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 }

    await expect(seed(bus, [
      makeLine({ id: 'line-a', variantId: null, unitPriceOverride: override(firstPrice) }),
      makeLine({ id: 'line-b', variantId: 'default-variant', unitPriceOverride: override(secondPrice) }),
    ])).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'link_unavailable' }) })
    expect(execute.mock.calls.filter(([commandId]) => commandId === 'cart.create')).toHaveLength(1)
    expect(execute.mock.calls.filter(([commandId]) => commandId === 'cart.lines.add')).toHaveLength(2)
  })

  it('allows an implicit variant to merge with an explicit variant at the same fixed price', async () => {
    const { bus } = makeBus([
      { status: 'added', line: { id: 'cart-line-1' } },
      { status: 'merged', line: { id: 'cart-line-1' } },
    ])

    await expect(seed(bus, [
      makeLine({ id: 'line-a', variantId: null, unitPriceOverride: { amount: '10', currencyCode: 'EUR', currencyDecimalPlaces: 2 } }),
      makeLine({ id: 'line-b', variantId: 'default-variant', unitPriceOverride: { amount: '10.0', currencyCode: 'EUR', currencyDecimalPlaces: 2 } }),
    ])).resolves.toEqual({ cartId: 'cart-1' })
  })

  it.each([
    { status: 'merged' },
    { status: 'merged', line: { id: 'unknown-cart-line' } },
  ])('refuses a merge whose previous line price cannot be verified: %p', async (merged) => {
    const { bus } = makeBus([
      { status: 'added', line: { id: 'cart-line-1' } },
      merged,
    ])

    await expect(seed(bus, [makeLine({ id: 'line-a' }), makeLine({ id: 'line-b' })]))
      .rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'link_unavailable' }) })
  })
})

describe('resolveCheckoutLinkCartBuyer', () => {
  const request = () => new Request('https://shop.example.com/api/checkout/sessions', { headers: { 'accept-language': 'de-DE,de;q=0.9' } })

  it('passes the customerUserId of a customer session in the link scope', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'buyer-1', tenantId: TENANT_ID, orgId: ORG_ID })
    await expect(resolveCheckoutLinkCartBuyer(makeLink(), request())).resolves.toEqual(expect.objectContaining({ customerUserId: 'buyer-1' }))
  })

  it.each([
    ['no customer session', null],
    ['a session of another tenant', { sub: 'buyer-1', tenantId: 'tenant-2', orgId: ORG_ID }],
    ['a session of another organization', { sub: 'buyer-1', tenantId: TENANT_ID, orgId: 'org-2' }],
  ])('passes no identity for %s', async (_label, auth) => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(auth)
    await expect(resolveCheckoutLinkCartBuyer(makeLink(), request())).resolves.toEqual(expect.objectContaining({ customerUserId: null }))
  })

  it('takes the request locale, else en', async () => {
    expect((await resolveCheckoutLinkCartBuyer(makeLink(), request())).locale).toMatch(/^de/)
    expect((await resolveCheckoutLinkCartBuyer(makeLink(), null)).locale).toBe('en')
  })
})

describe('loadCheckoutLinkCartTemplate', () => {
  const em = {} as never

  it('reads the live lines of the link in its scope through findWithDecryption', async () => {
    const lines = [makeLine()]
    mockFindWithDecryption.mockResolvedValue(lines)
    await expect(loadCheckoutLinkCartTemplate(em, makeLink())).resolves.toBe(lines)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      CheckoutLinkCartTemplate,
      { linkId: LINK_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { orderBy: { sortOrder: 'ASC', id: 'ASC' } },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it.each([
    ['an empty template', []],
    ['lines in two currencies', [makeLine(), makeLine({ id: 'line-2', currencyCode: 'USD' })]],
  ])('refuses %s with 422 link_unavailable', async (_label, lines) => {
    mockFindWithDecryption.mockResolvedValue(lines)
    await expect(loadCheckoutLinkCartTemplate(em, makeLink()))
      .rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'link_unavailable' }) })
  })
})

describe('probeCheckoutLinkCapacity', () => {
  it('refuses a link at maxCompletions with 409 link_usage_limit_reached', () => {
    const link = makeLink({ maxCompletions: 3, completionCount: 2, activeReservationCount: 1 })
    expect(() => probeCheckoutLinkCapacity(link)).toThrow(expect.objectContaining({
      status: 409,
      body: expect.objectContaining({ code: 'link_usage_limit_reached' }),
    }))
  })

  it('allows a link one below maxCompletions and writes no counter', () => {
    const link = makeLink({ maxCompletions: 3, completionCount: 1, activeReservationCount: 1 })
    expect(() => probeCheckoutLinkCapacity(link)).not.toThrow()
    expect(link).toEqual(expect.objectContaining({ completionCount: 1, activeReservationCount: 1 }))
    expect(() => probeCheckoutLinkCapacity(makeLink({ maxCompletions: null, completionCount: 99 }))).not.toThrow()
  })

  it('exposes the same 409 for the submit-time reservation', () => {
    expect(checkoutLinkUsageLimitReachedError()).toMatchObject({ status: 409, body: { code: 'link_usage_limit_reached' } })
  })
})

describe('assertCheckoutLinkOpenable', () => {
  it.each([
    ['a pay_link link', { checkoutType: 'pay_link' as const }],
    ['an inactive link', { status: 'inactive' as const }],
    ['a draft link', { status: 'draft' as const }],
  ])('answers 404 for %s', (_label, overrides) => {
    expect(() => assertCheckoutLinkOpenable(makeLink(overrides), null)).toThrow(expect.objectContaining({ status: 404 }))
  })

  it('requires the password access cookie of this link', () => {
    const link = makeLink({ passwordHash: 'hash-1' })
    const valid = signCheckoutAccessToken(link.slug, { linkId: LINK_ID, sessionVersion: 'hash-1' })
    const forbidden = expect.objectContaining({ status: 403, body: expect.objectContaining({ code: 'link_password_required' }) })

    expect(() => assertCheckoutLinkOpenable(link, cookieRequest(null))).toThrow(forbidden)
    expect(() => assertCheckoutLinkOpenable(link, cookieRequest(signCheckoutAccessToken(link.slug, { linkId: 'link-2', sessionVersion: 'hash-1' })))).toThrow(forbidden)
    expect(() => assertCheckoutLinkOpenable(link, cookieRequest(valid))).not.toThrow()
    expect(() => assertCheckoutLinkOpenable(makeLink(), null)).not.toThrow()
  })
})
