jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

type FakeRow = Record<string, any>

function compareDates(actual: unknown, operator: string, expected: unknown): boolean {
  if (!(actual instanceof Date) || !(expected instanceof Date)) return false
  if (operator === '$gt') return actual.getTime() > expected.getTime()
  if (operator === '$lt') return actual.getTime() < expected.getTime()
  if (operator === '$lte') return actual.getTime() <= expected.getTime()
  return false
}

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      return Object.entries(value as Record<string, unknown>).every(([operator, operand]) =>
        operator === '$in' ? (operand as unknown[]).includes(row[key]) : compareDates(row[key], operator, operand),
      )
    }
    return row[key] === value
  })
}

let seededCarts: FakeRow[] = []
let seededCartLines: FakeRow[] = []
let seededApplications: FakeRow[] = []

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === CartLine) return seededCartLines.find((row) => matchesWhere(row, where)) ?? null
  return seededCarts.find((row) => matchesWhere(row, where)) ?? null
})

const mockFindWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === CartLine) return seededCartLines.filter((row) => matchesWhere(row, where))
  if (entity === Cart) return seededCarts.filter((row) => matchesWhere(row, where))
  if (entity === CartPromotionApplication) return seededApplications.filter((row) => matchesWhere(row, where))
  return []
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandBus, CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Cart, CartLine, CartPromotionApplication } from '../../data/entities'
import type { ResolvedCartRouteContext } from '../../lib/routeContext'
import { resolveCartLockTimeoutMs } from '../../lib/sweepConfig'
import { emitCartEvent as mockedEmitCartEvent } from '../../events'
import { repriceCartCommand } from '../cart'
import type { CartRepriceInput, CartRepriceResult } from '../cart'
import { MAX_LOCK_TTL_MS, MIN_LOCK_TTL_MS } from '../lock'
import type {
  CartLockInput,
  CartLockResult,
  CartMarkConvertedInput,
  CartMarkConvertedResult,
  CartUnlockInput,
  CartUnlockResult,
} from '../lock'
import '../lock'

const emitCartEventMock = mockedEmitCartEvent as jest.Mock

const TENANT_ID = 'tenant-lock-1'
const ORG_ID = 'org-lock-1'
const CART_ID = 'cart-1'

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

function makeCartFixture(overrides: FakeRow = {}): FakeRow {
  const now = new Date('2026-03-01T00:00:00.000Z')
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: 'seeded-token-hash',
    storeId: null,
    // Non-storefront by default: `shouldEnforceAssortmentScope` only enforces for a
    // storefront cart or an explicitly-resolved scope, so most of these tests (which never
    // supply a `routeContext`) stay clear of the §6a.2 re-visibility pass entirely — only
    // the dedicated 409 test below opts into a storefront channel + scope.
    channel: 'pos',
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
    buyerDigest: 'digest-1',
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
    resolvedAt: null,
    expiresAt: new Date('2026-03-08T00:00:00.000Z'),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeLineFixture(overrides: FakeRow = {}): FakeRow {
  const now = new Date('2026-03-01T00:00:00.000Z')
  return {
    id: 'line-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: CART_ID,
    lineNumber: 1,
    productId: 'product-1',
    variantId: null,
    sku: 'WIDGET-1',
    name: 'Widget',
    optionValues: null,
    quantity: '2',
    quantityUnit: null,
    unitPriceNet: '10',
    unitPriceGross: '12',
    taxRate: '20',
    priceKindId: null,
    priceRowId: 'price-row-1',
    priceTierMinQuantity: 1,
    pricedAt: now,
    lineTotals: { subtotalNetAmount: 20, subtotalGrossAmount: 24, discountTotalAmount: 0, taxTotalAmount: 4, grandTotalNetAmount: 20, grandTotalGrossAmount: 24 },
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

function makeEm() {
  const em: any = {
    fork: jest.fn(),
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    create: jest.fn((_ctor: unknown, data: FakeRow) => ({ id: `generated-${Math.random().toString(36).slice(2)}`, ...data })),
    persist: jest.fn(),
    remove: jest.fn(),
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
    isInTransaction: jest.fn(() => em.inTransaction),
    // `cart.lock` takes `cart:lines:<cartId>` through `withCartLineMutationLock` and moves
    // `active -> locked` with a `nativeUpdate` guarded on `status = 'active'`. The mock
    // mutates the SAME `seededCarts` row `findOneWithDecryption` returned as `cart`, so
    // `refresh` returning the row unchanged is a faithful no-op.
    execute: jest.fn(async () => [{ locked: true }]),
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: FakeRow) => {
      if (entity !== Cart) return 0
      const rows = seededCarts.filter((row) => matchesWhere(row, where))
      rows.forEach((row) => Object.assign(row, data))
      return rows.length
    }),
    refresh: jest.fn(async (row: FakeRow) => row),
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeDataEngine() {
  return { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => {}) }
}

function makeResolvedLinePrice(overrides: FakeRow = {}) {
  return {
    priceRow: { id: 'price-row-1' },
    amountNet: 10,
    amountGross: 12,
    taxRatePercent: 20,
    priceIsPromotional: false,
    currentTier: { minQuantity: 1, maxQuantity: null, amountNet: 10, amountGross: 12 },
    nextTier: null,
    tiers: [],
    ...overrides,
  }
}

function makeSalesCalculationService() {
  return {
    calculateLine: jest.fn(async ({ line }: any) => ({
      line,
      netAmount: Number(line.quantity) * (line.unitPriceNet ?? 0),
      grossAmount: Number(line.quantity) * (line.unitPriceGross ?? 0),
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
        subtotalNetAmount: 20,
        subtotalGrossAmount: 24,
        discountTotalAmount: 0,
        taxTotalAmount: 4,
        grandTotalNetAmount: 20,
        grandTotalGrossAmount: 24,
      },
      metadata: {},
    })),
  }
}

/** Sums `quantity x unitPriceGross` over the lines it is given, so a test can see which line
 * set a totals recompute judged. */
function makeSummingSalesCalculationService() {
  return {
    ...makeSalesCalculationService(),
    calculateDocumentTotals: jest.fn(async ({ lines }: { lines: Array<{ quantity: number; unitPriceGross: number | null }> }) => {
      const gross = lines.reduce((sum, line) => sum + line.quantity * (line.unitPriceGross ?? 0), 0)
      return {
        kind: 'quote',
        currencyCode: 'USD',
        lines: [],
        adjustments: [],
        totals: {
          subtotalNetAmount: gross,
          subtotalGrossAmount: gross,
          discountTotalAmount: 0,
          taxTotalAmount: 0,
          grandTotalNetAmount: gross,
          grandTotalGrossAmount: gross,
        },
        metadata: {},
      }
    }),
  }
}

/** Resolves `cart.reprice` by calling the REAL registered handler directly — same
 * precedent `commands/__tests__/cart.test.ts`'s own `makeFakeCommandBus` already
 * establishes for `cart.get`'s identical internal-dispatch shape. */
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

function makeDefaultCatalogScopedProductService() {
  return {
    loadScopedProducts: jest.fn(async (_em: unknown, ids: string[]) => {
      const result = new Map<string, { id: string; categoryIds: string[]; tagIds: string[]; isActive: boolean }>()
      for (const id of ids) result.set(id, { id, categoryIds: [], tagIds: [], isActive: true })
      return result
    }),
  }
}

function makeCtx(opts: {
  em: unknown
  dataEngine?: unknown
  commandBus?: unknown
  catalogBuyerPricingService?: unknown
  salesCalculationService?: unknown
  promotionsService?: unknown
  catalogScopedProductService?: unknown
}): CommandRuntimeContext {
  const dataEngine = opts.dataEngine ?? makeDataEngine()
  const salesCalculationService = opts.salesCalculationService ?? makeSalesCalculationService()
  return {
    container: {
      resolve: (token: string): any => {
        if (token === 'em') return opts.em
        if (token === 'dataEngine') return dataEngine
        if (token === 'commandBus') return opts.commandBus ?? makeFakeCommandBus()
        if (token === 'catalogBuyerPricingService') {
          return opts.catalogBuyerPricingService ?? { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice()) }
        }
        if (token === 'salesCalculationService') return salesCalculationService
        if (token === 'promotionsService') return opts.promotionsService ?? { evaluate: jest.fn(async () => ({ appliedPromotions: [] })) }
        if (token === 'catalogScopedProductService') return opts.catalogScopedProductService ?? makeDefaultCatalogScopedProductService()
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

function getHandler<I, R>(id: string): CommandHandler<I, R> {
  const handler = commandRegistry.get<I, R>(id)
  if (!handler) throw new Error(`command ${id} not registered`)
  return handler
}

beforeEach(() => {
  jest.clearAllMocks()
  seededCarts = [makeCartFixture()]
  seededCartLines = []
  seededApplications = []
})

describe('cart.lock', () => {
  async function runLockWithRefreshRace(
    mutateOnRefresh: (row: FakeRow) => void,
    ctxOptions: Omit<Parameters<typeof makeCtx>[0], 'em'> = {},
    onLockAcquired?: () => void,
  ): Promise<{ captured: unknown; em: any; result: CartLockResult | undefined }> {
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    let armed = false
    em.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        armed = true
        onLockAcquired?.()
      }
      return [{ locked: true }]
    })
    em.refresh.mockImplementation(async (row: FakeRow) => {
      if (armed) mutateOnRefresh(row)
      return row
    })
    const ctx = makeCtx({ em, ...ctxOptions })
    let captured: unknown
    let result: CartLockResult | undefined
    try {
      result = await handler.execute(
        { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
        ctx,
      )
    } catch (err) {
      captured = err
    }
    return { captured, em, result }
  }

  function lockTransitionCalls(em: any): unknown[][] {
    return em.nativeUpdate.mock.calls.filter(([, , data]: [unknown, unknown, FakeRow]) => data?.status === 'locked')
  }

  it('re-reads the cart inside the advisory lock and refuses when it was locked by a concurrent writer', async () => {
    const { captured, em } = await runLockWithRefreshRace((row) => {
      if (row.id !== CART_ID) return
      row.status = 'locked'
      row.lockedAt = new Date()
      row.lockExpiresAt = new Date(Date.now() + 60_000)
      row.checkoutSessionId = 'other-session'
    })

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect(lockTransitionCalls(em)).toHaveLength(0)
    expect(em.execute).toHaveBeenCalledWith(
      'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
      [`cart:lines:${CART_ID}`],
    )
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.lock.acquired', expect.anything())
  })

  it('reads the lines inside the advisory lock and refuses when one was flagged before the lock was held', async () => {
    seededCartLines = [makeLineFixture()]
    const { captured, em } = await runLockWithRefreshRace(() => undefined, {}, () => {
      seededCartLines[0].flagState = 'product_unavailable'
    })

    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_has_unavailable_lines' })
    expect(lockTransitionCalls(em)).toHaveLength(0)
  })

  it('re-prices and recomputes totals inside the advisory lock from a line committed before the lock was held', async () => {
    seededCartLines = [makeLineFixture({ quantity: '2' })]
    const catalogBuyerPricingService = { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice()) }
    let injected = false
    const { captured, result } = await runLockWithRefreshRace(
      () => undefined,
      { salesCalculationService: makeSummingSalesCalculationService(), catalogBuyerPricingService },
      () => {
        if (injected) return
        injected = true
        seededCartLines.push(makeLineFixture({ id: 'line-2', lineNumber: 2, productId: 'product-2', quantity: '3' }))
      },
    )

    expect(captured).toBeUndefined()
    expect(result?.cart.status).toBe('locked')
    const cartRow = seededCarts.find((row) => row.id === CART_ID)!
    expect((cartRow.totals as Record<string, number>).grandTotalGrossAmount).toBe(60)
    expect(catalogBuyerPricingService.resolveLinePrice).toHaveBeenCalledTimes(2)
  })

  it('never writes prices, promotions or totals when another contender locked the cart first', async () => {
    seededCartLines = [makeLineFixture()]
    const catalogBuyerPricingService = { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice({ amountGross: 99 })) }
    const promotionsService = { evaluate: jest.fn(async () => ({ appliedPromotions: [] })) }
    const totalsBefore = { ...(seededCarts[0].totals as Record<string, number>) }
    const { captured, em } = await runLockWithRefreshRace(
      (row) => {
        if (row.id !== CART_ID) return
        row.status = 'locked'
        row.checkoutSessionId = 'other-session'
      },
      { catalogBuyerPricingService, promotionsService },
    )

    expect((captured as { status: number }).status).toBe(423)
    expect(catalogBuyerPricingService.resolveLinePrice).not.toHaveBeenCalled()
    expect(promotionsService.evaluate).not.toHaveBeenCalled()
    expect(seededCarts[0].totals).toEqual(totalsBefore)
    expect(seededCartLines[0].unitPriceGross).toBe('12')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('returns the warnings of the promotions pass that set the locked totals', async () => {
    const promotionsService = {
      evaluate: jest.fn(async () => ({
        appliedPromotions: [
          { promotionId: 'promo-gift', effects: [{ type: 'ADD_FREE_ITEM', productId: 'gift-missing', variantId: null, quantity: 1 }] },
        ],
      })),
    }
    const { captured, result } = await runLockWithRefreshRace(() => undefined, { promotionsService })

    expect(captured).toBeUndefined()
    expect(promotionsService.evaluate).toHaveBeenCalledTimes(1)
    expect(result?.warnings).toEqual([{ code: 'product_unavailable', productId: 'gift-missing', variantId: null }])
  })

  it('answers 409 cart_lock_conflict, rolls back and emits nothing when the guarded active -> locked update matches no row', async () => {
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    const realNativeUpdate = em.nativeUpdate.getMockImplementation()
    em.nativeUpdate.mockImplementation(async (entity: unknown, where: Record<string, unknown>, data: FakeRow) => {
      if (data?.status === 'locked') return 0
      return realNativeUpdate(entity, where, data)
    })
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })
    emitCartEventMock.mockClear()

    let captured: unknown
    try {
      await handler.execute(
        { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
        ctx,
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_lock_conflict' })
    expect(em.rollback).toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.lock.acquired', expect.anything())
    expect(seededCarts.find((row) => row.id === CART_ID)!.status).toBe('active')
  })

  it.each([
    ['locked by another session', { status: 'locked', checkoutSessionId: 'winner-session' }, 423, { code: 'cart_locked', checkoutSessionId: 'winner-session' }],
    ['merged', { status: 'merged' }, 409, { code: 'cart_not_active', status: 'merged' }],
    ['abandoned', { status: 'abandoned' }, 409, { code: 'cart_lock_conflict' }],
    ['locked by this same session', { status: 'locked', checkoutSessionId: 'checkout-session-1', lockExpiresAt: new Date(Date.now() + 60_000) }, 409, { code: 'cart_lock_conflict' }],
  ] as const)('answers a lost compare-and-set by the row found on the re-read: %s', async (_name, rowFound, status, body) => {
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    em.nativeUpdate.mockImplementation(async (_entity: unknown, _where: Record<string, unknown>, data: FakeRow) => {
      if (data?.status !== 'locked') return 0
      Object.assign(seededCarts[0], rowFound)
      return 0
    })

    let captured: unknown
    try {
      await handler.execute(
        { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
        makeCtx({ em }),
      )
    } catch (err) {
      captured = err
    }

    expect((captured as { status: number }).status).toBe(status)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject(body)
    expect(em.rollback).toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.lock.acquired', expect.anything())
  })

  it('backs off and retries when the cart lock is busy, never re-checking or transitioning before it is held', async () => {
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    let tryLockCalls = 0
    em.execute.mockImplementation(async (sql: string) => {
      if (!sql.includes('pg_try_advisory_xact_lock')) return [{ locked: true }]
      tryLockCalls += 1
      return [{ locked: tryLockCalls > 1 }]
    })

    const result = await handler.execute(
      { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
      makeCtx({ em }),
    )

    expect(tryLockCalls).toBe(2)
    expect(lockTransitionCalls(em)).toHaveLength(1)
    expect(result.cart.status).toBe('locked')
  })

  it('succeeds on a clean cart: sets status/lockedAt/lockExpiresAt/checkoutSessionId, and re-prices with trigger "lock" under the lock', async () => {
    seededCartLines = [makeLineFixture()]
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    const commandBus = makeFakeCommandBus()
    const order: string[] = []
    em.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) order.push('lock')
      return [{ locked: true }]
    })
    const catalogBuyerPricingService = {
      resolveLinePrice: jest.fn(async () => {
        order.push('reprice')
        return makeResolvedLinePrice()
      }),
    }
    const ctx = makeCtx({ em, commandBus, catalogBuyerPricingService })

    const result = await handler.execute(
      { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
      ctx,
    )

    expect(result.cart.status).toBe('locked')
    expect(result.cart.checkoutSessionId).toBe('checkout-session-1')
    expect(result.cart.lockedAt).toBeInstanceOf(Date)
    expect(result.cart.lockExpiresAt).toBeInstanceOf(Date)
    expect(result.cart.lockExpiresAt!.getTime() - result.cart.lockedAt!.getTime()).toBe(resolveCartLockTimeoutMs())

    const cartRow = seededCarts.find((row) => row.id === CART_ID)!
    expect(cartRow.status).toBe('locked')
    expect(cartRow.checkoutSessionId).toBe('checkout-session-1')

    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(order).toEqual(['lock', 'reprice'])

    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.lock.acquired',
      expect.objectContaining({ cartId: CART_ID, checkoutSessionId: 'checkout-session-1' }),
    )
  })

  // Documented mechanics (Step 7.5): after the forced re-price dispatch settles, `cart.lock`
  // re-reads every non-deleted `CartLine` and refuses with 409 if ANY carries a non-null
  // `flag_state` — exercised here by letting §6a.2's whole-cart re-visibility pass (gated to
  // `trigger: 'lock'` by this step's own extension of `commands/cart.ts`) actually flag a
  // line, rather than pre-seeding `flagState` directly (which `cart.reprice`'s own
  // re-visibility pass could otherwise just as easily clear again before `cart.lock` ever
  // gets to check).
  it('refuses with 409 cart_has_unavailable_lines, keeping the flag, when the forced re-price flags a line', async () => {
    seededCarts = [makeCartFixture({ channel: 'storefront' })]
    seededCartLines = [makeLineFixture()]
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    const catalogScopedProductService = {
      // product-1's category does not match the restrictive scope below.
      loadScopedProducts: jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: ['cat-wholesale'], tagIds: [], isActive: true }]])),
    }
    const ctx = makeCtx({ em, catalogScopedProductService })

    const routeContext = makeRouteContext({ assortmentScope: [{ categoryIds: ['cat-retail'] }] as any })

    let captured: unknown
    try {
      await handler.execute(
        { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1', routeContext },
        ctx,
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_has_unavailable_lines' })
    // The cart must NOT have been locked — the 409 is a refusal, not a partial commit.
    expect(seededCarts.find((row) => row.id === CART_ID)!.status).toBe('active')
    expect(seededCartLines[0].flagState).toBe('product_unavailable')
  })

  it('refuses a re-lock attempt against an already-locked cart with 423 cart_locked, not a generic error', async () => {
    seededCarts = [makeCartFixture({ status: 'locked', checkoutSessionId: 'existing-session' })]
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'new-session' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_locked', checkoutSessionId: 'existing-session' })
  })

})

describe('cart.unlock', () => {
  it('clears the lock columns and restores status to active', async () => {
    seededCarts = [makeCartFixture({ status: 'locked', lockedAt: new Date('2026-03-01T00:00:00.000Z'), lockExpiresAt: new Date('2026-03-01T00:30:00.000Z'), checkoutSessionId: 'checkout-session-1' })]
    const handler = getHandler<CartUnlockInput, CartUnlockResult>('cart.unlock')
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, ctx)

    expect(result.cart.status).toBe('active')
    expect(result.cart.lockedAt).toBeNull()
    expect(result.cart.lockExpiresAt).toBeNull()
    expect(result.cart.checkoutSessionId).toBeNull()

    const cartRow = seededCarts.find((row) => row.id === CART_ID)!
    expect(cartRow.status).toBe('active')
    expect(cartRow.lockedAt).toBeNull()
    expect(cartRow.lockExpiresAt).toBeNull()
    expect(cartRow.checkoutSessionId).toBeNull()

    expect(emitCartEventMock).toHaveBeenCalledWith('cart.lock.released', expect.objectContaining({ cartId: CART_ID }))
  })

  it('refuses to unlock a cart that is not currently locked with the generic 404', async () => {
    seededCarts = [makeCartFixture({ status: 'active' })]
    const handler = getHandler<CartUnlockInput, CartUnlockResult>('cart.unlock')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
  })
})

describe('cart.markConverted', () => {
  it('sets status to converted and stamps resolvedAt', async () => {
    seededCarts = [makeCartFixture({ status: 'locked', checkoutSessionId: 'checkout-session-1' })]
    const handler = getHandler<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, ctx)

    expect(result.cart.status).toBe('converted')
    expect(result.cart.resolvedAt).toBeInstanceOf(Date)

    const cartRow = seededCarts.find((row) => row.id === CART_ID)!
    expect(cartRow.status).toBe('converted')
    expect(cartRow.resolvedAt).toBeInstanceOf(Date)

    expect(emitCartEventMock).toHaveBeenCalledWith('cart.cart.converted', expect.objectContaining({ cartId: CART_ID }))
  })

  // Terminal (§3.1a: "no command mutates a converted cart"): a second `cart.markConverted`
  // call against an already-converted cart is refused with the SAME generic 404 every other
  // non-locked status gets — there is no dedicated "already converted" signal in §15a's
  // error-code catalogue, so this is the documented judgment call for what "refused" means
  // here (see `commands/lock.ts`'s own comment on `markConvertedCommand`).
  it('is terminal: a second call against an already-converted cart is refused with the generic 404', async () => {
    seededCarts = [makeCartFixture({ status: 'converted', resolvedAt: new Date('2026-03-01T00:00:00.000Z') })]
    const handler = getHandler<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
  })

  it('refuses converting a cart that is not currently locked with the generic 404', async () => {
    seededCarts = [makeCartFixture({ status: 'active' })]
    const handler = getHandler<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
  })
})

type LockAttempt = {
  result?: CartLockResult
  error?: { status: number; body?: Record<string, unknown> }
  em: any
  catalogBuyerPricingService: { resolveLinePrice: jest.Mock }
  promotionsService: { evaluate: jest.Mock }
}

async function attemptLock(input: Partial<CartLockInput> = {}, em: any = makeEm()): Promise<LockAttempt> {
  const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
  const catalogBuyerPricingService = { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice()) }
  const promotionsService = { evaluate: jest.fn(async () => ({ appliedPromotions: [] })) }
  const ctx = makeCtx({ em, catalogBuyerPricingService, promotionsService })
  try {
    const result = await handler.execute(
      { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1', ...input },
      ctx,
    )
    return { result, em, catalogBuyerPricingService, promotionsService }
  } catch (err) {
    if (!isCrudHttpError(err)) throw err
    return { error: err as LockAttempt['error'], em, catalogBuyerPricingService, promotionsService }
  }
}

function seedLockedCart(overrides: FakeRow = {}): FakeRow {
  const lockedAt = new Date(Date.now() - 5 * 60_000)
  const row = makeCartFixture({
    status: 'locked',
    lockedAt,
    lockExpiresAt: new Date(Date.now() + 10 * 60_000),
    checkoutSessionId: 'checkout-session-1',
    lockPurpose: 'order',
    updatedAt: lockedAt,
    ...overrides,
  })
  seededCarts = [row]
  seededCartLines = [makeLineFixture()]
  return row
}

function expectNoRepriceOrVisibility(attempt: LockAttempt): void {
  expect(attempt.catalogBuyerPricingService.resolveLinePrice).not.toHaveBeenCalled()
  expect(attempt.promotionsService.evaluate).not.toHaveBeenCalled()
  expect(mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CartLine)).toHaveLength(0)
}

describe('cart.lock lockTtlMs (TC-CART-LOCK-02)', () => {
  it('keeps resolveCartLockTimeoutMs() when no lockTtlMs is sent', async () => {
    const attempt = await attemptLock()
    expect(attempt.result!.cart.lockExpiresAt!.getTime() - attempt.result!.cart.lockedAt!.getTime()).toBe(resolveCartLockTimeoutMs())
  })

  it.each([MIN_LOCK_TTL_MS, 45 * 60_000, MAX_LOCK_TTL_MS])('locks for the given lockTtlMs %d', async (lockTtlMs) => {
    const attempt = await attemptLock({ lockTtlMs })
    expect(attempt.result!.extended).toBe(false)
    expect(attempt.result!.cart.lockExpiresAt!.getTime() - attempt.result!.cart.lockedAt!.getTime()).toBe(lockTtlMs)
  })

  it.each([MIN_LOCK_TTL_MS - 1, MAX_LOCK_TTL_MS + 1, 0, -60_000, Number.NaN, Number.POSITIVE_INFINITY])(
    'answers 400 invalid_lock_ttl_ms for %d before taking the cart lock or writing anything',
    async (lockTtlMs) => {
      const attempt = await attemptLock({ lockTtlMs })
      expect(attempt.error?.status).toBe(400)
      expect(attempt.error?.body).toMatchObject({ code: 'invalid_lock_ttl_ms' })
      expect(attempt.em.execute).not.toHaveBeenCalled()
      expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
      expect(seededCarts[0].status).toBe('active')
    },
  )
})

describe('idempotent extend (C1/X15)', () => {
  it('extends a live lock of the same session under the cart lock: extended: true, new expiry, cart.lock.extended, nothing else runs', async () => {
    const row = seedLockedCart()
    const before = row.lockExpiresAt.getTime()

    const attempt = await attemptLock({ lockTtlMs: 2 * 60 * 60_000 })

    expect(attempt.result!.extended).toBe(true)
    expect(attempt.result!.priceChanges).toEqual([])
    expect(row.status).toBe('locked')
    expect(row.checkoutSessionId).toBe('checkout-session-1')
    expect(row.lockExpiresAt.getTime()).toBeGreaterThan(before)
    expect(row.lockExpiresAt.getTime() - Date.now()).toBeGreaterThan(2 * 60 * 60_000 - 5_000)
    expect(attempt.result!.cart.lockExpiresAt).toEqual(row.lockExpiresAt)
    expect(attempt.em.execute).toHaveBeenCalledWith(
      'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
      [`cart:lines:${CART_ID}`],
    )
    expect(attempt.em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ id: CART_ID, status: 'locked', checkoutSessionId: 'checkout-session-1', lockExpiresAt: { $gt: expect.any(Date) } }),
      expect.objectContaining({ lockExpiresAt: expect.any(Date) }),
    )
    expectNoRepriceOrVisibility(attempt)
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.lock.extended', {
      cartId: CART_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      checkoutSessionId: 'checkout-session-1',
    })
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.lock.acquired', expect.anything())
  })

  it('extends a storefront cart without a route context', async () => {
    seedLockedCart({ channel: 'storefront', storeId: 'store-1' })
    const attempt = await attemptLock()
    expect(attempt.result!.extended).toBe(true)
    expectNoRepriceOrVisibility(attempt)
  })

  it('answers 423 cart_locked to another session and leaves its lock unchanged', async () => {
    const row = seedLockedCart({ checkoutSessionId: 'other-session' })
    const snapshot = { ...row }

    const attempt = await attemptLock()

    expect(attempt.error?.status).toBe(423)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_locked', checkoutSessionId: 'other-session' })
    expect(row).toEqual(snapshot)
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('emits nothing when the conditional extend write matches no row', async () => {
    seedLockedCart()
    const em = makeEm()
    em.nativeUpdate.mockImplementation(async () => 0)
    const attempt = await attemptLock({ extendOnly: true }, em)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_lock_lost' })
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })
})

describe('cart.lock extendOnly (TC-CART-LOCK-09, D-R5-CA11)', () => {
  it.each(['pos', 'storefront'])('extends the live lock this session holds on a %s cart', async (channel) => {
    seedLockedCart({ channel })
    const attempt = await attemptLock({ extendOnly: true })
    expect(attempt.result!.extended).toBe(true)
    expectNoRepriceOrVisibility(attempt)
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.lock.extended', expect.objectContaining({ checkoutSessionId: 'checkout-session-1' }))
  })

  it.each([
    ['a lapsed lock not yet swept', { lockExpiresAt: new Date(Date.now() - 1_000) }],
    ['a swept cart', { status: 'active', lockedAt: null, lockExpiresAt: null, checkoutSessionId: null, lockPurpose: null }],
    ["another session's live lock", { checkoutSessionId: 'other-session' }],
    ['a converted cart', { status: 'converted' }],
    ['a storefront cart whose lock lapsed', { channel: 'storefront', lockExpiresAt: new Date(Date.now() - 1_000) }],
  ])('answers 409 cart_lock_lost on %s and changes nothing', async (_label, overrides) => {
    const row = seedLockedCart(overrides as FakeRow)
    const snapshot = { ...row }

    const attempt = await attemptLock({ extendOnly: true })

    expect(attempt.error?.status).toBe(409)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_lock_lost' })
    expect(row).toEqual(snapshot)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expectNoRepriceOrVisibility(attempt)
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('answers the uniform 404 for an unknown cart', async () => {
    seededCarts = []
    const attempt = await attemptLock({ extendOnly: true })
    expect(attempt.error?.status).toBe(404)
  })
})

describe('cart.lock status answers (TC-CART-LOCK-08, D-R5-CA2)', () => {
  it('reactivates an abandoned basket under the cart lock, extends expires_at and locks it', async () => {
    const abandonedExpiry = new Date(Date.now() - 60_000)
    seededCarts = [makeCartFixture({ status: 'abandoned', resolvedAt: new Date(Date.now() - 3_600_000), expiresAt: abandonedExpiry })]
    seededCartLines = [makeLineFixture()]
    const em = makeEm()
    const order: string[] = []
    em.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) order.push('cart-lock')
      return [{ locked: true }]
    })
    const realNativeUpdate = em.nativeUpdate.getMockImplementation()
    em.nativeUpdate.mockImplementation(async (entity: unknown, where: Record<string, unknown>, data: FakeRow) => {
      order.push(`${String(where.status)}->${String(data.status)}`)
      return realNativeUpdate(entity, where, data)
    })

    const attempt = await attemptLock({}, em)

    expect(attempt.result!.extended).toBe(false)
    expect(attempt.result!.cart.status).toBe('locked')
    expect(order).toEqual(['cart-lock', 'abandoned->active', 'active->locked'])
    expect(seededCarts[0].resolvedAt).toBeNull()
    expect(seededCarts[0].expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(attempt.catalogBuyerPricingService.resolveLinePrice).toHaveBeenCalled()
  })

  it('returns priceChanges and the no_longer_valid warning when a reactivated basket lost its code reservation (D-R5-CA5)', async () => {
    seededCarts = [makeCartFixture({ status: 'abandoned' })]
    seededCartLines = [makeLineFixture({ unitPriceGross: '11', unitPriceNet: '9' })]
    seededApplications = [
      { id: 'application-1', cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, promotionId: 'promo-code', codeId: 'code-1', cartLineId: null, effect: {} },
    ]
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const promotionsService = {
      evaluate: jest.fn(async () => ({ appliedPromotions: [] })),
      extendReservation: jest.fn(async () => undefined),
    }

    const result = await handler.execute(
      { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
      makeCtx({ em: makeEm(), promotionsService }),
    )

    expect(result.cart.status).toBe('locked')
    expect(promotionsService.extendReservation).toHaveBeenCalledWith('code-1', CART_ID)
    expect(result.priceChanges.length).toBeGreaterThan(0)
    expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'promotion_no_longer_valid', promotionId: 'promo-code' })]))
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.promotion.no_longer_valid', expect.objectContaining({ cartId: CART_ID, promotionId: 'promo-code' }))
  })

  it.each(['merged', 'expired', 'converted'])('answers 409 cart_not_active with status %s before taking the cart lock', async (status) => {
    seededCarts = [makeCartFixture({ status })]
    const attempt = await attemptLock()
    expect(attempt.error?.status).toBe(409)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_not_active', status })
    expect(attempt.em.execute).not.toHaveBeenCalled()
  })

  it.each(['merged', 'expired', 'converted'])('answers 409 cart_not_active with status %s when the in-lock re-read finds it', async (status) => {
    seededCartLines = [makeLineFixture()]
    const em = makeEm()
    em.refresh.mockImplementation(async (row: FakeRow) => {
      row.status = status
      return row
    })
    const attempt = await attemptLock({}, em)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_not_active', status })
    expect(attempt.catalogBuyerPricingService.resolveLinePrice).not.toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })
})

describe('cart.lock on a lapsed lock of the same session (§9.1 lapsed-lock table, TC-CART-LOCK-09 default path)', () => {
  it('runs the full fresh lock, never an extend, and replaces the lapsed lock columns', async () => {
    const lapsedExpiry = new Date(Date.now() - 1_000)
    const row = seedLockedCart({ lockExpiresAt: lapsedExpiry, lockPurpose: 'quote' })

    const attempt = await attemptLock({ purpose: 'order' })

    expect(attempt.result!.extended).toBe(false)
    expect(attempt.catalogBuyerPricingService.resolveLinePrice).toHaveBeenCalled()
    expect(attempt.promotionsService.evaluate).toHaveBeenCalled()
    expect(row.status).toBe('locked')
    expect(row.lockExpiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(row.lockPurpose).toBe('order')
    expect(attempt.em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ status: 'locked', checkoutSessionId: 'checkout-session-1', lockExpiresAt: { $lte: expect.any(Date) } }),
      expect.objectContaining({ status: 'locked', lockPurpose: 'order' }),
    )
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.lock.acquired', expect.anything())
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.lock.extended', expect.anything())
  })

  it('leaves the lapsed row unchanged when the fresh lock is refused', async () => {
    const row = seedLockedCart({ channel: 'storefront', lockExpiresAt: new Date(Date.now() - 1_000) })
    const before = { status: row.status, checkoutSessionId: row.checkoutSessionId, lockExpiresAt: row.lockExpiresAt, lockPurpose: row.lockPurpose }
    const catalogScopedProductService = {
      loadScopedProducts: jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: ['cat-wholesale'], tagIds: [], isActive: true }]])),
    }
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    let captured: unknown
    try {
      await handler.execute(
        {
          cartId: CART_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          checkoutSessionId: 'checkout-session-1',
          routeContext: makeRouteContext({ assortmentScope: [{ categoryIds: ['cat-retail'] }] as any }),
        },
        makeCtx({ em: makeEm(), catalogScopedProductService }),
      )
    } catch (err) {
      captured = err
    }
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_has_unavailable_lines' })
    expect({ status: row.status, checkoutSessionId: row.checkoutSessionId, lockExpiresAt: row.lockExpiresAt, lockPurpose: row.lockPurpose }).toEqual(before)
  })

  it('takes the fresh lock when a live lock lapses between the pre-check and the in-lock re-read', async () => {
    const row = seedLockedCart()
    const em = makeEm()
    let refreshes = 0
    em.refresh.mockImplementation(async (target: FakeRow) => {
      refreshes += 1
      if (refreshes === 1) target.lockExpiresAt = new Date(Date.now() - 1_000)
      return target
    })

    const attempt = await attemptLock({}, em)

    expect(attempt.result!.extended).toBe(false)
    expect(attempt.catalogBuyerPricingService.resolveLinePrice).toHaveBeenCalled()
    expect(row.lockExpiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.lock.extended', expect.anything())
  })

  it("answers 423 to another session's lapsed lock until it is swept", async () => {
    seedLockedCart({ checkoutSessionId: 'other-session', lockExpiresAt: new Date(Date.now() - 1_000) })
    const attempt = await attemptLock()
    expect(attempt.error?.status).toBe(423)
  })
})

describe('cart.lock purpose (TC-CART-LOCK-07, D-R5-CA3)', () => {
  it('writes lock_purpose order by default', async () => {
    await attemptLock()
    expect(seededCarts[0].lockPurpose).toBe('order')
  })

  it('writes lock_purpose quote for a quote lock', async () => {
    await attemptLock({ purpose: 'quote' })
    expect(seededCarts[0].lockPurpose).toBe('quote')
  })

  it('keeps the stored purpose on an extend', async () => {
    const row = seedLockedCart({ lockPurpose: 'quote' })
    const attempt = await attemptLock({ purpose: 'order' })
    expect(attempt.result!.extended).toBe(true)
    expect(row.lockPurpose).toBe('quote')
  })
})
