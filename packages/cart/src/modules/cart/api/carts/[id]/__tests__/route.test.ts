/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const CART_ID = '44444444-4444-4444-8444-444444444444'
const TARGET_CART_ID = '55555555-5555-4555-8555-555555555555'

type Row = Record<string, unknown>

class FakeCustomerEntity {}

let seededCart: Row | null = null
let seededMergeLogs: Row[] = []
let seededCustomer: Row | null = null
let customerEntityRegistered = true
let proposalsViewGranted = false

function makeCartRow(overrides: Row = {}): Row {
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    kind: 'basket',
    status: 'active',
    channel: 'storefront',
    storeId: null,
    customerId: null,
    customerUserId: null,
    email: 'buyer@example.com',
    note: 'a private note',
    proposedToCartId: null,
    approvalId: null,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Row) => {
  if (entity === FakeCustomerEntity) {
    if (!seededCustomer) return null
    if (where.id !== seededCustomer.id || where.tenantId !== seededCustomer.tenantId || where.organizationId !== seededCustomer.organizationId) return null
    return seededCustomer
  }
  if (!seededCart) return null
  if (where.id !== seededCart.id || where.tenantId !== seededCart.tenantId) return null
  const orgFilter = where.organizationId as { $in: string[] } | undefined
  if (orgFilter && !orgFilter.$in.includes(seededCart.organizationId as string)) return null
  if (where.kind && where.kind !== seededCart.kind) return null
  return seededCart
})

const mockFindWithDecryption = jest.fn(async () => seededMergeLogs)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Row])),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [])),
}))

const fakeEm: Row = {}
fakeEm.fork = jest.fn(() => fakeEm)
const mockUserHasAllFeatures = jest.fn(async () => proposalsViewGranted)
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return fakeEm
    if (name === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
    if (name === 'CustomerEntity') return customerEntityRegistered ? FakeCustomerEntity : undefined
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

const mockResolveOrganizationScope = jest.fn(async () => mockOrgScope)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockResolveOrganizationScope(),
}))

let envelopeApproval: Row | null = null
let envelopeApprovalRequest: Row | null = null

const mockBuildCartResponseEnvelope = jest.fn(async (_params: Row) => ({
  cart: {
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    status: 'active',
    lines: [
      {
        id: 'line-1',
        addedByActorType: 'system',
        addedByActorId: null,
        unitPriceOverride: { amount: '49.90', currencyCode: 'EUR', basis: 'gross' },
      },
    ],
    totals: {},
    requiresApproval: false,
    approval: envelopeApproval,
    approvalRequest: envelopeApprovalRequest,
  },
  warnings: [{ code: 'out_of_stock', lineId: 'line-1', message: 'This line is out of stock' }],
}))

jest.mock('../../../../lib/cartView', () => ({
  buildCartResponseEnvelope: (params: Row) => mockBuildCartResponseEnvelope(params),
}))

import { GET } from '../route'

describe('GET /api/cart/carts/:id', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    seededCart = makeCartRow()
    seededMergeLogs = []
    seededCustomer = null
    customerEntityRegistered = true
    proposalsViewGranted = false
    envelopeApproval = null
    envelopeApprovalRequest = null
    mockAuth = { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_ID }
    mockOrgScope = { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }
  })

  function callGet(id: string = CART_ID) {
    return GET(new Request(`http://localhost/api/cart/carts/${id}`), { params: Promise.resolve({ id }) })
  }

  it('answers 401 when unauthenticated', async () => {
    mockAuth = null
    expect((await callGet()).status).toBe(401)
  })

  it('answers 404 for a malformed or unknown id', async () => {
    expect((await callGet('not-a-uuid')).status).toBe(404)
    seededCart = null
    expect((await callGet()).status).toBe(404)
  })

  it("answers 404 for another organization's cart", async () => {
    mockOrgScope = { selectedId: OTHER_ORG_ID, filterIds: [OTHER_ORG_ID], allowedIds: [OTHER_ORG_ID], tenantId: TENANT_ID }
    expect((await callGet()).status).toBe(404)
    expect(mockBuildCartResponseEnvelope).not.toHaveBeenCalled()
  })

  it('fails closed when the organization scope cannot be resolved', async () => {
    mockAuth = { sub: 'staff-1', tenantId: TENANT_ID, orgId: null }
    mockResolveOrganizationScope.mockRejectedValueOnce(new Error('[internal] scope lookup failed'))
    const response = await callGet()
    expect(response.status).toBe(500)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it("answers 404 for another tenant's cart", async () => {
    seededCart = makeCartRow({ tenantId: 'some-other-tenant' })
    expect((await callGet()).status).toBe(404)
  })

  it('returns the §10.1 view with the admin-only fields, decrypted email and note, and approval null', async () => {
    seededCart = makeCartRow({ storeId: 'store-1', customerUserId: 'customer-user-1' })
    const response = await callGet()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.cart).toMatchObject({
      id: CART_ID,
      kind: 'basket',
      channel: 'storefront',
      storeId: 'store-1',
      customerUserId: 'customer-user-1',
      email: 'buyer@example.com',
      note: 'a private note',
      proposedToCartId: null,
    })
    expect(body.cart).not.toHaveProperty('token')
    expect(body.approval).toBeNull()
    expect(body.warnings).toEqual([{ code: 'out_of_stock', lineId: 'line-1', message: 'This line is out of stock' }])
    expect(body.cart.lines[0]).toMatchObject({
      addedByActorType: 'system',
      addedByActorId: null,
      unitPriceOverride: { amount: '49.90', currencyCode: 'EUR', basis: 'gross' },
    })
    expect(mockBuildCartResponseEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ cartId: CART_ID, kind: 'basket', includeAdminLineFields: true, tenantId: TENANT_ID, organizationId: ORG_ID }),
    )
  })

  it('returns the live approval of the envelope at the top level and in the cart view (§9a.4)', async () => {
    seededCart = makeCartRow({ approvalId: 'approval-1', awaitingApprovalSince: new Date('2026-01-02T00:00:00.000Z') })
    envelopeApproval = { id: 'approval-1', status: 'pending', amountGross: '120.00', currencyCode: 'EUR', qualifies: false }
    envelopeApprovalRequest = { requestable: true, notRequestableReason: null }
    const body = await (await callGet()).json()
    expect(body.approval).toEqual(envelopeApproval)
    expect(body.cart.approval).toEqual(envelopeApproval)
    expect(body.cart.approvalRequest).toEqual(envelopeApprovalRequest)
  })

  it.each([
    ['the approval service is absent'],
    ['the approval belongs to another subject'],
  ])('returns approval null when %s, as the envelope reads it', async () => {
    seededCart = makeCartRow({ approvalId: 'approval-1' })
    envelopeApproval = null
    const response = await callGet()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.approval).toBeNull()
    expect(body.cart.approval).toBeNull()
  })

  it('answers 403 for a proposal without cart.proposals.view', async () => {
    seededCart = makeCartRow({ kind: 'proposal', proposedToCartId: TARGET_CART_ID })
    const response = await callGet()
    expect(response.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith('staff-1', ['cart.proposals.view'], { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(mockBuildCartResponseEnvelope).not.toHaveBeenCalled()
  })

  it('serves a proposal with cart.proposals.view', async () => {
    proposalsViewGranted = true
    seededCart = makeCartRow({ kind: 'proposal', proposedToCartId: TARGET_CART_ID })
    const response = await callGet()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.cart).toMatchObject({ kind: 'proposal', proposedToCartId: TARGET_CART_ID })
    expect(mockBuildCartResponseEnvelope).toHaveBeenCalledWith(expect.objectContaining({ kind: 'proposal' }))
  })

  it('checks cart.proposals.view against the cart organization under All-organizations scope', async () => {
    mockAuth = { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_ID }
    mockOrgScope = { selectedId: null, filterIds: [ORG_ID, OTHER_ORG_ID], allowedIds: [ORG_ID, OTHER_ORG_ID], tenantId: TENANT_ID }
    mockUserHasAllFeatures.mockImplementation(async (_sub: unknown, _features: unknown, opts: { organizationId?: string | null }) =>
      opts?.organizationId === ORG_ID,
    )

    seededCart = makeCartRow({ kind: 'proposal', organizationId: OTHER_ORG_ID, proposedToCartId: TARGET_CART_ID })
    const denied = await callGet()
    expect(denied.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith('staff-1', ['cart.proposals.view'], {
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
    })

    seededCart = makeCartRow({ kind: 'proposal', organizationId: ORG_ID, proposedToCartId: TARGET_CART_ID })
    const allowed = await callGet()
    expect(allowed.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith('staff-1', ['cart.proposals.view'], {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('answers 404 when organization scope is explicitly empty instead of falling back to auth.orgId', async () => {
    mockAuth = { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_ID }
    mockOrgScope = { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID }
    seededCart = makeCartRow({ organizationId: ORG_ID })
    expect((await callGet()).status).toBe(404)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it("decrypts customerName in the cart's own organization through the DI-registered CustomerEntity", async () => {
    seededCart = makeCartRow({ customerId: 'customer-1' })
    seededCustomer = { id: 'customer-1', tenantId: TENANT_ID, organizationId: ORG_ID, displayName: 'Alice Buyer' }
    expect((await (await callGet()).json()).cart.customerName).toBe('Alice Buyer')

    seededCustomer = { id: 'customer-1', tenantId: TENANT_ID, organizationId: OTHER_ORG_ID, displayName: 'Someone Else' }
    expect((await (await callGet()).json()).cart.customerName).toBeNull()
  })

  it('answers customerName null when CustomerEntity is not registered', async () => {
    customerEntityRegistered = false
    seededCart = makeCartRow({ customerId: 'customer-1' })
    seededCustomer = { id: 'customer-1', tenantId: TENANT_ID, organizationId: ORG_ID, displayName: 'Alice Buyer' }
    const body = await (await callGet()).json()
    expect(body.cart.customerName).toBeNull()
  })

  it('maps merge-log rows where the cart is source or target', async () => {
    seededMergeLogs = [
      { id: 'merge-1', strategy: 'sum', createdAt: new Date('2026-01-02T00:00:00.000Z'), mergedByActorType: 'buyer', proposalCartId: null, sourceSnapshot: {} },
    ]
    const body = await (await callGet()).json()
    expect(body.mergeLogEntries).toEqual([
      { id: 'merge-1', strategy: 'sum', createdAt: '2026-01-02T00:00:00.000Z', mergedByActorType: 'buyer', proposalCartId: null },
    ])
    const [, , where, , scope] = mockFindWithDecryption.mock.calls[0] as unknown as [unknown, unknown, Row, unknown, Row]
    expect(where).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, $or: [{ sourceCartId: CART_ID }, { targetCartId: CART_ID }] })
    expect(scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
  })
})
