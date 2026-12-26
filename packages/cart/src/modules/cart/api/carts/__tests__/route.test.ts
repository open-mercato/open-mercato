/** @jest-environment node */
jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: { metadata?: unknown }) => ({ opts, metadata: opts.metadata, GET: jest.fn() })),
}))

const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CART_ADMIN_LIST_FIELDS, cartAdminListCrud, cartAdminListQuerySchema, metadata, toCartAdminListRow } from '../route'
import { CartLine } from '../../../data/entities'

type CartAdminListOpts = {
  list: {
    buildFilters: (query: Record<string, unknown>, ctx: unknown) => Record<string, unknown>
    transformItem: (item: unknown) => Record<string, unknown>
  }
  hooks: {
    beforeList: (query: Record<string, unknown>, ctx: unknown) => Promise<void>
    afterList: (res: unknown, ctx: unknown) => Promise<void>
  }
}

const opts = (cartAdminListCrud as unknown as { opts: CartAdminListOpts }).opts

class FakeCustomerEntity {}

const PROPOSED_TO = '33333333-3333-4333-8333-333333333333'

function makeCtx(options: { customerEntity?: boolean; granted?: boolean; tenantId?: string | null } = {}) {
  const em = { fork: jest.fn() }
  em.fork.mockReturnValue(em)
  const userHasAllFeatures = jest.fn(async () => options.granted ?? false)
  const registry: Record<string, unknown> = { em, rbacService: { userHasAllFeatures } }
  if (options.customerEntity !== false) registry.CustomerEntity = FakeCustomerEntity
  return {
    ctx: {
      container: { resolve: (name: string) => registry[name] },
      auth: { sub: 'user-1', tenantId: options.tenantId === undefined ? 'tenant-1' : options.tenantId, orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationIds: ['org-1'],
      organizationScope: null,
    },
    userHasAllFeatures,
  }
}

async function listFilters(query: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { ctx } = makeCtx({ granted: true })
  await opts.hooks.beforeList(query, ctx)
  return opts.list.buildFilters(query, ctx)
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

beforeEach(() => {
  mockFindWithDecryption.mockReset()
  mockFindWithDecryption.mockResolvedValue([])
})

describe('cart admin list — metadata and fields', () => {
  it('exports metadata with GET gated on cart.carts.view', () => {
    expect((metadata as { GET: { requireFeatures: string[] } }).GET.requireFeatures).toEqual(['cart.carts.view'])
  })

  it('never reads token_hash, and reads awaiting_approval_since (CA7)', () => {
    expect(CART_ADMIN_LIST_FIELDS).not.toContain('token_hash')
    expect(CART_ADMIN_LIST_FIELDS).toContain('awaiting_approval_since')
    expect(CART_ADMIN_LIST_FIELDS).toContain('grand_total_gross_amount')
  })
})

describe('cart admin list — query schema', () => {
  it('defaults kind to basket', () => {
    expect(cartAdminListQuerySchema.parse({}).kind).toBe('basket')
  })

  it('accepts kind=proposal with proposedToCartId', () => {
    expect(cartAdminListQuerySchema.safeParse({ kind: 'proposal', proposedToCartId: PROPOSED_TO }).success).toBe(true)
  })

  it('rejects proposedToCartId without kind=proposal', () => {
    expect(cartAdminListQuerySchema.safeParse({ proposedToCartId: PROPOSED_TO }).success).toBe(false)
    expect(cartAdminListQuerySchema.safeParse({ kind: 'basket', proposedToCartId: PROPOSED_TO }).success).toBe(false)
  })

  it('rejects a pageSize above 100 and an unknown kind or sort field', () => {
    expect(cartAdminListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false)
    expect(cartAdminListQuerySchema.safeParse({ pageSize: '100' }).success).toBe(true)
    expect(cartAdminListQuerySchema.safeParse({ kind: 'other' }).success).toBe(false)
    expect(cartAdminListQuerySchema.safeParse({ sortField: 'email' }).success).toBe(false)
  })
})

describe('cart admin list — buildFilters', () => {
  it('filters the kind and narrows by every supplied filter', async () => {
    const filters = await listFilters(
      cartAdminListQuerySchema.parse({
        status: 'active',
        channel: 'storefront',
        storeId: '11111111-1111-4111-8111-111111111111',
        customerId: '22222222-2222-4222-8222-222222222222',
        requiresApproval: 'true',
        lastActivityFrom: '2026-01-01T00:00:00Z',
        lastActivityTo: '2026-01-31T00:00:00Z',
      }),
    )
    expect(filters).toEqual({
      kind: { $eq: 'basket' },
      status: { $eq: 'active' },
      channel: { $eq: 'storefront' },
      store_id: { $eq: '11111111-1111-4111-8111-111111111111' },
      customer_id: { $eq: '22222222-2222-4222-8222-222222222222' },
      requires_approval: { $eq: true },
      last_activity_at: { $gte: '2026-01-01T00:00:00Z', $lte: '2026-01-31T00:00:00Z' },
    })
  })

  it('filters on awaiting_approval_since being set or not (awaitingApproval)', async () => {
    expect(await listFilters(cartAdminListQuerySchema.parse({ awaitingApproval: 'true' }))).toEqual({
      kind: { $eq: 'basket' },
      awaiting_approval_since: { $ne: null },
    })
    expect(await listFilters(cartAdminListQuerySchema.parse({ awaitingApproval: 'false' }))).toEqual({
      kind: { $eq: 'basket' },
      awaiting_approval_since: { $eq: null },
    })
    expect(cartAdminListQuerySchema.safeParse({ awaitingApproval: 'yes' }).success).toBe(false)
  })

  it('omits every optional filter when none is named', async () => {
    expect(await listFilters(cartAdminListQuerySchema.parse({}))).toEqual({ kind: { $eq: 'basket' } })
  })

  it('filters proposals by their target basket', async () => {
    expect(await listFilters(cartAdminListQuerySchema.parse({ kind: 'proposal', proposedToCartId: PROPOSED_TO }))).toEqual({
      kind: { $eq: 'proposal' },
      proposed_to_cart_id: { $eq: PROPOSED_TO },
    })
  })

  it.each(['basket', 'proposal'])('keeps the authorized %s kind when a full export drops the query filters', async (kind) => {
    const { ctx } = makeCtx({ granted: true })
    await opts.hooks.beforeList(cartAdminListQuerySchema.parse({ kind }), ctx)

    expect(opts.list.buildFilters({}, ctx)).toEqual({ kind: { $eq: kind } })
  })

  it('lists baskets only when no kind was authorized', () => {
    expect(opts.list.buildFilters({ kind: 'proposal' }, makeCtx().ctx)).toEqual({ kind: { $eq: 'basket' } })
  })
})

describe('cart admin list — kind=proposal needs cart.proposals.view (D-R5-CA4)', () => {
  it('answers 403 without the feature', async () => {
    const { ctx, userHasAllFeatures } = makeCtx({ granted: false })
    const error = await capture(opts.hooks.beforeList(cartAdminListQuerySchema.parse({ kind: 'proposal' }), ctx))
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['cart.proposals.view'], { tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('lets a caller holding the feature through', async () => {
    const { ctx } = makeCtx({ granted: true })
    await expect(opts.hooks.beforeList(cartAdminListQuerySchema.parse({ kind: 'proposal' }), ctx)).resolves.toBeUndefined()
  })

  it('returns only organizations that grant the proposal view when all organizations are selected', async () => {
    const resolveFeatureOrganizationAccess = jest.fn(async () => ({
      unrestricted: false,
      filterOrganizationIds: (candidates: Array<{ id: string }>) => (
        candidates.filter(({ id }) => id === 'org-b').map(({ id }) => id)
      ),
    }))
    const registry: Record<string, unknown> = {
      em: { find: async () => [{ id: 'org-a', ancestorIds: [] }, { id: 'org-b', ancestorIds: [] }] },
      rbacService: { userHasAllFeatures: async () => true, resolveFeatureOrganizationAccess },
    }
    const ctx = {
      container: { resolve: (name: string) => registry[name] },
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      selectedOrganizationId: null,
      organizationIds: ['org-a', 'org-b'],
      organizationScope: null,
    }

    await opts.hooks.beforeList(cartAdminListQuerySchema.parse({}), ctx)
    expect(ctx.organizationIds).toEqual(['org-a', 'org-b'])

    await opts.hooks.beforeList(cartAdminListQuerySchema.parse({ kind: 'proposal' }), ctx)
    expect(ctx.organizationIds).toEqual(['org-b'])
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('user-1', ['cart.proposals.view'], { tenantId: 'tenant-1' })
  })

  it('does not check the feature for baskets', async () => {
    const { ctx, userHasAllFeatures } = makeCtx({ granted: false })
    await expect(opts.hooks.beforeList(cartAdminListQuerySchema.parse({}), ctx)).resolves.toBeUndefined()
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })
})

describe('cart admin list — row shape', () => {
  it('maps a query-engine row onto the §10.2 row with the total as a decimal string', () => {
    const row = opts.list.transformItem({
      id: 'cart-1',
      organization_id: 'org-1',
      tenant_id: 'tenant-1',
      kind: 'basket',
      status: 'active',
      channel: 'storefront',
      store_id: 'store-1',
      customer_id: null,
      customer_user_id: null,
      email: 'buyer@example.com',
      currency_code: 'EUR',
      grand_total_gross_amount: '1249.9000',
      requires_approval: false,
      approval_id: null,
      awaiting_approval_since: '2026-01-02T00:00:00.000Z',
      proposed_to_cart_id: null,
      last_activity_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-08T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      token_hash: 'never',
    })
    expect(row).toMatchObject({
      grandTotalGrossAmount: '1249.9000',
      currencyCode: 'EUR',
      email: 'buyer@example.com',
      storeId: 'store-1',
      awaitingApprovalSince: '2026-01-02T00:00:00.000Z',
    })
    expect(opts.list.transformItem({ id: 'cart-2', awaiting_approval_since: null })).toMatchObject({ awaitingApprovalSince: null })
    expect(row).not.toHaveProperty('tokenHash')
    expect(row).not.toHaveProperty('token_hash')
    expect(row).not.toHaveProperty('tenantId')
    expect(toCartAdminListRow(null)).toEqual({})
  })
})

describe('cart admin list — afterList enrichment', () => {
  it('counts lines one batch per owning organization, with the tenant filter', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: { organizationId: string }) => {
      if (entity !== CartLine) return []
      if (where.organizationId === 'org-1') return [{ cartId: 'cart-1' }, { cartId: 'cart-1' }]
      if (where.organizationId === 'org-2') return [{ cartId: 'cart-2' }]
      return []
    })
    const { ctx } = makeCtx()
    const items: Array<Record<string, unknown>> = [
      { id: 'cart-1', organizationId: 'org-1', customerId: null },
      { id: 'cart-2', organizationId: 'org-2', customerId: null },
      { id: 'cart-3', organizationId: 'org-2', customerId: null },
    ]
    await opts.hooks.afterList({ items }, ctx)

    const lineCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CartLine)
    expect(lineCalls).toHaveLength(2)
    expect(lineCalls[0][2]).toEqual({ cartId: { $in: ['cart-1'] }, deletedAt: null, tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(lineCalls[1][2]).toEqual({ cartId: { $in: ['cart-2', 'cart-3'] }, deletedAt: null, tenantId: 'tenant-1', organizationId: 'org-2' })
    expect(items.map((item) => item.lineCount)).toEqual([2, 1, 0])
  })

  it('decrypts customerName per owning organization through the DI-registered CustomerEntity', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: { organizationId: string }) => {
      if (entity !== FakeCustomerEntity) return []
      if (where.organizationId === 'org-1') return [{ id: 'customer-1', displayName: 'Alice Buyer' }]
      if (where.organizationId === 'org-2') return [{ id: 'customer-2', displayName: 'Bob Buyer' }]
      return []
    })
    const { ctx } = makeCtx()
    const items: Array<Record<string, unknown>> = [
      { id: 'cart-1', organizationId: 'org-1', customerId: 'customer-1' },
      { id: 'cart-2', organizationId: 'org-2', customerId: 'customer-2' },
      { id: 'cart-3', organizationId: 'org-2', customerId: null },
    ]
    await opts.hooks.afterList({ items }, ctx)

    const customerCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === FakeCustomerEntity)
    expect(customerCalls).toHaveLength(2)
    expect(customerCalls[0][2]).toMatchObject({ id: { $in: ['customer-1'] }, tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null })
    expect(customerCalls[0][4]).toEqual({ tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(items.map((item) => item.customerName)).toEqual(['Alice Buyer', 'Bob Buyer', null])
  })

  it('answers customerName null when CustomerEntity is not registered', async () => {
    const { ctx } = makeCtx({ customerEntity: false })
    const items: Array<Record<string, unknown>> = [{ id: 'cart-1', organizationId: 'org-1', customerId: 'customer-1' }]
    await opts.hooks.afterList({ items }, ctx)
    expect(items[0].customerName).toBeNull()
    expect(mockFindWithDecryption.mock.calls.every(([, entity]) => entity === CartLine)).toBe(true)
  })

  it('is a no-op for an empty page', async () => {
    const { ctx } = makeCtx()
    await opts.hooks.afterList({ items: [] }, ctx)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
