/** @jest-environment node */
const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => false,
  isModuleEnabled: () => true,
}))

type FakeRow = Record<string, unknown>

let seededSessions: FakeRow[] = []
const callOrder: string[] = []

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'deletedAt' && value === null) return row.deletedAt == null
    return row[key] === value
  })
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
  callOrder.push('decrypt')
  return seededSessions.find((row) => matchesWhere(row, where)) ?? null
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) =>
    mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

import { hashCheckoutSessionToken } from '../sessionToken'
import {
  CHECKOUT_SESSION_TOKEN_HEADER,
  readCheckoutSessionToken,
  resolveCurrentSession,
} from '../currentSessionRoute'

const TENANT_ID = 'tenant-session-bind-1'
const ORG_ID = 'org-session-bind-1'
const OTHER_TENANT_ID = 'tenant-session-bind-2'
const CART_ID = 'cart-1'
const TOKEN = 'plain-session-token'
const BUYER = 'customer-user-1'

const peekFields: unknown[] = []

function makeEm() {
  const em = {
    findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>, options?: { fields?: string[] }) => {
      callOrder.push('peek')
      peekFields.push(options?.fields)
      const row = seededSessions.find((entry) => matchesWhere(entry, where))
      if (!row) return null
      return { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId, cartId: row.cartId }
    }),
    fork: jest.fn(() => em),
  }
  return em
}

type ViewOverrides = { customerUserId?: string | null }

function containerWith(options: { view?: ViewOverrides | null; cartService?: unknown; storeContextService?: unknown }) {
  const em = makeEm()
  const getCheckoutView = jest.fn(async () => {
    callOrder.push('cart')
    if (options.view === null) return null
    return {
      status: 'active',
      checkoutSessionId: null,
      checkoutAttempt: null,
      lockExpiresAt: null,
      channel: 'storefront',
      storeId: null,
      salesChannelId: null,
      currencyCode: 'EUR',
      locale: 'en',
      customerId: null,
      customerUserId: options.view?.customerUserId ?? null,
      companyId: null,
      approvalId: null,
      updatedAt: '2026-12-18T10:00:00.000Z',
      totals: {},
    }
  })
  const cartService = options.cartService === undefined ? { getCheckoutView } : options.cartService
  const registrations: Record<string, unknown> = { em, cartService, storeContextService: options.storeContextService, salesDocumentLookupService: { findDocumentByCreationKey: jest.fn(async () => null) } }
  return {
    em,
    getCheckoutView,
    container: { resolve: jest.fn((name: string) => registrations[name]) },
  }
}

function makeSessionRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: 'session-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: hashCheckoutSessionToken(TOKEN),
    cartId: CART_ID,
    customerUserId: null,
    status: 'open',
    deletedAt: null,
    ...overrides,
  }
}

const request = () => new Request('https://shop.example.com/api/checkout/sessions/current')

async function expectUniformNotFound(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({ status: 404, body: { code: 'not_found' } })
}

beforeEach(() => {
  jest.clearAllMocks()
  seededSessions = [makeSessionRow()]
  callOrder.length = 0
  peekFields.length = 0
  mockGetCustomerAuthFromRequest.mockResolvedValue(null)
})

describe('readCheckoutSessionToken', () => {
  it('reads the trimmed header only', () => {
    const headers = { [CHECKOUT_SESSION_TOKEN_HEADER]: `  ${TOKEN}  ` }
    expect(readCheckoutSessionToken(new Request('https://example.com', { headers }))).toBe(TOKEN)
    expect(readCheckoutSessionToken(new Request(`https://example.com/?token=${TOKEN}`))).toBeNull()
    expect(readCheckoutSessionToken(new Request('https://example.com', { headers: { [CHECKOUT_SESSION_TOKEN_HEADER]: '  ' } }))).toBeNull()
    expect(readCheckoutSessionToken(new Request('https://example.com', { headers: { [CHECKOUT_SESSION_TOKEN_HEADER]: 'x'.repeat(513) } }))).toBeNull()
  })
})

describe('resolveCurrentSession — live-cart buyer binding (D-R5-33)', () => {
  it('resolves a guest cart session with the token only', async () => {
    const { container } = containerWith({ view: { customerUserId: null } })
    const resolved = await resolveCurrentSession(container, request(), TOKEN)
    expect(resolved.session.id).toBe('session-1')
    expect(resolved.scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(callOrder).toEqual(['peek', 'cart', 'decrypt'])
    expect(peekFields[0]).toEqual(['id', 'tenantId', 'organizationId', 'cartId'])
  })

  it('resolves an identified cart with the matching customer session', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: BUYER, tenantId: TENANT_ID, orgId: ORG_ID })
    const { container } = containerWith({ view: { customerUserId: BUYER } })
    const resolved = await resolveCurrentSession(container, request(), TOKEN)
    expect(resolved.session.id).toBe('session-1')
  })

  it.each([
    ['no customer session', null],
    ['another buyer', { sub: 'customer-user-2', tenantId: TENANT_ID, orgId: ORG_ID }],
    ['the buyer in another organization', { sub: BUYER, tenantId: TENANT_ID, orgId: 'org-other' }],
  ])('answers the uniform 404 with %s, before any decrypted read', async (_label, auth) => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(auth)
    const { container } = containerWith({ view: { customerUserId: BUYER } })
    await expectUniformNotFound(resolveCurrentSession(container, request(), TOKEN))
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('treats a staff JWT as no customer session', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)
    const { container } = containerWith({ view: { customerUserId: BUYER } })
    const staffRequest = new Request('https://example.com', { headers: { authorization: 'Bearer staff-jwt' } })
    await expectUniformNotFound(resolveCurrentSession(container, staffRequest, TOKEN))
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('binds a guest-created session to the buyer who claimed the cart afterwards', async () => {
    seededSessions = [makeSessionRow({ customerUserId: null })]
    const { container } = containerWith({ view: { customerUserId: BUYER } })
    await expectUniformNotFound(resolveCurrentSession(container, request(), TOKEN))

    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: BUYER, tenantId: TENANT_ID, orgId: ORG_ID })
    const resolved = await resolveCurrentSession(container, request(), TOKEN)
    expect(resolved.session.id).toBe('session-1')
  })

  it('answers the uniform 404 for an unknown token without reading the cart', async () => {
    const { container, getCheckoutView } = containerWith({ view: {} })
    await expectUniformNotFound(resolveCurrentSession(container, request(), 'unknown-token'))
    expect(getCheckoutView).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('answers the uniform 404 when the cart no longer resolves in the session scope', async () => {
    const { container } = containerWith({ view: null })
    await expectUniformNotFound(resolveCurrentSession(container, request(), TOKEN))
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('reads the cart and the session in the session own tenant only', async () => {
    seededSessions = [makeSessionRow({ tenantId: OTHER_TENANT_ID })]
    const { container, getCheckoutView } = containerWith({ view: {} })
    const resolved = await resolveCurrentSession(container, request(), TOKEN)
    expect(getCheckoutView).toHaveBeenCalledWith({ cartId: CART_ID, tenantId: OTHER_TENANT_ID, organizationId: ORG_ID })
    expect(resolved.scope.tenantId).toBe(OTHER_TENANT_ID)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: 'session-1', tenantId: OTHER_TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      undefined,
      { tenantId: OTHER_TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('answers 503 checkout_sessions_unavailable without cartService or getCheckoutView', async () => {
    for (const cartService of [null, { resolveCheckoutCartByToken: jest.fn() }]) {
      const { container } = containerWith({ view: {}, cartService })
      await expect(resolveCurrentSession(container, request(), TOKEN)).rejects.toMatchObject({
        status: 503,
        body: { code: 'checkout_sessions_unavailable' },
      })
    }
  })

  it('answers the uniform 404 on a storefront host of another tenant or organization, before the cart read', async () => {
    for (const storeScope of [{ tenantId: OTHER_TENANT_ID, organizationId: ORG_ID }, { tenantId: TENANT_ID, organizationId: 'org-other' }]) {
      const storeContextService = { resolve: jest.fn(async () => ({ store: { id: 'store-1' }, channel: null, ...storeScope })) }
      const { container, getCheckoutView } = containerWith({ view: {}, storeContextService })
      await expectUniformNotFound(resolveCurrentSession(container, request(), TOKEN))
      expect(getCheckoutView).not.toHaveBeenCalled()
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    }
  })

  it('accepts the session own store host and a host no store answers for', async () => {
    const ownStore = { resolve: jest.fn(async () => ({ store: { id: 'store-1' }, channel: null, tenantId: TENANT_ID, organizationId: ORG_ID })) }
    await expect(resolveCurrentSession(containerWith({ view: {}, storeContextService: ownStore }).container, request(), TOKEN))
      .resolves.toEqual(expect.objectContaining({ scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }))
    const refused = { resolve: jest.fn(async () => { throw Object.assign(new Error('store_not_found'), { status: 404 }) }) }
    await expect(resolveCurrentSession(containerWith({ view: {}, storeContextService: refused }).container, request(), TOKEN))
      .resolves.toEqual(expect.objectContaining({ scope: { tenantId: TENANT_ID, organizationId: ORG_ID } }))
  })

  it('returns the store context the request host resolved, read once, and null for a host no store answers for', async () => {
    const settings = { shipping: { flatRate: { amount: '9.99', currencyCode: 'EUR' } } }
    const ownStore = { resolve: jest.fn(async () => ({ store: { id: 'store-1', settings }, channel: null, tenantId: TENANT_ID, organizationId: ORG_ID })) }
    const resolved = await resolveCurrentSession(containerWith({ view: {}, storeContextService: ownStore }).container, request(), TOKEN)
    expect(resolved.storeContext).toEqual(expect.objectContaining({ store: { id: 'store-1', settings }, tenantId: TENANT_ID, organizationId: ORG_ID }))
    expect(ownStore.resolve).toHaveBeenCalledTimes(1)
    const withoutStore = await resolveCurrentSession(containerWith({ view: {} }).container, request(), TOKEN)
    expect(withoutStore.storeContext).toBeNull()
  })

  it('answers 503 when the store context fails server-side', async () => {
    const broken = { resolve: jest.fn(async () => { throw Object.assign(new Error('store_misconfigured'), { status: 503 }) }) }
    await expect(resolveCurrentSession(containerWith({ view: {}, storeContextService: broken }).container, request(), TOKEN))
      .rejects.toMatchObject({ status: 503, body: { code: 'checkout_sessions_unavailable' } })
  })
})
