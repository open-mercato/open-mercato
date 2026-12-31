const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

const mockHasEnabledModulesRegistry = jest.fn(() => false)
const mockIsModuleEnabled = jest.fn(() => true)
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => mockHasEnabledModulesRegistry(),
  isModuleEnabled: (id: string) => mockIsModuleEnabled(id),
}))

import {
  assertCartCheckoutViewAvailable,
  canBuyerAccessCart,
  readCartCheckoutView,
  readCheckoutCartRef,
  type CartCheckoutView,
} from '../cartCheckoutView'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

function containerWith(registrations: Record<string, unknown>) {
  return {
    resolve: jest.fn((name: string) => registrations[name]),
  }
}

function view(overrides: Partial<CartCheckoutView> = {}): CartCheckoutView {
  return {
    status: 'active',
    checkoutSessionId: null,
    checkoutAttempt: null,
    lockExpiresAt: null,
    channel: 'api',
    storeId: null,
    salesChannelId: 'channel-1',
    currencyCode: 'EUR',
    locale: 'en',
    customerId: null,
    customerUserId: null,
    companyId: null,
    approvalId: null,
    updatedAt: '2026-12-14T10:00:00.000Z',
    totals: { grandTotalGross: '10.00' },
    ...overrides,
  }
}

describe('cart checkout view reader', () => {
  it.each([
    ['the cart module is absent', {}],
    ['cartService has no getCheckoutView yet', { cartService: { lock: jest.fn() } }],
  ])('answers 503 checkout_sessions_unavailable when %s', async (_label, registrations) => {
    const container = containerWith(registrations)
    const expected = expect.objectContaining({
      status: 503,
      body: expect.objectContaining({ code: 'checkout_sessions_unavailable' }),
    })

    expect(() => assertCartCheckoutViewAvailable(container)).toThrow(expected)
    await expect(readCartCheckoutView(container, { cartId: 'cart-1', ...scope })).rejects.toEqual(expected)
  })

  it.each([
    ['the sales module is absent', {}],
    ['salesDocumentLookupService has no findDocumentByCreationKey', { salesDocumentLookupService: { resolveOrderStatusEntryId: jest.fn() } }],
  ])('answers 503 checkout_sessions_unavailable when %s (§3.4)', (_label, registrations) => {
    const container = containerWith({ cartService: { getCheckoutView: jest.fn() }, ...registrations })
    expect(() => assertCartCheckoutViewAvailable(container)).toThrow(expect.objectContaining({
      status: 503,
      body: expect.objectContaining({ code: 'checkout_sessions_unavailable' }),
    }))
  })

  it('passes with cart and sales present', () => {
    const container = containerWith({
      cartService: { getCheckoutView: jest.fn() },
      salesDocumentLookupService: { findDocumentByCreationKey: jest.fn() },
    })
    expect(() => assertCartCheckoutViewAvailable(container)).not.toThrow()
  })

  it('reads the scoped view through the cart service and keeps its receiver', async () => {
    class FakeCartService {
      readonly views = new Map([['cart-1', view()]])
      async getCheckoutView(input: { cartId: string; tenantId: string; organizationId: string }) {
        return this.views.get(input.cartId) ?? null
      }
    }
    const cartService = new FakeCartService()
    const spy = jest.spyOn(cartService, 'getCheckoutView')
    const container = containerWith({ cartService })

    await expect(readCartCheckoutView(container, { cartId: 'cart-1', ...scope })).resolves.toEqual(view())
    await expect(readCartCheckoutView(container, { cartId: 'cart-2', ...scope })).resolves.toBeNull()
    expect(spy).toHaveBeenCalledWith({ cartId: 'cart-1', ...scope })
    expect(container.resolve).toHaveBeenCalledWith('cartService', { allowUnregistered: true })
  })
})

describe('canBuyerAccessCart', () => {
  const request = new Request('https://shop.example.com/api/checkout/sessions')

  beforeEach(() => {
    mockGetCustomerAuthFromRequest.mockReset()
    mockHasEnabledModulesRegistry.mockReturnValue(false)
    mockIsModuleEnabled.mockReturnValue(true)
  })

  it('lets anyone holding the cart reach a guest cart', async () => {
    await expect(canBuyerAccessCart(view(), scope, null)).resolves.toBe(true)
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })

  it('requires the identified buyer in the cart tenant and organization', async () => {
    const identified = view({ customerUserId: 'buyer-1' })

    await expect(canBuyerAccessCart(identified, scope, null)).resolves.toBe(false)

    mockGetCustomerAuthFromRequest.mockResolvedValueOnce(null)
    await expect(canBuyerAccessCart(identified, scope, request)).resolves.toBe(false)

    mockGetCustomerAuthFromRequest.mockResolvedValueOnce({ sub: 'buyer-2', tenantId: 'tenant-1', orgId: 'org-1' })
    await expect(canBuyerAccessCart(identified, scope, request)).resolves.toBe(false)

    mockGetCustomerAuthFromRequest.mockResolvedValueOnce({ sub: 'buyer-1', tenantId: 'tenant-2', orgId: 'org-1' })
    await expect(canBuyerAccessCart(identified, scope, request)).resolves.toBe(false)

    mockGetCustomerAuthFromRequest.mockResolvedValueOnce({ sub: 'buyer-1', tenantId: 'tenant-1', orgId: 'org-2' })
    await expect(canBuyerAccessCart(identified, scope, request)).resolves.toBe(false)

    mockGetCustomerAuthFromRequest.mockResolvedValueOnce({ sub: 'buyer-1', tenantId: 'tenant-1', orgId: 'org-1' })
    await expect(canBuyerAccessCart(identified, scope, request)).resolves.toBe(true)
    expect(mockGetCustomerAuthFromRequest).toHaveBeenLastCalledWith(request)
  })

  it('refuses an identified cart when customer accounts are disabled', async () => {
    mockHasEnabledModulesRegistry.mockReturnValue(true)
    mockIsModuleEnabled.mockReturnValue(false)

    await expect(canBuyerAccessCart(view({ customerUserId: 'buyer-1' }), scope, request)).resolves.toBe(false)
    expect(mockIsModuleEnabled).toHaveBeenCalledWith('customer_accounts')
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })
})

describe('readCheckoutCartRef', () => {
  it.each([
    ['the cart module is absent', {}],
    ['cartService has no resolveCheckoutCartByToken', { cartService: { getCheckoutView: jest.fn() } }],
  ])('answers 503 checkout_sessions_unavailable when %s', async (_label, registrations) => {
    await expect(readCheckoutCartRef(containerWith(registrations), 'cart-token')).rejects.toMatchObject({
      status: 503,
      body: expect.objectContaining({ code: 'checkout_sessions_unavailable' }),
    })
  })

  it('returns the cart ref the token names, or null for an unknown token', async () => {
    const ref = { cartId: 'cart-1', tenantId: 'tenant-1', organizationId: 'org-1' }
    const resolveCheckoutCartByToken = jest.fn(async ({ token }: { token: string }) => (token === 'known' ? ref : null))
    const container = containerWith({ cartService: { resolveCheckoutCartByToken } })
    await expect(readCheckoutCartRef(container, 'known')).resolves.toEqual(ref)
    await expect(readCheckoutCartRef(container, 'unknown')).resolves.toBeNull()
    expect(resolveCheckoutCartByToken).toHaveBeenCalledWith({ token: 'known' })
  })
})
