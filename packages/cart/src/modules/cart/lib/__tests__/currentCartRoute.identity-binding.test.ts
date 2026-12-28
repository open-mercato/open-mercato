/** @jest-environment node */
// §8.4 (D-R5-21): an identified basket (`customerUserId` set) answers only to its own buyer's
// customer session on every `/current/*` route. `resolveCurrentCart` is the one seam every
// `/current/*` handler resolves its cart through, so these cases exercise it directly.
//
// X1: through Release 4 an anonymous request with an identified basket's token reached
// `cart.get`, whose trigger 2 rewrote `customerUserId` to whoever presented the token. The
// cases below assert that a refused request gets `null` (the unknown-token outcome) and that
// `commandBus.execute` (`cart.get`) never runs for it.

const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: jest.fn(() => false),
  isModuleEnabled: jest.fn(() => true),
}))

type FakeRow = Record<string, unknown>

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    return row[key] === value
  })
}

let seededCarts: FakeRow[] = []
const callOrder: string[] = []

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
  callOrder.push('peek')
  return seededCarts.find((row) => matchesWhere(row, where)) ?? null
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) =>
    mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { hashCartToken } from '../token'
import type { ResolvedCartRouteContext } from '../routeContext'
import { resolveCurrentCart } from '../currentCartRoute'

const TENANT_ID = 'tenant-cart-bind-1'
const ORG_ID = 'org-cart-bind-1'
const TOKEN = 'plain-cart-token'
const OWNER = 'customer-user-owner'

const mockedHasRegistry = hasEnabledModulesRegistry as jest.Mock
const mockedIsModuleEnabled = isModuleEnabled as jest.Mock

function makeRouteContext(overrides: Partial<ResolvedCartRouteContext> = {}): ResolvedCartRouteContext {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    storeId: 'store-1',
    channel: 'storefront',
    assortmentScope: null,
    buyerDigest: 'digest-1',
    customerId: null,
    customerIds: [],
    customerGroupIds: [],
    customerUserId: null,
    currencyCode: 'USD',
    locale: 'en-US',
    taxMode: 'gross',
    salesChannelId: 'sales-channel-1',
    priceKindId: null,
    ...overrides,
  }
}

function makeCartRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: 'cart-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: hashCartToken(TOKEN),
    kind: 'basket',
    customerUserId: null,
    ...overrides,
  }
}

function makeFakeCommandBus(): { bus: CommandBus; execute: jest.Mock } {
  const execute = jest.fn(async () => {
    callOrder.push('cart.get')
    return { result: { found: true, cart: { id: 'cart-1' }, priceChanges: [] } }
  })
  return { bus: { execute } as unknown as CommandBus, execute }
}

function makeCtx(request: Request | undefined): CommandRuntimeContext {
  return {
    container: {
      resolve: (token: string): unknown => {
        if (token === 'em') return { fork: () => ({}) }
        throw new Error(`Unexpected DI token: ${token}`)
      },
      register: jest.fn(),
    } as unknown as CommandRuntimeContext['container'],
    auth: null,
    selectedOrganizationId: null,
    organizationScope: null,
    organizationIds: null,
    request,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  seededCarts = []
  callOrder.length = 0
  mockedHasRegistry.mockReturnValue(false)
  mockedIsModuleEnabled.mockReturnValue(true)
})

describe('resolveCurrentCart — §8.4/D-R5-21 identity binding', () => {
  it('returns null for a token that resolves no cart, without calling the command bus', async () => {
    const { bus, execute } = makeFakeCommandBus()

    const result = await resolveCurrentCart(bus, makeCtx(new Request('https://example.com')), makeRouteContext(), TOKEN)

    expect(result).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps a guest basket (customerUserId null) token-only: no session is read and cart.get runs', async () => {
    seededCarts = [makeCartRow({ customerUserId: null })]
    const { bus, execute } = makeFakeCommandBus()

    const result = await resolveCurrentCart(bus, makeCtx(new Request('https://example.com')), makeRouteContext(), TOKEN)

    expect(result).not.toBeNull()
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('refuses an identified basket to a token-only anonymous request — same null as an unknown token, cart.get never runs (X1)', async () => {
    seededCarts = [makeCartRow({ customerUserId: OWNER })]
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)
    const { bus, execute } = makeFakeCommandBus()

    const result = await resolveCurrentCart(bus, makeCtx(new Request('https://example.com')), makeRouteContext(), TOKEN)

    expect(result).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses an identified basket to another customer\'s valid session', async () => {
    seededCarts = [makeCartRow({ customerUserId: OWNER })]
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'customer-user-someone-else', type: 'customer' })
    const { bus, execute } = makeFakeCommandBus()

    const result = await resolveCurrentCart(
      bus,
      makeCtx(new Request('https://example.com')),
      makeRouteContext({ customerUserId: 'customer-user-someone-else' }),
      TOKEN,
    )

    expect(result).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  it('resolves an identified basket for its own buyer\'s session', async () => {
    seededCarts = [makeCartRow({ customerUserId: OWNER })]
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: OWNER, type: 'customer' })
    const { bus, execute } = makeFakeCommandBus()

    const result = await resolveCurrentCart(bus, makeCtx(new Request('https://example.com')), makeRouteContext({ customerUserId: OWNER }), TOKEN)

    expect(result).not.toBeNull()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('refuses an identified basket when the command context carries no request', async () => {
    seededCarts = [makeCartRow({ customerUserId: OWNER })]
    const { bus, execute } = makeFakeCommandBus()

    const result = await resolveCurrentCart(bus, makeCtx(undefined), makeRouteContext(), TOKEN)

    expect(result).toBeNull()
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses an identified basket to a staff JWT, which is not a customer session', async () => {
    seededCarts = [makeCartRow({ customerUserId: OWNER })]
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)
    const { bus, execute } = makeFakeCommandBus()
    const request = new Request('https://example.com', { headers: { Authorization: 'Bearer staff-jwt' } })

    const result = await resolveCurrentCart(bus, makeCtx(request), makeRouteContext(), TOKEN)

    expect(result).toBeNull()
    expect(mockGetCustomerAuthFromRequest).toHaveBeenCalledWith(request)
    expect(execute).not.toHaveBeenCalled()
  })

  it('with customer_accounts disabled refuses an identified basket and leaves a guest basket unchanged', async () => {
    mockedHasRegistry.mockReturnValue(true)
    mockedIsModuleEnabled.mockReturnValue(false)
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: OWNER, type: 'customer' })

    seededCarts = [makeCartRow({ customerUserId: OWNER })]
    const identified = makeFakeCommandBus()
    const refused = await resolveCurrentCart(identified.bus, makeCtx(new Request('https://example.com')), makeRouteContext(), TOKEN)
    expect(refused).toBeNull()
    expect(identified.execute).not.toHaveBeenCalled()

    seededCarts = [makeCartRow({ customerUserId: null })]
    const guest = makeFakeCommandBus()
    const resolved = await resolveCurrentCart(guest.bus, makeCtx(new Request('https://example.com')), makeRouteContext(), TOKEN)
    expect(resolved).not.toBeNull()
    expect(guest.execute).toHaveBeenCalledTimes(1)
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })

  it('peeks the stored owner, scoped by tenant, organization and kind, before cart.get runs', async () => {
    seededCarts = [makeCartRow({ customerUserId: OWNER })]
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: OWNER, type: 'customer' })
    const { bus } = makeFakeCommandBus()

    await resolveCurrentCart(bus, makeCtx(new Request('https://example.com')), makeRouteContext({ customerUserId: OWNER }), TOKEN)

    expect(callOrder).toEqual(['peek', 'cart.get'])
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { tokenHash: hashCartToken(TOKEN), tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'basket' },
      { fields: ['id', 'customerUserId'] },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })
})
