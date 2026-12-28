jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

type FakeRow = Record<string, any>

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    if (value && typeof value === 'object' && !(value instanceof Date) && '$in' in (value as object)) {
      return ((value as { $in: unknown[] }).$in).includes(row[key])
    }
    if (value && typeof value === 'object' && !(value instanceof Date) && '$ne' in (value as object)) {
      return (row[key] ?? null) !== (value as { $ne: unknown }).$ne
    }
    return row[key] === value
  })
}

let seededCarts: FakeRow[] = []
let seededCartLines: FakeRow[] = []
let seededMergeLogs: FakeRow[] = []
let seededProducts: FakeRow[] = []
let seededApplications: FakeRow[] = []

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === Cart) return seededCarts.find((row) => matchesWhere(row, where)) ?? null
  if (entity === CartLine) return seededCartLines.find((row) => matchesWhere(row, where)) ?? null
  if (entity === CartMergeLog) return seededMergeLogs.find((row) => matchesWhere(row, where)) ?? null
  return null
})

const mockFindWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === Cart) return seededCarts.filter((row) => matchesWhere(row, where))
  if (entity === CartLine) return seededCartLines.filter((row) => matchesWhere(row, where))
  if (entity === CartMergeLog) return seededMergeLogs.filter((row) => matchesWhere(row, where))
  if (entity === CatalogProduct) return seededProducts.filter((row) => matchesWhere(row, where))
  if (entity === CartPromotionApplication) return seededApplications.filter((row) => matchesWhere(row, where))
  return []
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CatalogProduct } from '@open-mercato/core/modules/catalog/data/entities'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Cart, CartLine, CartMergeLog, CartPromotionApplication } from '../../data/entities'
import { hashCartToken } from '../../lib/token'
import type { ResolvedCartRouteContext } from '../../lib/routeContext'
import { emitCartEvent as mockedEmitCartEvent } from '../../events'
import { repriceCartCommand } from '../cart'
import type { CartRepriceInput } from '../cart'
import type { CartMergeInput, CartMergeResult, CartMergeUndoInput, CartMergeUndoResult } from '../merge'
import '../merge'

const emitCartEventMock = mockedEmitCartEvent as jest.Mock

const TENANT_ID = 'tenant-merge-1'
const ORG_ID = 'org-merge-1'

function makeRouteContext(overrides: Partial<ResolvedCartRouteContext> = {}): ResolvedCartRouteContext {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    storeId: 'store-1',
    channel: 'storefront',
    assortmentScope: null,
    buyerDigest: 'digest-buyer-1',
    customerId: 'customer-1',
    customerIds: ['customer-1'],
    customerGroupIds: ['group-1'],
    customerUserId: 'customer-user-1',
    currencyCode: 'USD',
    locale: 'en-US',
    taxMode: 'gross',
    salesChannelId: 'sales-channel-1',
    priceKindId: null,
    ...overrides,
  }
}

function makeCartFixture(overrides: FakeRow = {}): FakeRow {
  const now = new Date('2026-03-01T00:00:00.000Z')
  return {
    id: 'cart-target',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: 'target-token-hash',
    storeId: 'store-1',
    channel: 'storefront',
    kind: 'basket',
    status: 'active',
    currencyCode: 'USD',
    locale: 'en-US',
    customerId: null,
    customerIds: [],
    customerUserId: null,
    customerGroupIds: [],
    priceKindId: null,
    taxMode: 'gross',
    email: null,
    note: null,
    buyerDigest: 'digest-guest',
    assortmentScopeHash: null,
    totals: {
      subtotalNetAmount: 0,
      subtotalGrossAmount: 0,
      discountTotalAmount: 0,
      taxTotalAmount: 0,
      grandTotalNetAmount: 0,
      grandTotalGrossAmount: 0,
    },
    totalsComputedAt: now,
    promotionEffects: null,
    requiresApproval: false,
    approvalId: null,
    metadata: null,
    salesChannelId: null,
    lastActivityAt: now,
    lastPriceChangeAt: null,
    lockedAt: null,
    lockExpiresAt: null,
    checkoutSessionId: null,
    mergedIntoCartId: null,
    resolvedAt: null,
    // Far in the future relative to real wall-clock time (restoreCartMerge's
    // active-vs-expired check compares against `new Date()`, not a fixed fixture clock) so
    // the "restore to active" path is the one these fixtures exercise by default; a test
    // for the "restore to expired" nuance overrides this explicitly.
    expiresAt: new Date('2099-01-01T00:00:00.000Z'),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeLineTotalsFixture(quantity: number): FakeRow {
  return { subtotalNetAmount: quantity * 10, subtotalGrossAmount: quantity * 12, discountTotalAmount: 0, taxTotalAmount: quantity * 2, grandTotalNetAmount: quantity * 10, grandTotalGrossAmount: quantity * 12 }
}

function makeLineFixture(overrides: FakeRow = {}): FakeRow {
  const now = new Date('2026-03-01T00:00:00.000Z')
  return {
    id: `line-${Math.random().toString(36).slice(2)}`,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: 'cart-target',
    lineNumber: 1,
    productId: 'product-1',
    variantId: null,
    sku: 'WIDGET-1',
    name: 'Widget',
    optionValues: null,
    quantity: '2',
    quantityUnit: null,
    uomSnapshot: null,
    unitPriceNet: '10',
    unitPriceGross: '12',
    taxRate: '20',
    priceKindId: null,
    priceRowId: 'price-row-1',
    priceTierMinQuantity: 1,
    pricedAt: now,
    lineTotals: makeLineTotalsFixture(2),
    discountTotalNet: null,
    promotionId: null,
    origin: 'customer',
    flagState: null,
    configuration: null,
    addedByActorType: 'buyer',
    addedByActorId: null,
    metadata: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  }
}

function makeProductFixture(overrides: FakeRow = {}): FakeRow {
  return {
    id: 'product-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    deletedAt: null,
    minOrderQty: null,
    maxOrderQty: null,
    orderQtyIncrement: null,
    ...overrides,
  }
}

function makeMergeLogFixture(overrides: FakeRow = {}): FakeRow {
  return {
    id: `merge-log-${Math.random().toString(36).slice(2)}`,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    sourceCartId: 'cart-guest',
    targetCartId: 'cart-target',
    strategy: 'sum',
    sourceSnapshot: { lines: [] },
    outcome: [],
    mergedByActorType: 'buyer',
    mergedByActorId: 'customer-user-1',
    proposalCartId: null,
    createdAt: new Date('2026-03-01T00:05:00.000Z'),
    ...overrides,
  }
}

function makeEm() {
  const rowEntityMap = new WeakMap<object, unknown>()
  const em: any = {
    fork: jest.fn(),
    find: jest.fn(async () => []),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CartMergeLog) return seededMergeLogs.find((row) => matchesWhere(row, where)) ?? null
      return null
    }),
    create: jest.fn((entity: unknown, data: FakeRow) => {
      const row: FakeRow = { id: `generated-${Math.random().toString(36).slice(2)}`, deletedAt: null, ...data }
      rowEntityMap.set(row, entity)
      return row
    }),
    persist: jest.fn((row: FakeRow) => {
      const entity = rowEntityMap.get(row)
      if (entity === CartLine) seededCartLines.push(row)
      else if (entity === CartMergeLog) seededMergeLogs.push(row)
    }),
    remove: jest.fn(() => undefined),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => {
      em.inTransaction = true
    }),
    commit: jest.fn(async () => {
      em.inTransaction = false
    }),
    rollback: jest.fn(async () => {
      em.inTransaction = false
    }),
    inTransaction: false,
    // M1 fix — `cart.merge` now calls `recordBasketMutationActivity` on both carts
    // (`lib/cartActivity.ts`), which reactivates an `abandoned` basket via a raw
    // `em.nativeUpdate` rather than through `findWithDecryption`'s fixture lookup.
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: FakeRow) => {
      if (entity !== Cart) return 0
      const rows = seededCarts.filter((row) => matchesWhere(row, where))
      rows.forEach((row) => Object.assign(row, data))
      return rows.length
    }),
    // `cart.merge` and the merge undo take both carts' `cart:lines` keys through
    // `withCartLineMutationLock` and re-read both carts via `em.refresh`; the fixtures are the
    // same row objects `findOneWithDecryption` returns, so returning them unchanged is a no-op.
    execute: jest.fn(async () => [{ locked: true }]),
    isInTransaction: jest.fn(() => em.inTransaction),
    refresh: jest.fn(async (row: FakeRow) => row),
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeDataEngine() {
  return {
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => {}),
  }
}

function makeSalesCalculationService() {
  return {
    calculateLine: jest.fn(async ({ line }: any) => ({
      line,
      netAmount: 0,
      grossAmount: 0,
      taxAmount: 0,
      discountAmount: 0,
      adjustments: [],
    })),
    calculateDocumentTotals: jest.fn(async () => ({
      kind: 'quote',
      currencyCode: 'USD',
      lines: [],
      adjustments: [],
      totals: {
        subtotalNetAmount: 0,
        subtotalGrossAmount: 0,
        discountTotalAmount: 0,
        taxTotalAmount: 0,
        grandTotalNetAmount: 0,
        grandTotalGrossAmount: 0,
      },
      metadata: {},
    })),
  }
}

/** Resolves `cart.reprice` by calling the REAL registered handler directly — same
 * precedent `commands/__tests__/cart.test.ts`/`promotions.test.ts` already establish. */
function makeFakeCommandBus(): CommandBus {
  return {
    execute: jest.fn(async (id: string, options: { input: unknown; ctx: CommandRuntimeContext }) => {
      if (id === 'cart.reprice') {
        const result = await repriceCartCommand.execute(options.input as CartRepriceInput, options.ctx)
        return { result }
      }
      throw new Error(`Unexpected command id in fake CommandBus: ${id}`)
    }),
  } as unknown as CommandBus
}

/**
 * Step 7.4 — default-visible: every requested product resolves to an unrestricted catalog
 * record, so the pre-existing rows 1-5/row-4 tests (none of which care about §6a.5's
 * merge-time visibility pass) keep admitting every line exactly as before this step. Only
 * the new §6a.5-specific tests below override this per-call.
 */
function makeDefaultCatalogScopedProductService() {
  return {
    loadScopedProducts: jest.fn(async (_em: unknown, ids: string[]) => {
      const result = new Map<string, { id: string; categoryIds: string[]; tagIds: string[]; isActive: boolean }>()
      for (const id of ids) result.set(id, { id, categoryIds: [], tagIds: [], isActive: true })
      return result
    }),
  }
}

const THROW_ON_RESOLVE = Symbol('throw-on-resolve')

function makeCtx(opts: {
  em: unknown
  catalogScopedProductService?: unknown
  promotionsService?: unknown
  promotionCodeService?: unknown
  approvalService?: unknown
}): CommandRuntimeContext {
  const dataEngine = makeDataEngine()
  const salesCalculationService = makeSalesCalculationService()
  return {
    container: {
      resolve: (token: string): any => {
        if (token === 'em') return opts.em
        if (token === 'dataEngine') return dataEngine
        if (token === 'commandBus') return makeFakeCommandBus()
        // Returning `{ priceRow: null }` unconditionally keeps `cart.reprice`'s own
        // per-line re-price a no-op for every test here — these tests are proving
        // `cart.merge`/`cart.mergeUndo`'s OWN line/ownership/log mutations, not reprice's.
        if (token === 'catalogBuyerPricingService') return { resolveLinePrice: jest.fn(async () => ({ priceRow: null })) }
        if (token === 'salesCalculationService') return salesCalculationService
        if (token === 'promotionsService' && opts.promotionsService) return opts.promotionsService
        if (token === 'promotionsService') return { evaluate: jest.fn(async () => ({ appliedPromotions: [] })), extendReservation: jest.fn(), releaseCode: jest.fn() }
        if (token === 'policyResolutionService') throw new Error('no policy resolver registered in this test')
        if (token === 'catalogScopedProductService') return opts.catalogScopedProductService ?? makeDefaultCatalogScopedProductService()
        if (token === 'promotionCodeService') {
          if (opts.promotionCodeService === THROW_ON_RESOLVE) throw new Error('promotionCodeService construction failed')
          return opts.promotionCodeService
        }
        if (token === 'customerGroupsService') return undefined
        if (token === 'customerPurchaseApprovalService') return opts.approvalService
        throw new Error(`Unexpected DI token: ${token}`)
      },
      register: jest.fn(),
    } as any,
    auth: null,
    selectedOrganizationId: null,
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
  }
}

function getMergeHandler() {
  const handler = commandRegistry.get<CartMergeInput, CartMergeResult>('cart.merge')
  expect(handler).toBeDefined()
  return handler!
}

function getUndoHandler() {
  const handler = commandRegistry.get<CartMergeUndoInput, CartMergeUndoResult>('cart.mergeUndo')
  expect(handler).toBeDefined()
  return handler!
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetCustomerAuthFromRequest.mockReset()
  mockGetCustomerAuthFromRequest.mockResolvedValue(null)
  seededCarts = []
  seededCartLines = []
  seededMergeLogs = []
  seededProducts = [makeProductFixture()]
  seededApplications = []
})

describe('cart.merge — §7.1 policy rows', () => {
  it('row 1: adopts the guest cart when the session (target) cart is empty, rotates its token and reassigns ownership', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', customerId: null, customerUserId: null }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), customerId: null, customerUserId: null, buyerDigest: 'digest-guest' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '3' })]

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })
    const routeContext = makeRouteContext()

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext },
      ctx,
    )

    expect(result.mergeSummary.strategy).toBe('replace')
    expect(result.mergeSummary.adopted).toBe(true)
    expect(result.cart.id).toBe('cart-guest')
    expect(typeof result.token).toBe('string')
    expect(result.token.length).toBeGreaterThan(10)

    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.customerId).toBe('customer-1')
    expect(guestCart.customerUserId).toBe('customer-user-1')
    expect(hashCartToken(result.token)).toBe(guestCart.tokenHash)

    const targetCart = seededCarts.find((row) => row.id === 'cart-target')!
    expect(targetCart.status).toBe('merged')
    expect(targetCart.mergedIntoCartId).toBe('cart-guest')
    expect(targetCart.resolvedAt).not.toBeNull()

    expect(seededMergeLogs).toHaveLength(1)
    expect(seededMergeLogs[0]).toMatchObject({ sourceCartId: 'cart-target', targetCartId: 'cart-guest', strategy: 'replace' })
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.cart.adopted', expect.objectContaining({ cartId: 'cart-guest' }), expect.objectContaining({ persistent: true }))
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.cart.merged', expect.objectContaining({ sourceCartId: 'cart-target', targetCartId: 'cart-guest', strategy: 'replace' }), expect.objectContaining({ persistent: true }))
  })

  it('row 2: keeps the target cart unchanged when the guest (source) cart is empty', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '1' })]

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )

    expect(result.mergeSummary.strategy).toBe('keep_target')
    expect(result.mergeSummary.adopted).toBe(false)
    expect(result.cart.id).toBe('cart-target')
    expect(result.mergeSummary.lines).toEqual([])

    const targetLine = seededCartLines.find((row) => row.id === 'line-target-1')!
    expect(targetLine.quantity).toBe('1')

    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('merged')
    expect(guestCart.mergedIntoCartId).toBe('cart-target')
  })

  it('rows 3-5 combined: unions a disjoint line, sums a matching line, and keeps a differently-configured line separate', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      // Target already has product-1 (no configuration) and product-3 (configured).
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', variantId: null, configuration: null, quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-target-3', cartId: 'cart-target', productId: 'product-3', variantId: null, configuration: { engraving: 'A' }, quantity: '1', lineNumber: 2 }),
      // Guest has: product-1 matching (sum), product-2 disjoint (union), product-3 with a
      // DIFFERENT configuration (conflict -> kept separate).
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', variantId: null, configuration: null, quantity: '3', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-2', cartId: 'cart-guest', productId: 'product-2', variantId: null, configuration: null, quantity: '5', lineNumber: 2 }),
      makeLineFixture({ id: 'line-guest-3', cartId: 'cart-guest', productId: 'product-3', variantId: null, configuration: { engraving: 'B' }, quantity: '1', lineNumber: 3 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' }), makeProductFixture({ id: 'product-2' }), makeProductFixture({ id: 'product-3' })]

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )

    expect(result.mergeSummary.strategy).toBe('sum')
    expect(result.mergeSummary.counts).toMatchObject({ merged: 2, summed: 1, capped: 0 })

    const summedLine = seededCartLines.find((row) => row.id === 'line-target-1')!
    expect(summedLine.quantity).toBe('5')

    const unionLine = seededCartLines.find((row) => row.cartId === 'cart-target' && row.productId === 'product-2')
    expect(unionLine).toBeDefined()
    expect(unionLine!.quantity).toBe('5')
    expect(unionLine!.addedByActorType).toBe('buyer')
    expect(unionLine!.addedByActorId).toBeNull()
    expect(result.mergeSummary.lines).toContainEqual({
      sourceLineId: 'line-guest-2',
      targetLineId: unionLine!.id,
      disposition: 'merged',
    })
    expect(seededMergeLogs[0].outcome).toContainEqual({
      sourceLineId: 'line-guest-2',
      targetLineId: unionLine!.id,
      disposition: 'merged',
    })

    const conflictLines = seededCartLines.filter((row) => row.cartId === 'cart-target' && row.productId === 'product-3')
    expect(conflictLines).toHaveLength(2)
    const configs = conflictLines.map((row) => row.configuration?.engraving)
    expect(configs.sort()).toEqual(['A', 'B'])

    expect(seededMergeLogs[0].outcome).toHaveLength(3)
  })

  it('preserves source actor attribution on merged union and conflict lines, leaves summed/capped target actors unchanged, and keeps original actors across undo (#8554)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-sum', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1, addedByActorType: 'buyer', addedByActorId: 'buyer-user-1' }),
      makeLineFixture({ id: 'line-target-cap', cartId: 'cart-target', productId: 'product-4', quantity: '8', lineNumber: 2, addedByActorType: 'buyer', addedByActorId: 'buyer-user-1' }),
      makeLineFixture({ id: 'line-target-conflict', cartId: 'cart-target', productId: 'product-3', configuration: { engraving: 'A' }, quantity: '1', lineNumber: 3, addedByActorType: 'buyer', addedByActorId: 'buyer-user-1' }),
      makeLineFixture({ id: 'line-source-sum', cartId: 'cart-guest', productId: 'product-1', quantity: '3', lineNumber: 1, addedByActorType: 'rep', addedByActorId: 'rep-user-1' }),
      makeLineFixture({ id: 'line-source-cap', cartId: 'cart-guest', productId: 'product-4', quantity: '5', lineNumber: 2, addedByActorType: 'rep', addedByActorId: 'rep-user-1' }),
      makeLineFixture({ id: 'line-source-union', cartId: 'cart-guest', productId: 'product-2', quantity: '1', lineNumber: 3, addedByActorType: 'rep', addedByActorId: 'rep-user-1' }),
      makeLineFixture({ id: 'line-source-conflict', cartId: 'cart-guest', productId: 'product-3', configuration: { engraving: 'B' }, quantity: '1', lineNumber: 4, addedByActorType: 'ai_agent', addedByActorId: 'agent-user-1' }),
    ]
    seededProducts = [
      makeProductFixture({ id: 'product-1' }),
      makeProductFixture({ id: 'product-2' }),
      makeProductFixture({ id: 'product-3' }),
      makeProductFixture({ id: 'product-4', maxOrderQty: 10 }),
    ]

    const em = makeEm()
    const ctx = makeCtx({ em })
    await getMergeHandler().execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )

    const unionLine = seededCartLines.find((row) => row.cartId === 'cart-target' && row.productId === 'product-2')!
    expect(unionLine.addedByActorType).toBe('rep')
    expect(unionLine.addedByActorId).toBe('rep-user-1')

    const conflictLine = seededCartLines.find((row) => row.cartId === 'cart-target' && row.productId === 'product-3' && row.configuration?.engraving === 'B')!
    expect(conflictLine.addedByActorType).toBe('ai_agent')
    expect(conflictLine.addedByActorId).toBe('agent-user-1')

    const summedTarget = seededCartLines.find((row) => row.id === 'line-target-sum')!
    expect(summedTarget.quantity).toBe('5')
    expect(summedTarget.addedByActorType).toBe('buyer')
    expect(summedTarget.addedByActorId).toBe('buyer-user-1')

    const cappedTarget = seededCartLines.find((row) => row.id === 'line-target-cap')!
    expect(cappedTarget.quantity).toBe('10')
    expect(cappedTarget.addedByActorType).toBe('buyer')
    expect(cappedTarget.addedByActorId).toBe('buyer-user-1')

    seededMergeLogs[0].createdAt = new Date()
    await getUndoHandler().execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)

    expect(unionLine.deletedAt).not.toBeNull()
    expect(unionLine.addedByActorType).toBe('rep')
    expect(unionLine.addedByActorId).toBe('rep-user-1')
    expect(conflictLine.deletedAt).not.toBeNull()
    expect(conflictLine.addedByActorType).toBe('ai_agent')
    expect(conflictLine.addedByActorId).toBe('agent-user-1')
    expect(summedTarget.quantity).toBe('2')
    expect(summedTarget.addedByActorType).toBe('buyer')
    expect(summedTarget.addedByActorId).toBe('buyer-user-1')
    expect(cappedTarget.quantity).toBe('8')
    expect(cappedTarget.addedByActorType).toBe('buyer')
    expect(cappedTarget.addedByActorId).toBe('buyer-user-1')

    const sourceUnion = seededCartLines.find((row) => row.id === 'line-source-union')!
    expect(sourceUnion.addedByActorType).toBe('rep')
    expect(sourceUnion.addedByActorId).toBe('rep-user-1')
  })

  it('preserves source actor attribution when adopting a non-empty guest cart into an empty target (#8554)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-source-rep', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1, addedByActorType: 'rep', addedByActorId: 'rep-user-1' }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' })]

    const result = await getMergeHandler().execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      makeCtx({ em: makeEm() }),
    )

    expect(result.mergeSummary.strategy).toBe('replace')
    expect(result.mergeSummary.adopted).toBe(true)
    const adoptedLine = seededCartLines.find((row) => row.id === 'line-source-rep')!
    expect(adoptedLine.addedByActorType).toBe('rep')
    expect(adoptedLine.addedByActorId).toBe('rep-user-1')
  })

  it.each([
    ['999999999999.9998', '0.0001', '999999999999.9999'],
    ['999999999999.9991', '0.0001', '999999999999.9993'],
    ['0.1', '0.2', '0.3'],
  ])('preserves the supported result of merging %s and %s', async (targetQuantity, sourceQuantity, expected) => {
    seededCarts = [makeCartFixture({ id: 'cart-target' }), makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') })]
    seededProducts = [makeProductFixture({ id: 'product-1' })]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', quantity: targetQuantity }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', quantity: sourceQuantity }),
    ]
    await getMergeHandler().execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() }, makeCtx({ em: makeEm() }))
    expect(seededCartLines.find((line) => line.id === 'line-target-1')?.quantity).toBe(expected)
  })

  it('keeps zero-quantity lines when combining carts', async () => {
    seededCarts = [makeCartFixture({ id: 'cart-target' }), makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') })]
    seededProducts = [makeProductFixture({ id: 'product-1', maxOrderQty: 0 }), makeProductFixture({ id: 'product-2' })]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', quantity: '1' }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', quantity: '1' }),
      makeLineFixture({ id: 'line-guest-2', cartId: 'cart-guest', productId: 'product-2', quantity: '0', lineNumber: 2 }),
    ]
    await getMergeHandler().execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() }, makeCtx({ em: makeEm() }))
    const targetLines = seededCartLines.filter((line) => line.cartId === 'cart-target')
    expect(targetLines).toEqual([
      expect.objectContaining({ productId: 'product-1', quantity: '0' }),
      expect.objectContaining({ productId: 'product-2', quantity: '0' }),
    ])
  })

  it('rejects an unrepresentable policy cap before saving a merge', async () => {
    seededCarts = [makeCartFixture({ id: 'cart-target' }), makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') })]
    seededProducts = [makeProductFixture({ id: 'product-1', maxOrderQty: 1.00001 })]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', quantity: '999999999999.9999' }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', quantity: '1' }),
    ]
    const em = makeEm()
    await expect(getMergeHandler().execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() }, makeCtx({ em })))
      .rejects.toMatchObject({ status: 400, body: { code: 'cart_quantity_invalid' } })
    expect(seededCartLines[0].quantity).toBe('999999999999.9999')
    expect(seededMergeLogs).toHaveLength(0)
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('row 4: caps a summed quantity at maxOrderQuantity and reports disposition capped', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '8', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '5', lineNumber: 1 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1', maxOrderQty: 10 })]

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )

    expect(result.mergeSummary.counts).toMatchObject({ capped: 1, summed: 0 })
    const targetLine = seededCartLines.find((row) => row.id === 'line-target-1')!
    expect(targetLine.quantity).toBe('10')
    const entry = seededMergeLogs[0].outcome[0]
    expect(entry.disposition).toBe('capped')
    expect(entry.previousTargetQuantity).toBe('8')
  })

  it('rejects merging a cart into itself', async () => {
    seededCarts = [makeCartFixture({ id: 'cart-target', tokenHash: hashCartToken('same-token') })]
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'same-token', routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(400)
  })

  it('rejects a merge across different stores or currencies with cart_merge_scope_mismatch (400)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', storeId: 'store-1', currencyCode: 'USD' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-token'), storeId: 'store-2', currencyCode: 'USD' }),
    ]
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-token', routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number; body?: { code?: string } }).status).toBe(400)
    expect((captured as { body?: { code?: string } }).body?.code).toBe('cart_merge_scope_mismatch')
  })

  it('404s when the sourceToken does not resolve a cart', async () => {
    seededCarts = [makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' })]
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'nonexistent', routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
  })

  // Step 7.5 — §9: a locked TARGET cart gets the distinguishable 423, not the generic 404
  // collapse a plain non-active target (e.g. `merged`/`expired`) would fall into.
  it('rejects a merge into a locked TARGET cart with 423 cart_locked, carrying its checkoutSessionId', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', status: 'locked', checkoutSessionId: 'checkout-session-1' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-token') }),
    ]
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-token', routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_locked',
      checkoutSessionId: 'checkout-session-1',
    })
  })

  // Contrast case: a locked GUEST/source cart is a documented judgment call left OUT of the
  // 423 distinction — it still folds into the generic 404 collapse, same as any other
  // non-active source status, rather than getting its own signal.
  it('folds a locked GUEST/source cart into the generic 404 collapse, not a 423', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-token'), status: 'locked', checkoutSessionId: 'checkout-session-2' }),
    ]
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-token', routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
  })

  // M1 (re-review of 2f95ebf700) — §9's "any basket mutation reactivates an abandoned
  // basket" applies to BOTH sides of a merge, same as `cart.lines.*`/`cart.promotions.*`
  // (#7880). Before this fix, `merge.ts`'s status gate 404'd on an `abandoned` cart instead
  // of reactivating it first.
  it('reactivates an abandoned TARGET cart instead of 404ing, then merges normally (§9)', async () => {
    seededCarts = [
      makeCartFixture({
        id: 'cart-target',
        tokenHash: 'target-token-hash',
        status: 'abandoned',
        resolvedAt: new Date('2026-02-25T00:00:00.000Z'),
        expiresAt: new Date('2026-02-26T00:00:00.000Z'),
        customerId: 'customer-1',
      }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '1' })]

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )

    expect(result.mergeSummary.strategy).toBe('keep_target')
    expect(result.cart.id).toBe('cart-target')

    const targetCart = seededCarts.find((row) => row.id === 'cart-target')!
    expect(targetCart.status).toBe('active')
    expect(targetCart.resolvedAt).toBeNull()
    expect(targetCart.expiresAt.getTime()).toBeGreaterThan(new Date('2026-02-26T00:00:00.000Z').getTime())
  })

  it('reactivates an abandoned GUEST (source) cart instead of 404ing, then merges normally (§9)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({
        id: 'cart-guest',
        tokenHash: hashCartToken('guest-plain-token'),
        status: 'abandoned',
        resolvedAt: new Date('2026-02-25T00:00:00.000Z'),
        expiresAt: new Date('2026-02-26T00:00:00.000Z'),
        customerId: null,
      }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1' })]

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )

    // The TARGET cart is empty, so this lands on row 1 (adopt): the guest cart survives.
    // Before this fix, the abandoned guest cart's own status gate 404'd before the merge
    // policy ever got to pick a row.
    expect(result.mergeSummary.strategy).toBe('replace')
    expect(result.mergeSummary.adopted).toBe(true)
    expect(result.cart.id).toBe('cart-guest')

    const survivingCart = seededCarts.find((row) => row.id === 'cart-guest')!
    // `recordBasketMutationActivity` reactivated it to `active` before the adopt path ran.
    expect(survivingCart.status).toBe('active')
    expect(survivingCart.resolvedAt).toBeNull()

    const absorbedCart = seededCarts.find((row) => row.id === 'cart-target')!
    expect(absorbedCart.status).toBe('merged')
    expect(absorbedCart.resolvedAt).not.toBeNull()
  })
})

// §8.4 (D-R5-21): the TARGET cart is bound at the route edge (`resolveCurrentCart`) before
// this command runs; these cases cover the SOURCE basket the command resolves itself from
// `sourceToken`.
describe('cart.merge — §8.4 sourceToken identity binding (D-R5-21)', () => {
  async function captureMergeError(sourceToken: string, request: Request | undefined): Promise<unknown> {
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = { ...makeCtx({ em }), request }
    try {
      await handler.execute(
        { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken, routeContext: makeRouteContext() },
        ctx,
      )
    } catch (err) {
      return err
    }
    return undefined
  }

  function seedIdentifiedSource(customerUserId: string): void {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('other-buyer-token'), customerUserId }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-2', quantity: '3', lineNumber: 1 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' }), makeProductFixture({ id: 'product-2' })]
  }

  function expectNothingMerged(): void {
    expect(seededMergeLogs).toHaveLength(0)
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('active')
    expect(guestCart.tokenHash).toBe(hashCartToken('other-buyer-token'))
    expect(seededCartLines.filter((row) => row.cartId === 'cart-target')).toHaveLength(1)
    expect(seededCarts.find((row) => row.id === 'cart-target')!.tokenHash).toBe('target-token-hash')
  }

  it('404s when sourceToken resolves another buyer\'s identified basket and the requester has no session', async () => {
    seedIdentifiedSource('customer-user-other-buyer')
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)

    const captured = await captureMergeError('other-buyer-token', new Request('https://example.com'))

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect((captured as { body: Record<string, unknown> }).body).toEqual({ error: '[internal] source cart not found' })
    expectNothingMerged()
  })

  it('404s when sourceToken resolves another buyer\'s identified basket even with the requester\'s own valid session', async () => {
    seedIdentifiedSource('customer-user-other-buyer')
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'customer-user-1', type: 'customer' })

    const captured = await captureMergeError('other-buyer-token', new Request('https://example.com'))

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expectNothingMerged()
  })

  it('404s for an identified source when the command context carries no request', async () => {
    seedIdentifiedSource('customer-user-1')

    const captured = await captureMergeError('other-buyer-token', undefined)

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
    expectNothingMerged()
  })

  it('merges normally when sourceToken resolves an identified basket of the same buyer as the presented session', async () => {
    seedIdentifiedSource('customer-user-1')
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'customer-user-1', type: 'customer' })
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = { ...makeCtx({ em }), request: new Request('https://example.com') }

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'other-buyer-token', routeContext: makeRouteContext() },
      ctx,
    )

    expect(result.mergeSummary.strategy).toBe('sum')
    expect(result.mergeSummary.counts.merged).toBe(1)
    expect(mockGetCustomerAuthFromRequest).toHaveBeenCalledTimes(1)
  })
})

// Step 7.4 — §6a.5's merge-time re-visibility pass (R13 regression suite). Only the rows
// 3-5 union/sum/conflict branch ever calls `buildMergeOutcome` (rows 1/2 — adopt/keep_target
// — admit no NEW incoming line into a different cart at all), so every test here seeds both
// carts non-empty to land in that branch.
describe('cart.merge — §6a.5 merge-time re-visibility pass (Step 7.4)', () => {
  it('TC-CART-R13-01: admits a visible incoming line, rejects a restricted one — absent from the target, present in mergeSummary/CartMergeLog.outcome with disposition rejected and targetLineId null, still present in source_snapshot', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', channel: 'storefront' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), channel: 'agent' }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-visible', quantity: '1', lineNumber: 1 }),
      // The source (exempt-channel) cart holds one visible and one restricted line.
      makeLineFixture({ id: 'line-guest-visible', cartId: 'cart-guest', productId: 'product-visible', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-restricted', cartId: 'cart-guest', productId: 'product-restricted', quantity: '1', lineNumber: 2 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-visible' }), makeProductFixture({ id: 'product-restricted' })]

    const catalogScopedProductService = {
      loadScopedProducts: jest.fn(async () =>
        new Map([
          ['product-visible', { id: 'product-visible', categoryIds: ['cat-retail'], tagIds: [], isActive: true }],
          ['product-restricted', { id: 'product-restricted', categoryIds: ['cat-wholesale'], tagIds: [], isActive: true }],
        ]),
      ),
    }

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em, catalogScopedProductService })
    const routeContext = makeRouteContext({ assortmentScope: [{ categoryIds: ['cat-retail'] }] })

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext },
      ctx,
    )

    // Admitted: the visible line summed into the existing target line.
    expect(result.mergeSummary.counts).toMatchObject({ summed: 1, rejected: 1 })
    const summedLine = seededCartLines.find((row) => row.id === 'line-target-1')!
    expect(summedLine.quantity).toBe('3')

    // Rejected: absent from the target's actual lines.
    expect(seededCartLines.some((row) => row.productId === 'product-restricted' && row.cartId === 'cart-target')).toBe(false)

    const rejectedSummaryEntry = result.mergeSummary.lines.find((entry) => entry.sourceLineId === 'line-guest-restricted')!
    expect(rejectedSummaryEntry).toMatchObject({ disposition: 'rejected', targetLineId: null, reason: 'product_unavailable' })

    const rejectedLogEntry = (seededMergeLogs[0].outcome as FakeRow[]).find((entry) => entry.sourceLineId === 'line-guest-restricted')
    expect(rejectedLogEntry).toMatchObject({ disposition: 'rejected', targetLineId: null, reason: 'product_unavailable' })

    const snapshotLineIds = (seededMergeLogs[0].sourceSnapshot.lines as FakeRow[]).map((line) => line.id)
    expect(snapshotLineIds).toContain('line-guest-restricted')

    const visibilityRejectedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
    expect(visibilityRejectedCalls).toHaveLength(1)
    expect(visibilityRejectedCalls[0][1]).toMatchObject({ cartId: 'cart-target', rejectedCount: 1, triggeredBy: 'merge' })
  })

  it('admits everything unconditionally when assortment enforcement is off (non-storefront survivor with no resolved scope) — never calls the catalog service', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', channel: 'pos' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), channel: 'pos' }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '1', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-2', quantity: '1', lineNumber: 1 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' }), makeProductFixture({ id: 'product-2' })]

    const loadScopedProducts = jest.fn(async () => new Map())
    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em, catalogScopedProductService: { loadScopedProducts } })
    // `assortmentScope: undefined` — no resolved scope — combined with a non-storefront
    // survivor channel is the "enforcement off" condition `shouldEnforceAssortmentScope`
    // tests for (§6a.1b). Not reachable through the public `/current/merge` route today
    // (its route edge always resolves a scope), but this module's OWN enforcement-key
    // helper is a pure function this test exercises directly, same defense-in-depth
    // precedent `cart.create`'s own tests already use for a staff `ctx.auth` actor.
    const routeContext = { ...makeRouteContext(), assortmentScope: undefined } as unknown as ResolvedCartRouteContext

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext },
      ctx,
    )

    expect(result.mergeSummary.counts).toMatchObject({ merged: 1, rejected: 0 })
    expect(seededCartLines.some((row) => row.productId === 'product-2' && row.cartId === 'cart-target')).toBe(true)
    expect(loadScopedProducts).not.toHaveBeenCalled()
  })

  // Orchestrating-session fix on top of the dispatched agent's own work: §6a.5's pass above
  // only ever runs inside `buildMergeOutcome`, which an ADOPT merge (row 1) never calls at
  // all — the survivor is the SOURCE cart itself, carried over with its existing lines
  // untouched, so without this test's own fix those lines would never be re-checked against
  // the buyer's newly-resolved scope. The flagged-not-rejected §6a.2 pass is reused here
  // (not §6a.5's reject-on-admission one) because these lines already exist in
  // what is now the live cart — the realistic case this matters for (an `agent`/`api`-
  // channel cart's own lines surviving adoption unchecked) is a narrower residual: `channel`
  // is immutable (§4.1) and `shouldEnforceAssortmentScope` gates on it, so this fix closes
  // the case that actually matters today — a `storefront` guest cart whose lines were priced
  // against anonymous/no-membership visibility and must be re-verified the instant a real
  // customer identity (and its own group memberships) attaches at login.
  it('row 1 (adopt): the survivor (former guest) cart\'s own pre-existing lines are flagged if the buyer\'s newly-resolved scope now excludes them', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', channel: 'storefront', customerId: null, customerUserId: null }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), channel: 'storefront', customerId: null, customerUserId: null, buyerDigest: 'digest-guest' }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-now-restricted', quantity: '1', lineNumber: 1 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-now-restricted' })]

    const catalogScopedProductService = {
      loadScopedProducts: jest.fn(async () =>
        new Map([['product-now-restricted', { id: 'product-now-restricted', categoryIds: ['cat-wholesale'], tagIds: [], isActive: true }]]),
      ),
    }

    const handler = getMergeHandler()
    const em = makeEm()
    const ctx = makeCtx({ em, catalogScopedProductService })
    const routeContext = makeRouteContext({ assortmentScope: [{ categoryIds: ['cat-retail'] }] })

    await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext },
      ctx,
    )

    const survivorLine = seededCartLines.find((row) => row.id === 'line-guest-1')!
    expect(survivorLine.flagState).toBe('product_unavailable')
    expect(survivorLine.deletedAt).toBeNull()

    const visibilityRejectedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
    expect(visibilityRejectedCalls.some(([, payload]) => (payload as FakeRow).triggeredBy === 'reprice')).toBe(true)
  })
})

function makeApplicationFixture(overrides: FakeRow = {}): FakeRow {
  return {
    id: `application-${Math.random().toString(36).slice(2)}`,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: 'cart-guest',
    promotionId: 'promotion-1',
    codeId: null,
    cartLineId: null,
    effect: {},
    ...overrides,
  }
}

function withTelemetryReporter(): { reportError: jest.Mock; unregister: () => void } {
  const reportError = jest.fn()
  const unregister = registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, operation) => operation(),
    recordHttpDuration: () => undefined,
    reportError,
    shutdown: async () => undefined,
  })
  return { reportError, unregister }
}

describe('cart.merge — absorbed-cart code reservation release', () => {
  function seedSumMerge(): void {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 }),
    ]
  }

  function runMerge(ctx: CommandRuntimeContext) {
    return getMergeHandler().execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )
  }

  it('releases every distinct codeId the absorbed (source) cart still holds', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2' })]
    seededApplications = [
      makeApplicationFixture({ codeId: 'code-1' }),
      makeApplicationFixture({ codeId: 'code-1', promotionId: 'promotion-2' }),
      makeApplicationFixture({ codeId: 'code-2' }),
    ]
    const em = makeEm()
    const releaseCode = jest.fn(async () => undefined)

    const result = await runMerge(makeCtx({ em, promotionCodeService: { releaseCode } }))

    expect(result.mergeSummary.strategy).toBe('keep_target')
    expect(releaseCode).toHaveBeenCalledTimes(2)
    expect(releaseCode).toHaveBeenCalledWith(em, 'code-1', 'cart-guest', { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(releaseCode).toHaveBeenCalledWith(em, 'code-2', 'cart-guest', { tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('does nothing when the absorbed cart holds no code reservations', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2' })]
    const releaseCode = jest.fn(async () => undefined)

    await runMerge(makeCtx({ em: makeEm(), promotionCodeService: { releaseCode } }))

    expect(releaseCode).not.toHaveBeenCalled()
  })

  it('releases the guest cart for a sum merge, never the survivor, after commit and before cart.cart.merged', async () => {
    seedSumMerge()
    seededApplications = [makeApplicationFixture({ codeId: 'code-guest' }), makeApplicationFixture({ cartId: 'cart-target', codeId: 'code-target' })]
    const em = makeEm()
    const releaseCode = jest.fn(async () => undefined)

    const result = await runMerge(makeCtx({ em, promotionCodeService: { releaseCode } }))

    expect(result.mergeSummary.strategy).toBe('sum')
    expect(releaseCode.mock.calls).toEqual([[em, 'code-guest', 'cart-guest', { tenantId: TENANT_ID, organizationId: ORG_ID }]])
    expect(releaseCode.mock.invocationCallOrder[0]).toBeGreaterThan(em.commit.mock.invocationCallOrder[em.commit.mock.invocationCallOrder.length - 1])
    const mergedCallIndex = emitCartEventMock.mock.calls.findIndex(([eventId]) => eventId === 'cart.cart.merged')
    expect(releaseCode.mock.invocationCallOrder[0]).toBeLessThan(emitCartEventMock.mock.invocationCallOrder[mergedCallIndex])
  })

  it('releases the session cart when the guest cart is adopted (replace)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', customerId: null, customerUserId: null }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), customerId: null, customerUserId: null }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1' })]
    seededApplications = [makeApplicationFixture({ cartId: 'cart-target', codeId: 'code-session' })]
    const releaseCode = jest.fn(async () => undefined)
    const em = makeEm()

    const result = await runMerge(makeCtx({ em, promotionCodeService: { releaseCode } }))

    expect(result.mergeSummary.strategy).toBe('replace')
    expect(releaseCode.mock.calls).toEqual([[em, 'code-session', 'cart-target', { tenantId: TENANT_ID, organizationId: ORG_ID }]])
  })

  it('never releases when a locked phase refuses the merge', async () => {
    seedSumMerge()
    seededApplications = [makeApplicationFixture({ codeId: 'code-guest' })]
    const em = makeEm()
    em.refresh.mockImplementation(async (row: FakeRow) => (row.id === 'cart-guest' ? null : row))
    const releaseCode = jest.fn(async () => undefined)

    await expect(runMerge(makeCtx({ em, promotionCodeService: { releaseCode } }))).rejects.toMatchObject({ status: 404 })

    expect(releaseCode).not.toHaveBeenCalled()
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('active')
  })

  it('skips the release silently when promotionCodeService is not registered', async () => {
    seedSumMerge()
    seededApplications = [makeApplicationFixture({ codeId: 'code-guest' })]
    const telemetry = withTelemetryReporter()

    try {
      const result = await runMerge(makeCtx({ em: makeEm() }))
      expect(result.mergeSummary.strategy).toBe('sum')
      expect(telemetry.reportError).not.toHaveBeenCalled()
    } finally {
      telemetry.unregister()
    }
  })

  it('still returns the merge when releaseCode fails, and reports the failure', async () => {
    seedSumMerge()
    seededApplications = [makeApplicationFixture({ codeId: 'code-guest' })]
    const releaseError = new Error('promotions unavailable')
    const releaseCode = jest.fn(async () => {
      throw releaseError
    })
    const telemetry = withTelemetryReporter()

    try {
      const result = await runMerge(makeCtx({ em: makeEm(), promotionCodeService: { releaseCode } }))
      expect(result.mergeSummary.strategy).toBe('sum')
      expect(emitCartEventMock).toHaveBeenCalledWith('cart.cart.merged', expect.objectContaining({ sourceCartId: 'cart-guest' }), expect.objectContaining({ persistent: true }))
      expect(telemetry.reportError).toHaveBeenCalledWith(releaseError, { module: 'cart', code: 'cart.code_reservation_release_failed' })
    } finally {
      telemetry.unregister()
    }
  })

  it('still returns the merge when resolving promotionCodeService throws, and reports it', async () => {
    seedSumMerge()
    seededApplications = [makeApplicationFixture({ codeId: 'code-guest' })]
    const telemetry = withTelemetryReporter()

    try {
      const result = await runMerge(makeCtx({ em: makeEm(), promotionCodeService: THROW_ON_RESOLVE }))
      expect(result.mergeSummary.strategy).toBe('sum')
      expect(telemetry.reportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'promotionCodeService construction failed' }),
        { module: 'cart', code: 'cart.code_reservation_release_failed' },
      )
    } finally {
      telemetry.unregister()
    }
  })
})

describe('cart.merge — the absorbed basket\'s pending approval (§7.4, K3, I9)', () => {
  function seedApprovalMerge(): void {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({
        id: 'cart-guest',
        tokenHash: hashCartToken('guest-plain-token'),
        approvalId: 'approval-guest',
        awaitingApprovalSince: new Date('2026-12-20T00:00:00.000Z'),
      }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 }),
    ]
  }

  function runMerge(ctx: CommandRuntimeContext) {
    return getMergeHandler().execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      ctx,
    )
  }

  it('withdraws it with cart_merged after commit, then clears the flag', async () => {
    seedApprovalMerge()
    const em = makeEm()
    const withdrawApproval = jest.fn(async () => ({}))

    await runMerge(makeCtx({ em, approvalService: { withdrawApproval } }))

    expect(withdrawApproval).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      approvalId: 'approval-guest',
      actor: { actorType: 'system', reason: 'cart_merged' },
    })
    const lastCommit = em.commit.mock.invocationCallOrder[em.commit.mock.invocationCallOrder.length - 1]
    expect(withdrawApproval.mock.invocationCallOrder[0]).toBeGreaterThan(lastCommit)
    const guest = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guest.status).toBe('merged')
    expect(guest.awaitingApprovalSince).toBeNull()
    expect(guest.approvalId).toBe('approval-guest')
  })

  it('keeps the flag when the withdrawal fails, and still returns the merge', async () => {
    seedApprovalMerge()
    const withdrawApproval = jest.fn(async () => Promise.reject(new Error('approval store down')))

    const result = await runMerge(makeCtx({ em: makeEm(), approvalService: { withdrawApproval } }))

    expect(result.mergeSummary.strategy).toBe('sum')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.awaitingApprovalSince).toEqual(new Date('2026-12-20T00:00:00.000Z'))
  })

  it('withdraws nothing when the merge is refused before commit', async () => {
    seedApprovalMerge()
    const em = makeEm()
    em.refresh.mockImplementation(async (row: FakeRow) => (row.id === 'cart-guest' ? null : row))
    const withdrawApproval = jest.fn(async () => ({}))

    await expect(runMerge(makeCtx({ em, approvalService: { withdrawApproval } }))).rejects.toMatchObject({ status: 404 })

    expect(withdrawApproval).not.toHaveBeenCalled()
  })

  it('does not resolve the approval service for a source without an approval', async () => {
    seedApprovalMerge()
    seededCarts[1].approvalId = null
    seededCarts[1].awaitingApprovalSince = null
    const withdrawApproval = jest.fn(async () => ({}))

    await runMerge(makeCtx({ em: makeEm(), approvalService: { withdrawApproval } }))

    expect(withdrawApproval).not.toHaveBeenCalled()
  })

  it('undo does not restore a withdrawn approval', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({
        id: 'cart-guest',
        tokenHash: hashCartToken('guest-plain-token'),
        status: 'merged',
        mergedIntoCartId: 'cart-target',
        approvalId: 'approval-guest',
        awaitingApprovalSince: null,
      }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '5' })]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-apr',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'sum',
        outcome: [{ sourceLineId: 'line-guest-1', targetLineId: 'line-target-1', disposition: 'summed', previousTargetQuantity: '2' }],
        createdAt: new Date(Date.now() - 60 * 1000),
      }),
    ]
    const approvalService = { withdrawApproval: jest.fn(), requestApproval: jest.fn() }

    await getUndoHandler().execute(
      { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() },
      makeCtx({ em: makeEm(), approvalService }),
    )

    const guest = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guest.status).toBe('active')
    expect(guest.awaitingApprovalSince).toBeNull()
    expect(approvalService.withdrawApproval).not.toHaveBeenCalled()
    expect(approvalService.requestApproval).not.toHaveBeenCalled()
  })
})

describe('cart.merge — scope on lifecycle payloads (S3, TC-CART-SWP-05)', () => {
  it('cart.cart.merged and cart.cart.adopted carry tenantId and organizationId', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', customerId: null, customerUserId: null }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), customerId: null, customerUserId: null }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1' })]

    await getMergeHandler().execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      makeCtx({ em: makeEm() }),
    )

    const merged = emitCartEventMock.mock.calls.find(([eventId]) => eventId === 'cart.cart.merged')![1]
    const adopted = emitCartEventMock.mock.calls.find(([eventId]) => eventId === 'cart.cart.adopted')![1]
    expect(merged).toEqual({
      sourceCartId: 'cart-target',
      targetCartId: 'cart-guest',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'basket',
      mergeLogId: expect.any(String),
      strategy: 'replace',
      proposalCartId: null,
      customerId: 'customer-1',
      customerUserId: 'customer-user-1',
    })
    expect(adopted).toEqual({
      cartId: 'cart-guest',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      customerId: 'customer-1',
      customerUserId: 'customer-user-1',
    })
  })

  it('emits cart.cart.merged and cart.cart.adopted as persistent events with the survivor organization scope (rev 10.17)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', customerId: null, customerUserId: null }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), customerId: null, customerUserId: null }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1' })]

    await getMergeHandler().execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      makeCtx({ em: makeEm() }),
    )

    const expectedOptions = { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID }
    expect(emitCartEventMock.mock.calls.find(([eventId]) => eventId === 'cart.cart.merged')![2]).toEqual(expectedOptions)
    expect(emitCartEventMock.mock.calls.find(([eventId]) => eventId === 'cart.cart.adopted')![2]).toEqual(expectedOptions)
  })
})

describe('cart.mergeUndo', () => {
  it('rechecks whether undo was claimed while waiting for the cart locks', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target' }),
      makeCartFixture({ id: 'cart-guest', status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededMergeLogs = [makeMergeLogFixture({ createdAt: new Date(Date.now() - 60_000) })]
    const em = makeEm()
    em.execute.mockImplementationOnce(async () => {
      seededMergeLogs[0] = { ...seededMergeLogs[0], undoneAt: new Date() }
      return [{ locked: true }]
    })

    await expect(getUndoHandler().execute({
      cartId: 'cart-target',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      routeContext: makeRouteContext(),
    }, makeCtx({ em }))).rejects.toMatchObject({
      status: 409,
      body: { code: 'merge_already_undone' },
    })
    expect(seededCarts[1].status).toBe('merged')
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('restores a summed line back to its exact pre-merge quantity', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '5' })]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-1',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'sum',
        outcome: [{ sourceLineId: 'line-guest-1', targetLineId: 'line-target-1', disposition: 'summed', previousTargetQuantity: '2' }],
        createdAt: new Date(Date.now() - 5 * 60 * 1000),
      }),
    ]

    const handler = getUndoHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)

    expect(result.cart.id).toBe('cart-target')
    const line = seededCartLines.find((row) => row.id === 'line-target-1')!
    expect(line.quantity).toBe('2')
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('active')
    expect(guestCart.mergedIntoCartId).toBeNull()
  })

  it('deletes a union-created target line on undo', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-new', cartId: 'cart-target', productId: 'product-2', quantity: '5' })]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-2',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'sum',
        outcome: [{ sourceLineId: 'line-guest-2', targetLineId: 'line-target-new', disposition: 'merged' }],
        createdAt: new Date(Date.now() - 1 * 60 * 1000),
      }),
    ]

    const handler = getUndoHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)

    const line = seededCartLines.find((row) => row.id === 'line-target-new')!
    expect(line.deletedAt).not.toBeNull()
  })

  it('refuses an undo attempt past the 15-minute window with a 409', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-3',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'keep_target',
        outcome: [],
        createdAt: new Date(Date.now() - 20 * 60 * 1000),
      }),
    ]

    const handler = getUndoHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body: FakeRow }).body.code).toBe('merge_undo_window_expired')
  })

  it('restores the absorbed cart to expired, not active, when its own expiresAt has already passed', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({
        id: 'cart-guest',
        tokenHash: hashCartToken('guest-plain-token'),
        status: 'merged',
        mergedIntoCartId: 'cart-target',
        expiresAt: new Date(Date.now() - 1000),
      }),
    ]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-4',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'keep_target',
        outcome: [],
        createdAt: new Date(Date.now() - 1 * 60 * 1000),
      }),
    ]

    const handler = getUndoHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)

    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('expired')
    expect(guestCart.resolvedAt).not.toBeNull()
  })

  it('404s when no merge log exists for the current cart', async () => {
    seededCarts = [makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' })]
    const handler = getUndoHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
  })

  // Review finding: the same merge log could be undone repeatedly within the 15-minute
  // window, re-applying `previousTargetQuantity` and wiping any edit made after the first
  // undo.
  it('rejects a second undo of the same merge log with a distinct 409, instead of re-applying previousTargetQuantity', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '5' })]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-5',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'sum',
        outcome: [{ sourceLineId: 'line-guest-1', targetLineId: 'line-target-1', disposition: 'summed', previousTargetQuantity: '2' }],
        createdAt: new Date(Date.now() - 5 * 60 * 1000),
      }),
    ]

    const handler = getUndoHandler()
    await handler.execute(
      { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() },
      makeCtx({ em: makeEm() }),
    )

    // The buyer edits the restored line after the first undo — a second undo call must
    // not wipe this.
    const line = seededCartLines.find((row) => row.id === 'line-target-1')!
    line.quantity = '9'

    let captured: unknown
    try {
      await handler.execute(
        { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() },
        makeCtx({ em: makeEm() }),
      )
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body: FakeRow }).body.code).toBe('merge_already_undone')
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('9')
  })

  // Review finding: the survivor cart's state was never checked — a buyer who merges,
  // locks and converts within the window could still undo-merge, soft-deleting lines from
  // the locked/converted cart.
  it('refuses to undo-merge when the current (survivor) cart is locked', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', status: 'locked', checkoutSessionId: 'checkout-session-1' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-6',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'keep_target',
        outcome: [],
        createdAt: new Date(Date.now() - 1 * 60 * 1000),
      }),
    ]

    const handler = getUndoHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('merged')
  })

  it('refuses to undo-merge when the current (survivor) cart has already converted', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash', status: 'converted' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-7',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'keep_target',
        outcome: [],
        createdAt: new Date(Date.now() - 1 * 60 * 1000),
      }),
    ]

    const handler = getUndoHandler()
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, ctx)
    } catch (err) {
      captured = err
    }
    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body: FakeRow }).body.code).toBe('cart_not_active')
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('merged')
  })
})

describe('cart.merge / cart.mergeUndo advisory locks (§8.1, #9183)', () => {
  function armLockRace(em: any, race: (row: FakeRow) => void): string[] {
    const lockKeys: string[] = []
    let armed = false
    em.execute.mockImplementation(async (sql: string, params: string[]) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        lockKeys.push(params[0])
        armed = true
      }
      return [{ locked: true }]
    })
    em.refresh.mockImplementation(async (row: FakeRow) => {
      if (armed) race(row)
      return row
    })
    return lockKeys
  }

  function seedMergedPair() {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), status: 'merged', mergedIntoCartId: 'cart-target' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '5' })]
    seededMergeLogs = [
      makeMergeLogFixture({
        id: 'merge-log-race',
        sourceCartId: 'cart-guest',
        targetCartId: 'cart-target',
        strategy: 'sum',
        outcome: [{ sourceLineId: 'line-guest-1', targetLineId: 'line-target-1', disposition: 'summed', previousTargetQuantity: '2' }],
        createdAt: new Date(Date.now() - 60 * 1000),
      }),
    ]
  }

  it('takes both carts\' line locks and refuses without merging when checkout locked the TARGET after the pre-checks (#9183)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-2', cartId: 'cart-guest', productId: 'product-2', quantity: '5', lineNumber: 1 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' }), makeProductFixture({ id: 'product-2' })]

    const handler = getMergeHandler()
    const em = makeEm()
    const lockKeys = armLockRace(em, (row) => {
      if (row.id === 'cart-target') {
        row.status = 'locked'
        row.checkoutSessionId = 'session-late'
      }
    })

    let captured: unknown
    try {
      await handler.execute(
        { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
        makeCtx({ em }),
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_locked', checkoutSessionId: 'session-late' })
    expect(lockKeys).toEqual(['cart:lines:cart-guest', 'cart:lines:cart-target'])
    expect(em.rollback).toHaveBeenCalled()
    expect(seededMergeLogs).toHaveLength(0)
    expect(seededCartLines.some((row) => row.cartId === 'cart-target' && row.productId === 'product-2')).toBe(false)
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('active')
    expect(guestCart.mergedIntoCartId ?? null).toBeNull()
    expect(seededCarts.find((row) => row.id === 'cart-target')!.tokenHash).toBe('target-token-hash')
  })

  it('adopts nothing when the SOURCE cart left active inside the locks (row 1 adoption keeps the guest cart\'s buyer fields)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), customerId: null, customerUserId: null, buyerDigest: 'digest-guest' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 })]
    seededProducts = [makeProductFixture({ id: 'product-1' })]

    const handler = getMergeHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-guest') row.status = 'expired'
    })

    let captured: unknown
    try {
      await handler.execute(
        { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
        makeCtx({ em }),
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.customerUserId ?? null).toBeNull()
    expect(guestCart.buyerDigest).toBe('digest-guest')
    expect(seededCarts.find((row) => row.id === 'cart-target')!.status).toBe('active')
  })

  it('refuses with the no-oracle 404 when a concurrent adoption rotated the guest token before the locks granted (§8.3)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), customerId: null, customerUserId: null, buyerDigest: 'digest-guest' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 })]
    seededProducts = [makeProductFixture({ id: 'product-1' })]

    const handler = getMergeHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-guest') {
        row.tokenHash = 'rotated-by-concurrent-adoption'
        row.customerUserId = 'other-customer-user'
        row.buyerDigest = 'digest-other-buyer'
      }
    })

    let captured: unknown
    try {
      await handler.execute(
        { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
        makeCtx({ em }),
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect(em.rollback).toHaveBeenCalled()
    expect(seededMergeLogs).toHaveLength(0)
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('active')
    expect(guestCart.tokenHash).toBe('rotated-by-concurrent-adoption')
    expect(guestCart.customerUserId).toBe('other-customer-user')
    expect(guestCart.buyerDigest).toBe('digest-other-buyer')
    const targetCart = seededCarts.find((row) => row.id === 'cart-target')!
    expect(targetCart.status).toBe('active')
    expect(targetCart.tokenHash).toBe('target-token-hash')
  })

  it('refuses a guest source that another buyer identified before the locks granted: 404, no activity stamp, nothing merged (§8.4)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token'), customerId: null, customerUserId: null, buyerDigest: 'digest-guest' }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 })]
    seededProducts = [makeProductFixture({ id: 'product-1' })]
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'customer-user-1', type: 'customer' })
    const activityBefore = seededCarts.map((row) => row.lastActivityAt)

    const handler = getMergeHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-guest') {
        row.customerUserId = 'other-customer-user'
        row.buyerDigest = 'digest-other-buyer'
      }
    })

    let captured: unknown
    try {
      await handler.execute(
        { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
        { ...makeCtx({ em }), request: new Request('https://example.com') },
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect((captured as { body: Record<string, unknown> }).body).toEqual({ error: '[internal] source cart not found' })
    expect(mockGetCustomerAuthFromRequest).toHaveBeenCalledTimes(1)
    expect(em.rollback).toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(seededCarts.map((row) => row.lastActivityAt)).toEqual(activityBefore)
    expect(seededMergeLogs).toHaveLength(0)
    expect(seededCartLines.filter((row) => row.cartId === 'cart-target')).toHaveLength(0)
    const guestCart = seededCarts.find((row) => row.id === 'cart-guest')!
    expect(guestCart.status).toBe('active')
    expect(guestCart.customerUserId).toBe('other-customer-user')
    expect(guestCart.tokenHash).toBe(hashCartToken('guest-plain-token'))
    const targetCart = seededCarts.find((row) => row.id === 'cart-target')!
    expect(targetCart.status).toBe('active')
    expect(targetCart.tokenHash).toBe('target-token-hash')
  })

  it('refuses a TARGET that another buyer identified before the locks granted: 404, no activity stamp, nothing merged (§8.4)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-2', cartId: 'cart-guest', productId: 'product-2', quantity: '5', lineNumber: 1 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' }), makeProductFixture({ id: 'product-2' })]
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)
    const activityBefore = seededCarts.map((row) => row.lastActivityAt)

    const handler = getMergeHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-target') row.customerUserId = 'other-customer-user'
    })

    let captured: unknown
    try {
      await handler.execute(
        { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', targetTokenHash: 'target-token-hash', routeContext: makeRouteContext({ customerUserId: null }) },
        { ...makeCtx({ em }), request: new Request('https://example.com') },
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect((captured as { body: Record<string, unknown> }).body).toEqual({ error: '[internal] cart not found' })
    expect(em.rollback).toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(seededCarts.map((row) => row.lastActivityAt)).toEqual(activityBefore)
    expect(seededMergeLogs).toHaveLength(0)
    expect(seededCartLines.filter((row) => row.cartId === 'cart-target')).toHaveLength(1)
    expect(seededCarts.find((row) => row.id === 'cart-target')!.tokenHash).toBe('target-token-hash')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('active')
  })

  it('refuses an undo whose survivor another buyer identified before the locks granted: 404, nothing restored (§8.4)', async () => {
    seedMergedPair()
    const handler = getUndoHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-target') row.customerUserId = 'other-customer-user'
    })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, makeCtx({ em }))
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect((captured as { body: Record<string, unknown> }).body).toEqual({ error: '[internal] cart not found' })
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('5')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('merged')
    expect(seededMergeLogs[0].undoneAt ?? null).toBeNull()
  })

  it('re-reads the survivor inside the line locks and refuses without restoring when checkout locked it after the pre-checks (#9183)', async () => {
    seedMergedPair()
    const handler = getUndoHandler()
    const em = makeEm()
    const lockKeys = armLockRace(em, (row) => {
      if (row.id === 'cart-target') {
        row.status = 'locked'
        row.checkoutSessionId = 'session-late'
      }
    })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, makeCtx({ em }))
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect(lockKeys).toEqual(['cart:lines:cart-guest', 'cart:lines:cart-target'])
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('5')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('merged')
    expect(seededMergeLogs[0].undoneAt ?? null).toBeNull()
  })

  it('re-reads undone_at inside the line locks and refuses a concurrent second undo with merge_already_undone', async () => {
    seedMergedPair()
    const handler = getUndoHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'merge-log-race') row.undoneAt = new Date()
    })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, makeCtx({ em }))
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'merge_already_undone' })
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('5')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('merged')
  })

  it('refuses the undo with 409 cart_not_active when the absorbed cart is no longer merged inside the locks', async () => {
    seedMergedPair()
    const handler = getUndoHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-guest') row.status = 'active'
    })

    let captured: unknown
    try {
      await handler.execute({ cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() }, makeCtx({ em }))
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status: 'active' })
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('5')
    expect(seededMergeLogs[0].undoneAt ?? null).toBeNull()
  })

  it('merges from the lines committed before the locks granted, never from a pre-lock read (lost update / duplicate line)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '5', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-2', cartId: 'cart-guest', productId: 'product-2', quantity: '3', lineNumber: 2 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' }), makeProductFixture({ id: 'product-2' })]

    const handler = getMergeHandler()
    const em = makeEm()
    let committed = false
    armLockRace(em, (row) => {
      if (committed || row.id !== 'cart-target') return
      committed = true
      seededCartLines.find((line) => line.id === 'line-target-1')!.quantity = '4'
      seededCartLines.push(makeLineFixture({ id: 'line-target-2', cartId: 'cart-target', productId: 'product-2', quantity: '1', lineNumber: 2 }))
    })

    await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      makeCtx({ em }),
    )

    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('9')
    expect(seededCartLines.find((row) => row.id === 'line-target-2')!.quantity).toBe('4')
    expect(seededCartLines.filter((row) => row.cartId === 'cart-target' && !row.deletedAt)).toHaveLength(2)
    const outcome = seededMergeLogs[0].outcome as Array<Record<string, unknown>>
    expect(outcome).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetLineId: 'line-target-1', disposition: 'summed', previousTargetQuantity: '4' }),
      expect.objectContaining({ targetLineId: 'line-target-2', disposition: 'summed', previousTargetQuantity: '1' }),
    ]))
  })

  it('the generic cart.merge undo is a no-op, not an error, when checkout locked the survivor inside the locks', async () => {
    seedMergedPair()
    const mergeHandler = getMergeHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-target') {
        row.status = 'locked'
        row.checkoutSessionId = 'session-late'
      }
    })
    const logEntry = { tenantId: TENANT_ID, organizationId: ORG_ID, commandPayload: { undo: { mergeLogId: 'merge-log-race' } } }

    await expect(mergeHandler.undo!({ logEntry, ctx: makeCtx({ em }) } as any)).resolves.toBeUndefined()
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('5')
    expect(seededMergeLogs[0].undoneAt ?? null).toBeNull()
  })

  it('backs off when one cart\'s lock is busy and merges once both are held', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-2', cartId: 'cart-guest', productId: 'product-2', quantity: '5', lineNumber: 1 }),
    ]
    seededProducts = [makeProductFixture({ id: 'product-1' }), makeProductFixture({ id: 'product-2' })]

    const handler = getMergeHandler()
    const em = makeEm()
    let tryLockCalls = 0
    em.execute.mockImplementation(async (sql: string) => {
      if (!sql.includes('pg_try_advisory_xact_lock')) return [{ locked: true }]
      tryLockCalls += 1
      return [{ locked: tryLockCalls !== 2 }]
    })

    const result = await handler.execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      makeCtx({ em }),
    )

    expect(tryLockCalls).toBe(4)
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(result.mergeSummary.strategy).toBe('sum')
    expect(seededMergeLogs).toHaveLength(1)
    expect(seededCartLines.some((row) => row.cartId === 'cart-target' && row.productId === 'product-2')).toBe(true)
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('merged')
  })

  function trackTransaction(em: any): string[] {
    const events: string[] = []
    const realExecute = em.execute.getMockImplementation()
    em.execute.mockImplementation(async (sql: string, params: string[]) => {
      if (sql.includes('pg_try_advisory_xact_lock')) events.push('lock')
      return realExecute ? realExecute(sql, params) : [{ locked: true }]
    })
    const realCommit = em.commit.getMockImplementation()
    em.commit.mockImplementation(async () => {
      events.push('commit')
      await realCommit?.()
    })
    return events
  }

  function makeTrackedPromotionsService(events: string[]) {
    return {
      evaluate: jest.fn(async () => {
        events.push('reprice')
        return { appliedPromotions: [] }
      }),
      extendReservation: jest.fn(),
      releaseCode: jest.fn(),
    }
  }

  it('refuses with the no-oracle 404 when a concurrent merge rotated the TARGET token before the locks granted, while the guest token still holds (§8.3)', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 })]

    const handler = getMergeHandler()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-target') row.tokenHash = 'rotated-by-concurrent-merge'
    })

    let captured: unknown
    try {
      await handler.execute(
        {
          targetCartId: 'cart-target',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          sourceToken: 'guest-plain-token',
          targetTokenHash: 'target-token-hash',
          routeContext: makeRouteContext(),
        },
        makeCtx({ em }),
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect((captured as { body?: Record<string, unknown> }).body).toEqual({ error: '[internal] cart not found' })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(seededMergeLogs).toHaveLength(0)
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('active')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.tokenHash).toBe(hashCartToken('guest-plain-token'))
    expect(seededCarts.find((row) => row.id === 'cart-target')!.tokenHash).toBe('rotated-by-concurrent-merge')
    expect(seededCartLines.filter((row) => row.cartId === 'cart-target')).toHaveLength(0)
  })

  it('merges when the target token the route validated still holds under the locks', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 })]

    const result = await getMergeHandler().execute(
      {
        targetCartId: 'cart-target',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        sourceToken: 'guest-plain-token',
        targetTokenHash: 'target-token-hash',
        routeContext: makeRouteContext(),
      },
      makeCtx({ em: makeEm() }),
    )

    expect(result.mergeSummary.strategy).toBe('replace')
    expect(seededMergeLogs).toHaveLength(1)
  })

  it.each([
    ['currencyCode', 'JPY'],
    ['storeId', 'other-store'],
  ] as const)('refuses a merge when the source cart %s changed before locking', async (field, value) => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-guest') row[field] = value
    })

    await expect(getMergeHandler().execute(
      {
        targetCartId: 'cart-target',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        sourceToken: 'guest-plain-token',
        targetTokenHash: 'target-token-hash',
        routeContext: makeRouteContext(),
      },
      makeCtx({ em }),
    )).rejects.toMatchObject({ status: 400, body: { code: 'cart_merge_scope_mismatch' } })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(seededMergeLogs).toHaveLength(0)
  })

  it('re-prices the survivor inside the merge transaction, before the locks are released', async () => {
    seededCarts = [
      makeCartFixture({ id: 'cart-target', tokenHash: 'target-token-hash' }),
      makeCartFixture({ id: 'cart-guest', tokenHash: hashCartToken('guest-plain-token') }),
    ]
    seededCartLines = [
      makeLineFixture({ id: 'line-target-1', cartId: 'cart-target', productId: 'product-1', quantity: '2', lineNumber: 1 }),
      makeLineFixture({ id: 'line-guest-1', cartId: 'cart-guest', productId: 'product-1', quantity: '1', lineNumber: 1 }),
    ]
    const em = makeEm()
    const events = trackTransaction(em)

    const result = await getMergeHandler().execute(
      { targetCartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, sourceToken: 'guest-plain-token', routeContext: makeRouteContext() },
      makeCtx({ em, promotionsService: makeTrackedPromotionsService(events) }),
    )

    expect(events).toEqual(['lock', 'lock', 'reprice', 'commit'])
    expect(result.token).toEqual(expect.any(String))
    expect(seededCarts.find((row) => row.id === 'cart-target')!.tokenHash).toBe(hashCartToken(result.token))
  })

  it('re-prices the survivor inside the undo transaction, before the locks are released', async () => {
    seedMergedPair()
    const em = makeEm()
    const events = trackTransaction(em)

    await getUndoHandler().execute(
      { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() },
      makeCtx({ em, promotionsService: makeTrackedPromotionsService(events) }),
    )

    expect(events).toEqual(['lock', 'lock', 'reprice', 'commit'])
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('2')
  })

  it('refuses to undo when the survivor currency changed after looking up its precision', async () => {
    seedMergedPair()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-target') row.currencyCode = 'JPY'
    })

    await expect(getUndoHandler().execute(
      { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() },
      makeCtx({ em }),
    )).rejects.toMatchObject({ status: 409, body: { code: 'cart_currency_changed' } })
    expect(seededMergeLogs[0].undoneAt ?? null).toBeNull()
  })

  it('refuses the undo with the no-oracle 404 when the survivor token rotated before the locks granted (§8.3)', async () => {
    seedMergedPair()
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === 'cart-target') row.tokenHash = 'rotated-by-concurrent-merge'
    })

    let captured: unknown
    try {
      await getUndoHandler().execute(
        { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext(), cartTokenHash: 'target-token-hash' },
        makeCtx({ em }),
      )
    } catch (err) {
      captured = err
    }

    expect((captured as { status: number }).status).toBe(404)
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('5')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('merged')
    expect(seededMergeLogs[0].undoneAt ?? null).toBeNull()
  })

  it('undoes the merge that is the most recent once the locks are held, retaking the locks for its cart pair', async () => {
    seedMergedPair()
    seededCarts.push(makeCartFixture({ id: 'cart-guest-2', tokenHash: 'guest-2-token-hash', status: 'merged', mergedIntoCartId: 'cart-target' }))
    seededCartLines.push(makeLineFixture({ id: 'line-target-2', cartId: 'cart-target', productId: 'product-2', quantity: '1', lineNumber: 2 }))
    const em = makeEm()
    let newerCommitted = false
    const lockKeys = armLockRace(em, (row) => {
      if (newerCommitted || row.id !== 'cart-target') return
      newerCommitted = true
      seededMergeLogs.push(
        makeMergeLogFixture({
          id: 'merge-log-newer',
          sourceCartId: 'cart-guest-2',
          targetCartId: 'cart-target',
          strategy: 'sum',
          outcome: [{ sourceLineId: 'line-guest-2-1', targetLineId: 'line-target-2', disposition: 'merged' }],
          createdAt: new Date(Date.now() - 1000),
        }),
      )
    })

    await getUndoHandler().execute(
      { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() },
      makeCtx({ em }),
    )

    expect(lockKeys).toEqual([
      'cart:lines:cart-guest',
      'cart:lines:cart-target',
      'cart:lines:cart-guest-2',
      'cart:lines:cart-target',
    ])
    expect(seededMergeLogs.find((row) => row.id === 'merge-log-newer')!.undoneAt).toBeInstanceOf(Date)
    expect(seededMergeLogs.find((row) => row.id === 'merge-log-race')!.undoneAt ?? null).toBeNull()
    expect(seededCartLines.find((row) => row.id === 'line-target-2')!.deletedAt).toBeInstanceOf(Date)
    expect(seededCartLines.find((row) => row.id === 'line-target-1')!.quantity).toBe('5')
    expect(seededCarts.find((row) => row.id === 'cart-guest-2')!.status).toBe('active')
    expect(seededCarts.find((row) => row.id === 'cart-guest')!.status).toBe('merged')
  })

  it('loads the lines it restores under the locks with a refresh, never from a pre-lock read', async () => {
    seedMergedPair()
    const em = makeEm()
    const events = trackTransaction(em)
    mockFindWithDecryption.mockClear()

    await getUndoHandler().execute(
      { cartId: 'cart-target', tenantId: TENANT_ID, organizationId: ORG_ID, routeContext: makeRouteContext() },
      makeCtx({ em }),
    )

    expect(events[0]).toBe('lock')
    const firstLockOrder = Math.min(...em.execute.mock.invocationCallOrder)
    const restoreReads = mockFindWithDecryption.mock.calls
      .map((call, index) => ({ call, order: mockFindWithDecryption.mock.invocationCallOrder[index] }))
      .filter(({ call }) => call[1] === CartLine && (call[2] as { id?: unknown }).id !== undefined)
    expect(restoreReads).toHaveLength(1)
    expect(restoreReads[0].order).toBeGreaterThan(firstLockOrder)
    expect(restoreReads[0].call[3]).toEqual({ refresh: true })
  })
})
