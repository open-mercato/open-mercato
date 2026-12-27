jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/logger')
  return {
    ...actual,
    createLogger: (namespace: string, options?: unknown) => {
      const logger = actual.createLogger(namespace, options)
      return { ...logger, warn: (...args: unknown[]) => mockSessionBindingWarn(...args) }
    },
  }
})

type FakeRow = Record<string, any>

function compareDates(actual: unknown, operator: string, expected: unknown): boolean {
  if (!(actual instanceof Date) || !(expected instanceof Date)) return false
  if (operator === '$gt') return actual.getTime() > expected.getTime()
  if (operator === '$lt') return actual.getTime() < expected.getTime()
  if (operator === '$lte') return actual.getTime() <= expected.getTime()
  return false
}

function matchesOperator(actual: unknown, operator: string, operand: unknown): boolean {
  if (operator === '$in') return (operand as unknown[]).includes(actual)
  if (operator === '$ne') return (actual ?? null) !== operand
  return compareDates(actual, operator, operand)
}

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      return Object.entries(value as Record<string, unknown>).every(([operator, operand]) =>
        matchesOperator(row[key], operator, operand),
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
import { createMoney, restoreMoney } from '@open-mercato/shared/lib/money'
import { Cart, CartLine, CartPromotionApplication } from '../../data/entities'
import type { ResolvedCartRouteContext } from '../../lib/routeContext'
import { resolveCartLockTimeoutMs } from '../../lib/sweepConfig'
import { emitCartEvent as mockedEmitCartEvent } from '../../events'
import { repriceCartCommand } from '../cart'
import type { CartRepriceInput, CartRepriceResult } from '../cart'
import { MAX_LOCK_TTL_MS, MIN_LOCK_TTL_MS, freshLockNeedsRouteContext } from '../lock'
import { recordSessionBindingCaller, resolveSessionBindingCaller } from '../../lib/sessionBinding'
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
    checkoutAttempt: null,
    convertedCheckoutAttempt: null,
    convertedDocumentId: null,
    convertedDocumentKind: null,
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
  const transactionState = { active: false }
  const em = {
    fork: jest.fn(),
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    create: jest.fn((_ctor: unknown, data: FakeRow) => ({ id: `generated-${Math.random().toString(36).slice(2)}`, ...data })),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => {
      transactionState.active = true
    }),
    commit: jest.fn(async () => {
      transactionState.active = false
    }),
    rollback: jest.fn(async () => {
      transactionState.active = false
    }),
    isInTransaction: jest.fn(() => transactionState.active),
    // `cart.lock` takes `cart:lines:<cartId>` through `withCartLineMutationLock` and moves
    // `active -> locked` with a `nativeUpdate` guarded on `status = 'active'`. The mock
    // mutates the SAME `seededCarts` row `findOneWithDecryption` returned as `cart`, so
    // `refresh` returning the row unchanged is a faithful no-op.
    execute: jest.fn(async (_sql: string, _params?: unknown[]) => [{ locked: true }]),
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
  storeContextService?: unknown
  customerGroupsService?: unknown
  customerPurchaseApprovalServiceFactory?: unknown
  customerPurchaseApprovalService?: unknown
  cartQuoteConversionApprovalPolicy?: unknown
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
        if (token === 'storeContextService') return opts.storeContextService
        if (token === 'customerGroupsService') return opts.customerGroupsService
        if (token === 'customerPurchaseApprovalServiceFactory') return opts.customerPurchaseApprovalServiceFactory
        if (token === 'customerPurchaseApprovalService') return opts.customerPurchaseApprovalService
        if (token === 'cartQuoteConversionApprovalPolicy') return opts.cartQuoteConversionApprovalPolicy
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

  it('refuses to lock when the cart currency changed after looking up its precision', async () => {
    const { captured, em } = await runLockWithRefreshRace((row) => {
      if (row.id === CART_ID) row.currencyCode = 'JPY'
    })

    expect(captured).toMatchObject({ status: 409, body: { code: 'cart_currency_changed' } })
    expect(lockTransitionCalls(em)).toHaveLength(0)
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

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
      { tenantId: TENANT_ID, organizationId: ORG_ID },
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
    seededCarts = [makeCartFixture({ channel: 'storefront', storeId: 'store-1' })]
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

const mockSessionBindingWarn = jest.fn()

function sessionBindingWarnings(command: string): unknown[][] {
  return mockSessionBindingWarn.mock.calls.filter(
    ([message, meta]) => message === 'cart.session_binding.missing' && (meta as { command?: string })?.command === command,
  )
}

function seedHeldLock(overrides: FakeRow = {}): FakeRow {
  const row = makeCartFixture({
    status: 'locked',
    lockedAt: new Date(Date.now() - 60_000),
    lockExpiresAt: new Date(Date.now() + 10 * 60_000),
    checkoutSessionId: 'checkout-session-1',
    lockPurpose: 'order',
    email: 'buyer@example.com',
    ...overrides,
  })
  seededCarts = [row]
  return row
}

async function attemptRelease<I, R>(
  commandId: 'cart.unlock' | 'cart.markConverted',
  input: Partial<I> = {},
): Promise<{ result?: R; error?: { status: number; body?: Record<string, unknown> }; em: ReturnType<typeof makeEm> }> {
  const handler = getHandler<I, R>(commandId)
  const em = makeEm()
  try {
    const result = await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, ...input } as I, makeCtx({ em }))
    return { result, em }
  } catch (err) {
    if (!isCrudHttpError(err)) throw err
    return { error: err as { status: number; body?: Record<string, unknown> }, em }
  }
}

describe('cart.unlock session binding (TC-CART-LOCK-03, TC-CART-LOCK-10, D-R5-CA13)', () => {
  it('without checkoutSessionId keeps the Release 4 behaviour and logs cart.session_binding.missing once per caller and process', async () => {
    seedHeldLock()
    const first = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock')
    expect(first.result!.cart.status).toBe('active')
    seedHeldLock({ checkoutSessionId: 'another-session' })
    const second = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock')
    expect(second.result!.cart.status).toBe('active')

    expect(sessionBindingWarnings('cart.unlock')).toHaveLength(1)
    const [, meta] = sessionBindingWarnings('cart.unlock')[0]
    expect(meta).toEqual({ event: 'cart.session_binding.missing', command: 'cart.unlock', callerModule: 'unknown', cartId: CART_ID })
  })

  it('unlocks under the cart lock with the matching session and clears every lock column', async () => {
    const row = seedHeldLock({ lockPurpose: 'quote' })

    const attempt = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock', { checkoutSessionId: 'checkout-session-1' })

    expect(attempt.result!.cart.status).toBe('active')
    expect(row).toMatchObject({ status: 'active', lockedAt: null, lockExpiresAt: null, checkoutSessionId: null, lockPurpose: null })
    expect(attempt.em.execute).toHaveBeenCalledWith(
      'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
      [`cart:lines:${CART_ID}`],
    )
    expect(attempt.em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ id: CART_ID, status: 'locked', checkoutSessionId: 'checkout-session-1' }),
      expect.objectContaining({ status: 'active', lockPurpose: null }),
    )
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.lock.released',
      expect.objectContaining({ cartId: CART_ID }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(sessionBindingWarnings('cart.unlock')).toHaveLength(0)
  })

  it('unlocks a lapsed lock that is not yet swept, as the sweeper would', async () => {
    const row = seedHeldLock({ lockExpiresAt: new Date(Date.now() - 1_000) })
    const attempt = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock', { checkoutSessionId: 'checkout-session-1' })
    expect(attempt.result!.cart.status).toBe('active')
    expect(row.checkoutSessionId).toBeNull()
  })

  it.each([
    ['a mismatched session', { checkoutSessionId: 'other-session' }],
    ['an unlocked (swept) cart', { status: 'active', lockedAt: null, lockExpiresAt: null, checkoutSessionId: null, lockPurpose: null }],
    ['a converted cart', { status: 'converted' }],
  ])('answers the uniform 404 for %s and changes nothing', async (_label, overrides) => {
    const row = seedHeldLock(overrides as FakeRow)
    const snapshot = { ...row }
    const attempt = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock', { checkoutSessionId: 'checkout-session-1' })
    expect(attempt.error?.status).toBe(404)
    expect(row).toEqual(snapshot)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })
})

describe('cart.markConverted session binding and purpose (TC-CART-LOCK-03, TC-CART-LOCK-07, TC-CART-LOCK-10)', () => {
  it('without checkoutSessionId keeps the Release 4 behaviour, lapsed lock included, and warns once', async () => {
    seedHeldLock({ lockExpiresAt: new Date(Date.now() - 1_000) })
    const first = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    expect(first.result!.cart.status).toBe('converted')
    seedHeldLock()
    await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    expect(sessionBindingWarnings('cart.markConverted')).toHaveLength(1)
  })

  it('converts the live lock of the matching session under the cart lock and keeps the lock purpose', async () => {
    const row = seedHeldLock()

    const attempt = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', {
      checkoutSessionId: 'checkout-session-1',
      salesOrderId: '00000000-0000-4000-8000-00000000a001',
    })

    expect(attempt.result!.cart.status).toBe('converted')
    expect(row.status).toBe('converted')
    expect(row.resolvedAt).toBeInstanceOf(Date)
    expect(row.checkoutSessionId).toBe('checkout-session-1')
    expect(row.lockPurpose).toBe('order')
    expect(attempt.em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ status: 'locked', checkoutSessionId: 'checkout-session-1', lockExpiresAt: { $gt: expect.any(Date) } }),
      expect.objectContaining({ status: 'converted' }),
    )
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.cart.converted',
      expect.objectContaining({ cartId: CART_ID }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it.each([
    ['a mismatched session', { checkoutSessionId: 'other-session' }],
    ['a lapsed lock not yet swept', { lockExpiresAt: new Date(Date.now() - 1_000) }],
    ['a swept cart', { status: 'active', lockedAt: null, lockExpiresAt: null, checkoutSessionId: null, lockPurpose: null }],
    ['an already converted cart', { status: 'converted', resolvedAt: new Date('2026-03-01T00:00:00.000Z') }],
  ])('answers the uniform 404 for %s, writes nothing and never 409 cart_lock_lost', async (_label, overrides) => {
    const row = seedHeldLock(overrides as FakeRow)
    const snapshot = { ...row }
    const attempt = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', {
      checkoutSessionId: 'checkout-session-1',
      salesOrderId: '00000000-0000-4000-8000-00000000a001',
    })
    expect(attempt.error?.status).toBe(404)
    expect(row).toEqual(snapshot)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it.each([
    ['an order on a quote lock', 'quote', { salesOrderId: '00000000-0000-4000-8000-00000000a001' }],
    ['a quote on an order lock', 'order', { salesQuoteId: '00000000-0000-4000-8000-00000000b001' }],
  ])('answers 409 cart_lock_purpose_mismatch for %s and writes nothing', async (_label, lockPurpose, outcome) => {
    const row = seedHeldLock({ lockPurpose })
    const snapshot = { ...row }
    const attempt = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', {
      checkoutSessionId: 'checkout-session-1',
      ...outcome,
    })
    expect(attempt.error?.status).toBe(409)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_lock_purpose_mismatch' })
    expect(row).toEqual(snapshot)
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it.each([
    ['a quote on a quote lock', 'quote', { salesQuoteId: '00000000-0000-4000-8000-00000000b001' }],
    ['an order on a lock from before lock_purpose existed', null, { salesOrderId: '00000000-0000-4000-8000-00000000a001' }],
  ])('converts %s', async (_label, lockPurpose, outcome) => {
    seedHeldLock({ lockPurpose })
    const attempt = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', {
      checkoutSessionId: 'checkout-session-1',
      ...outcome,
    })
    expect(attempt.result!.cart.status).toBe('converted')
  })
})

describe('cart.session_binding.missing caller attribution', () => {
  it('names the module a cartService call recorded for the context, after the awaits that drop its frame', async () => {
    seedHeldLock()
    const handler = getHandler<CartUnlockInput, CartUnlockResult>('cart.unlock')
    const ctx = makeCtx({ em: makeEm() })
    recordSessionBindingCaller(ctx, 'Error\n    at submit (/repo/packages/checkout/src/modules/checkout/lib/submit.ts:1:1)')

    await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, ctx)

    const recorded = mockSessionBindingWarn.mock.calls.find(
      ([message, meta]) => message === 'cart.session_binding.missing' && (meta as { callerModule?: string }).callerModule === 'checkout',
    )
    expect(recorded?.[1]).toEqual({ event: 'cart.session_binding.missing', command: 'cart.unlock', callerModule: 'checkout', cartId: CART_ID })
  })
})

describe('resolveSessionBindingCaller', () => {
  it('names the first module outside cart on the stack', () => {
    const stack = [
      'Error',
      '    at warn (/repo/packages/cart/src/modules/cart/commands/lock.ts:10:1)',
      '    at execute (/repo/packages/shared/dist/lib/commands/command-bus.js:5:1)',
      '    at async submit (/repo/node_modules/@open-mercato/checkout/dist/modules/checkout/lib/submit.js:1:1)',
    ].join('\n')
    expect(resolveSessionBindingCaller(stack)).toBe('checkout')
    expect(resolveSessionBindingCaller('Error\n    at x (/repo/node_modules/jest-circus/build/run.js:1:1)')).toBe('unknown')
    expect(resolveSessionBindingCaller(undefined)).toBe('unknown')
  })
})

type LockAttempt = {
  result?: CartLockResult
  error?: { status: number; body?: Record<string, unknown> }
  em: ReturnType<typeof makeEm>
  catalogBuyerPricingService: { resolveLinePrice: jest.Mock }
  promotionsService: { evaluate: jest.Mock }
}

async function attemptLock(
  input: Partial<CartLockInput> = {},
  em = makeEm(),
  ctxOptions: { storeContextService?: unknown; catalogBuyerPricingService?: { resolveLinePrice: jest.Mock } } = {},
): Promise<LockAttempt> {
  const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
  const catalogBuyerPricingService = ctxOptions.catalogBuyerPricingService ?? { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice()) }
  const promotionsService = { evaluate: jest.fn(async () => ({ appliedPromotions: [] })) }
  const ctx = makeCtx({ em, catalogBuyerPricingService, promotionsService, storeContextService: ctxOptions.storeContextService })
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
    }, { tenantId: TENANT_ID, organizationId: ORG_ID })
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
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.lock.extended',
      expect.objectContaining({ checkoutSessionId: 'checkout-session-1' }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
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
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.lock.acquired',
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.lock.extended', expect.anything())
  })

  it('leaves the lapsed row unchanged when the fresh lock is refused', async () => {
    const row = seedLockedCart({ channel: 'storefront', storeId: 'store-1', lockExpiresAt: new Date(Date.now() - 1_000) })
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
          routeContext: makeRouteContext({ assortmentScope: [{ categoryIds: ['cat-retail'] }] }),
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

describe('cart.markConverted pending approval (§9a.4, RL-37, I9)', () => {
  const SESSION = 'checkout-session-1'
  const QUOTE_ID = '00000000-0000-4000-8000-00000000b001'
  const ORDER_ID = '00000000-0000-4000-8000-00000000a001'
  const FLAGGED_AT = new Date('2026-12-20T00:00:00.000Z')

  async function convert(input: Partial<CartMarkConvertedInput>, opts: { policy?: unknown } = {}) {
    const handler = getHandler<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    const approvalService = { withdrawApproval: jest.fn(async () => ({})) }
    const em = makeEm()
    const ctx = makeCtx({
      em,
      promotionsService: { releaseCode: jest.fn(async () => undefined) },
      customerPurchaseApprovalService: approvalService,
      cartQuoteConversionApprovalPolicy: opts.policy,
    })
    const result = await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: SESSION, ...input }, ctx)
    return { result, approvalService, em }
  }

  beforeEach(() => {
    mockReportError.mockClear()
  })

  it('withdraws with cart_converted_as_quote after the quote conversion commits, then clears the flag', async () => {
    const row = seedHeldLock({ lockPurpose: 'quote', approvalId: 'approval-q', awaitingApprovalSince: FLAGGED_AT })
    const { approvalService, em } = await convert({ salesQuoteId: QUOTE_ID })

    expect(approvalService.withdrawApproval).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      approvalId: 'approval-q',
      actor: { actorType: 'system', reason: 'cart_converted_as_quote' },
    })
    const commits = em.commit.mock.invocationCallOrder
    expect(approvalService.withdrawApproval.mock.invocationCallOrder[0]).toBeGreaterThan(commits[commits.length - 1])
    expect(row.status).toBe('converted')
    expect(row.awaitingApprovalSince).toBeNull()
  })

  it("keeps the approval when the policy answers 'keep'", async () => {
    const row = seedHeldLock({ lockPurpose: 'quote', approvalId: 'approval-q', awaitingApprovalSince: FLAGGED_AT })
    const policy = jest.fn(async () => 'keep')
    const { approvalService } = await convert({ salesQuoteId: QUOTE_ID }, { policy })

    expect(policy).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      approvalId: 'approval-q',
      salesQuoteId: QUOTE_ID,
    })
    expect(approvalService.withdrawApproval).not.toHaveBeenCalled()
    expect(row.awaitingApprovalSince).toEqual(FLAGGED_AT)
  })

  it('withdraws when the policy throws, and reports it', async () => {
    seedHeldLock({ lockPurpose: 'quote', approvalId: 'approval-q', awaitingApprovalSince: FLAGGED_AT })
    const failure = new Error('policy failed')
    const { approvalService, result } = await convert({ salesQuoteId: QUOTE_ID }, {
      policy: () => {
        throw failure
      },
    })

    expect(result.cart.status).toBe('converted')
    expect(approvalService.withdrawApproval).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'cart', code: 'cart.quote_conversion_approval_policy_failed' })
  })

  it('never fails the conversion when the withdrawal fails', async () => {
    const row = seedHeldLock({ lockPurpose: 'quote', approvalId: 'approval-q', awaitingApprovalSince: FLAGGED_AT })
    const handler = getHandler<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    const failure = new Error('approval store down')
    const ctx = makeCtx({
      em: makeEm(),
      promotionsService: { releaseCode: jest.fn(async () => undefined) },
      customerPurchaseApprovalService: { withdrawApproval: jest.fn(async () => Promise.reject(failure)) },
    })
    const result = await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: SESSION, salesQuoteId: QUOTE_ID }, ctx)

    expect(result.cart.status).toBe('converted')
    expect(row.awaitingApprovalSince).toEqual(FLAGGED_AT)
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'cart', code: 'cart.approval_withdraw_failed' })
  })

  it('leaves the approval alone on the order outcome', async () => {
    const row = seedHeldLock({ lockPurpose: 'order', approvalId: 'approval-o', awaitingApprovalSince: FLAGGED_AT })
    const { approvalService } = await convert({ salesOrderId: ORDER_ID })

    expect(approvalService.withdrawApproval).not.toHaveBeenCalled()
    expect(row.approvalId).toBe('approval-o')
  })

  it('withdraws nothing on a replay', async () => {
    seedHeldLock({
      lockPurpose: 'quote',
      status: 'converted',
      convertedCheckoutAttempt: null,
      convertedDocumentId: QUOTE_ID,
      convertedDocumentKind: 'quote',
      approvalId: 'approval-q',
    })
    const { result, approvalService } = await convert({ salesQuoteId: QUOTE_ID })

    expect(result.alreadyConverted).toBe(true)
    expect(approvalService.withdrawApproval).not.toHaveBeenCalled()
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

  it('extends a live lock of the same purpose and keeps it', async () => {
    const row = seedLockedCart({ lockPurpose: 'quote' })
    const attempt = await attemptLock({ purpose: 'quote' })
    expect(attempt.result!.extended).toBe(true)
    expect(row.lockPurpose).toBe('quote')
    expectNoRepriceOrVisibility(attempt)
  })

  it('extends a pre-purpose lock (null lock_purpose) whatever the requested purpose', async () => {
    const row = seedLockedCart({ lockPurpose: null })
    const attempt = await attemptLock({ purpose: 'quote' })
    expect(attempt.result!.extended).toBe(true)
    expect(row.lockPurpose).toBeNull()
  })

  it('switches order → quote with a fresh re-price, a new expiry and cart.lock.acquired (RL-62)', async () => {
    const row = seedLockedCart({ lockPurpose: 'order' })
    const previousExpiry = row.lockExpiresAt
    const attempt = await attemptLock({ purpose: 'quote' })
    expect(attempt.result!.extended).toBe(false)
    expect(row.lockPurpose).toBe('quote')
    expect(row.status).toBe('locked')
    expect(row.checkoutSessionId).toBe('checkout-session-1')
    expect(row.lockExpiresAt.getTime()).toBeGreaterThan(previousExpiry.getTime())
    expect(attempt.catalogBuyerPricingService.resolveLinePrice).toHaveBeenCalled()
    expect(emitCartEventMock.mock.calls.filter(([id]) => id === 'cart.lock.acquired')).toHaveLength(1)
    expect(emitCartEventMock.mock.calls.filter(([id]) => id === 'cart.lock.extended')).toHaveLength(0)
  })

  it('an omitted purpose means order, so it switches a quote lock (RL-62)', async () => {
    const row = seedLockedCart({ lockPurpose: 'quote' })
    const attempt = await attemptLock({})
    expect(attempt.result!.extended).toBe(false)
    expect(row.lockPurpose).toBe('order')
  })

  it('extendOnly keeps the stored purpose', async () => {
    const row = seedLockedCart({ lockPurpose: 'quote' })
    const attempt = await attemptLock({ purpose: 'order', extendOnly: true })
    expect(attempt.result!.extended).toBe(true)
    expect(row.lockPurpose).toBe('quote')
    expectNoRepriceOrVisibility(attempt)
  })

  it('a switch whose lock moved to another holder under the cart lock answers 423 and writes no purpose', async () => {
    const row = seedLockedCart({ lockPurpose: 'quote' })
    const em = makeEm()
    em.refresh.mockImplementationOnce(async (target: FakeRow) => {
      target.checkoutSessionId = 'other-session'
      return target
    })
    const attempt = await attemptLock({ purpose: 'order' }, em)
    expect(attempt.error?.status).toBe(423)
    expect(row.lockPurpose).toBe('quote')
  })

  it('freshLockNeedsRouteContext is true for a storefront purpose switch only', () => {
    const now = new Date()
    const live = makeCartFixture({
      channel: 'storefront',
      status: 'locked',
      checkoutSessionId: 'checkout-session-1',
      lockExpiresAt: new Date(now.getTime() + 60_000),
      lockPurpose: 'quote',
    }) as unknown as Cart
    expect(freshLockNeedsRouteContext(live, { checkoutSessionId: 'checkout-session-1', purpose: 'order' }, now)).toBe(true)
    expect(freshLockNeedsRouteContext(live, { checkoutSessionId: 'checkout-session-1' }, now)).toBe(true)
    expect(freshLockNeedsRouteContext(live, { checkoutSessionId: 'checkout-session-1', purpose: 'quote' }, now)).toBe(false)
    expect(freshLockNeedsRouteContext(live, { checkoutSessionId: 'checkout-session-1', purpose: 'order', extendOnly: true }, now)).toBe(false)
  })
})

describe('attempt fence (TC-CART-LOCK-13 unit half, D-R5-CA14)', () => {
  it.each([0, -1, 1.5, Number.NaN, 2_147_483_648, Number.MAX_SAFE_INTEGER + 1, '2'])(
    'answers 400 for checkoutAttempt %p before any read, on lock, unlock and markConverted',
    async (checkoutAttempt) => {
      const lock = await attemptLock({ checkoutAttempt: checkoutAttempt as number })
      expect(lock.error?.status).toBe(400)
      seedHeldLock()
      const unlock = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock', {
        checkoutSessionId: 'checkout-session-1',
        checkoutAttempt: checkoutAttempt as number,
      })
      expect(unlock.error?.status).toBe(400)
      const convert = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', {
        checkoutSessionId: 'checkout-session-1',
        checkoutAttempt: checkoutAttempt as number,
      })
      expect(convert.error?.status).toBe(400)
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    },
  )

  it('writes checkout_attempt with the session on a fresh lock, and null when omitted', async () => {
    await attemptLock({ checkoutAttempt: 2 })
    expect(seededCarts[0]).toMatchObject({ status: 'locked', checkoutSessionId: 'checkout-session-1', checkoutAttempt: 2 })
    seededCarts = [makeCartFixture()]
    await attemptLock()
    expect(seededCarts[0]).toMatchObject({ status: 'locked', checkoutAttempt: null })
  })

  it('extends only the same pair and never changes the attempt', async () => {
    const row = seedLockedCart({ checkoutAttempt: 2 })
    const attempt = await attemptLock({ checkoutAttempt: 2, extendOnly: true })
    expect(attempt.result!.extended).toBe(true)
    expect(row.checkoutAttempt).toBe(2)
    expect(attempt.em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ checkoutSessionId: 'checkout-session-1', checkoutAttempt: 2 }),
      expect.not.objectContaining({ checkoutAttempt: expect.anything() }),
    )
  })

  it.each([
    ['another attempt', { checkoutAttempt: 1 }],
    ['an omitted attempt', {}],
  ])('leaves an attempt-scoped lock intact for %s: 409 cart_lock_lost on extendOnly, 423 on a fresh lock', async (_label, input) => {
    const row = seedLockedCart({ checkoutAttempt: 2 })
    const snapshot = { ...row }
    const extend = await attemptLock({ ...input, extendOnly: true })
    expect(extend.error?.status).toBe(409)
    expect(extend.error?.body).toMatchObject({ code: 'cart_lock_lost' })
    const fresh = await attemptLock(input)
    expect(fresh.error?.status).toBe(423)
    expect(fresh.error?.body).toMatchObject({ code: 'cart_locked', checkoutSessionId: 'checkout-session-1' })
    expect(row).toEqual(snapshot)
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('answers 423 to a present attempt on an unversioned lock of the same session', async () => {
    const row = seedLockedCart()
    const snapshot = { ...row }
    const attempt = await attemptLock({ checkoutAttempt: 1 })
    expect(attempt.error?.status).toBe(423)
    expect(row).toEqual(snapshot)
  })

  it.each([
    ['another attempt', { checkoutSessionId: 'checkout-session-1', checkoutAttempt: 1 }],
    ['an omitted attempt', { checkoutSessionId: 'checkout-session-1' }],
    ['an omitted session and attempt', {}],
    ['an omitted session with an attempt', { checkoutAttempt: 2 }],
  ])('answers the uniform 404 to unlock and markConverted for %s on an attempt-scoped lock, with nothing written', async (_label, input) => {
    const row = seedHeldLock({ checkoutAttempt: 2 })
    const snapshot = { ...row }
    const unlock = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock', input)
    expect(unlock.error?.status).toBe(404)
    const convert = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', input)
    expect(convert.error?.status).toBe(404)
    expect(row).toEqual(snapshot)
    expect(unlock.em.nativeUpdate).not.toHaveBeenCalled()
    expect(convert.em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('answers the uniform 404 to a present attempt on an unversioned lock', async () => {
    const row = seedHeldLock()
    const snapshot = { ...row }
    const attempt = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock', {
      checkoutSessionId: 'checkout-session-1',
      checkoutAttempt: 1,
    })
    expect(attempt.error?.status).toBe(404)
    expect(row).toEqual(snapshot)
  })

  it('unlocks with the matching pair and clears checkout_attempt with the other lock columns', async () => {
    const row = seedHeldLock({ checkoutAttempt: 2 })
    const attempt = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock', {
      checkoutSessionId: 'checkout-session-1',
      checkoutAttempt: 2,
    })
    expect(attempt.result!.cart.status).toBe('active')
    expect(row).toMatchObject({ checkoutSessionId: null, checkoutAttempt: null, lockPurpose: null, lockExpiresAt: null })
    expect(attempt.em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ status: 'locked', checkoutSessionId: 'checkout-session-1', checkoutAttempt: 2 }),
      expect.objectContaining({ checkoutAttempt: null }),
    )
  })

  it('keeps the omitted-session bridge on an unversioned lock', async () => {
    const row = seedHeldLock()
    const attempt = await attemptRelease<CartUnlockInput, CartUnlockResult>('cart.unlock')
    expect(attempt.result!.cart.status).toBe('active')
    expect(row.checkoutAttempt).toBeNull()
  })

  it('copies the attempt to converted_checkout_attempt and clears checkout_attempt on conversion, keeping the session', async () => {
    const row = seedHeldLock({ checkoutAttempt: 2 })
    const attempt = await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', {
      checkoutSessionId: 'checkout-session-1',
      checkoutAttempt: 2,
      salesOrderId: '00000000-0000-4000-8000-00000000a001',
    })
    expect(attempt.result!.cart.status).toBe('converted')
    expect(row).toMatchObject({
      status: 'converted',
      checkoutSessionId: 'checkout-session-1',
      checkoutAttempt: null,
      convertedCheckoutAttempt: 2,
      lockPurpose: 'order',
    })
  })
})

describe('cart.lock route context (TC-CART-LOCK-04, C2, I7)', () => {
  it('refuses a fresh lock of a storefront cart without a route context with 400, after the status check and before any write', async () => {
    seededCarts = [makeCartFixture({ channel: 'storefront', storeId: 'store-1' })]
    seededCartLines = [makeLineFixture()]
    const attempt = await attemptLock()
    expect(attempt.error?.status).toBe(400)
    expect(attempt.error?.body).toMatchObject({ code: 'assortment_scope_required_for_storefront_channel' })
    expect(attempt.em.execute).not.toHaveBeenCalled()
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(seededCarts[0].status).toBe('active')
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('answers the status first: 423 on another holder before the missing context', async () => {
    seedLockedCart({ channel: 'storefront', storeId: 'store-1', checkoutSessionId: 'other-session' })
    const attempt = await attemptLock()
    expect(attempt.error?.status).toBe(423)
  })

  it('refuses the same-session lock of a lapsed storefront lock without a context, leaving it unchanged', async () => {
    const row = seedLockedCart({ channel: 'storefront', storeId: 'store-1', lockExpiresAt: new Date(Date.now() - 1_000) })
    const snapshot = { ...row }
    const attempt = await attemptLock()
    expect(attempt.error?.body).toMatchObject({ code: 'assortment_scope_required_for_storefront_channel' })
    expect(row).toEqual(snapshot)
  })

  it('locks a storefront cart with a matching context and re-prices with it', async () => {
    seededCarts = [makeCartFixture({ channel: 'storefront', storeId: 'store-1' })]
    seededCartLines = [makeLineFixture()]
    const attempt = await attemptLock({ routeContext: makeRouteContext() })
    expect(attempt.result!.cart.status).toBe('locked')
    expect(attempt.promotionsService.evaluate).toHaveBeenCalled()
  })

  it.each([
    ['another tenant', { tenantId: 'tenant-other' }, {}],
    ['another organization', { organizationId: 'org-other' }, {}],
    ['another store', { storeId: 'store-other' }, {}],
    ['another customer user on an identified cart', { customerUserId: 'customer-user-other' }, { customerUserId: 'customer-user-1' }],
    ['a guest context on an identified cart', { customerUserId: null }, { customerUserId: 'customer-user-1' }],
  ])('answers the uniform 404 for a context of %s and writes nothing', async (_label, contextOverrides, cartOverrides) => {
    const row = makeCartFixture({ channel: 'storefront', storeId: 'store-1', ...cartOverrides })
    seededCarts = [row]
    seededCartLines = [makeLineFixture()]
    const snapshot = { ...row }
    const attempt = await attemptLock({ routeContext: makeRouteContext(contextOverrides as Partial<ResolvedCartRouteContext>) })
    expect(attempt.error?.status).toBe(404)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(attempt.catalogBuyerPricingService.resolveLinePrice).not.toHaveBeenCalled()
    expect(row).toEqual(snapshot)
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('accepts the matching customer user on an identified storefront cart', async () => {
    seededCarts = [makeCartFixture({ channel: 'storefront', storeId: 'store-1', customerUserId: 'customer-user-1' })]
    seededCartLines = [makeLineFixture()]
    const attempt = await attemptLock({ routeContext: makeRouteContext({ customerUserId: 'customer-user-1' }) })
    expect(attempt.result!.cart.status).toBe('locked')
  })

  it.each(['pay_link', 'api'])(
    'drops a storefront context for a %s cart, so an off-assortment line never blocks the lock (I7)',
    async (channel) => {
      seededCarts = [makeCartFixture({ channel, storeId: null })]
      seededCartLines = [makeLineFixture()]
      const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
      const catalogScopedProductService = {
        loadScopedProducts: jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: ['cat-wholesale'], tagIds: [], isActive: true }]])),
      }
      const result = await handler.execute(
        {
          cartId: CART_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          checkoutSessionId: 'checkout-session-1',
          routeContext: makeRouteContext({ storeId: 'store-other', assortmentScope: [{ categoryIds: ['cat-retail'] }] as any }),
        },
        makeCtx({ em: makeEm(), catalogScopedProductService }),
      )
      expect(result.cart.status).toBe('locked')
      expect(catalogScopedProductService.loadScopedProducts).not.toHaveBeenCalled()
      expect(seededCartLines[0].flagState).toBeNull()
    },
  )

  it('extends a live storefront lock with extendOnly and on the default path without a context', async () => {
    seedLockedCart({ channel: 'storefront', storeId: 'store-1' })
    const extendOnly = await attemptLock({ extendOnly: true })
    expect(extendOnly.result!.extended).toBe(true)
    const sameHolder = await attemptLock()
    expect(sameHolder.result!.extended).toBe(true)
  })
})

describe('cart.lock stored-buyer identity refresh (TC-CART-TRUST-06, D-R5-CA19)', () => {
  function seedBuyerCart(overrides: FakeRow = {}): FakeRow {
    const row = makeCartFixture({ channel: 'api', customerId: 'customer-1', customerIds: ['customer-1'], ...overrides })
    seededCarts = [row]
    seededCartLines = [makeLineFixture()]
    return row
  }

  function resolvedBuyer(overrides: Record<string, unknown> = {}) {
    return {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      storeId: null,
      customerId: 'customer-1',
      customerIds: ['customer-1', 'company-1'],
      customerUserId: null,
      customerGroupIds: ['group-wholesale'],
      priceKindId: 'price-kind-wholesale',
      taxMode: 'net',
      currencyCode: null,
      buyerDigest: 'digest-refreshed',
      assortmentScope: [{ categoryIds: ['cat-retail'] }],
      ...overrides,
    }
  }

  function expectNothingWritten(attempt: LockAttempt, row: FakeRow, snapshot: FakeRow): void {
    expect(row).toEqual(snapshot)
    expect(attempt.em.execute).not.toHaveBeenCalled()
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(attempt.em.flush).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  }

  it('locks with the stored identity when storeContextService is not registered', async () => {
    const row = seedBuyerCart()
    const attempt = await attemptLock()
    expect(attempt.result!.cart.status).toBe('locked')
    expect(row).toMatchObject({ customerId: 'customer-1', customerIds: ['customer-1'], customerGroupIds: [], priceKindId: null })
  })

  it('answers 503 buyer_resolution_unavailable without resolveForBuyer and writes nothing', async () => {
    const row = seedBuyerCart()
    const snapshot = { ...row }
    const attempt = await attemptLock({}, makeEm(), { storeContextService: { resolve: jest.fn() } })
    expect(attempt.error?.status).toBe(503)
    expect(attempt.error?.body).toMatchObject({ code: 'buyer_resolution_unavailable' })
    expectNothingWritten(attempt, row, snapshot)
  })

  it('answers 409 cart_buyer_unresolvable on a refusal, logs it with the cart id and writes nothing', async () => {
    const { StorefrontResolutionError } = jest.requireActual('@open-mercato/ecommerce/modules/ecommerce/lib/storeContext')
    const row = seedBuyerCart()
    const snapshot = { ...row }
    const storeContextService = {
      resolveForBuyer: jest.fn(async () => {
        throw new StorefrontResolutionError(403, 'buyer_out_of_scope')
      }),
    }
    const attempt = await attemptLock({}, makeEm(), { storeContextService })
    expect(attempt.error?.status).toBe(409)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_buyer_unresolvable' })
    expectNothingWritten(attempt, row, snapshot)
    expect(mockSessionBindingWarn).toHaveBeenCalledWith(
      'cart stored buyer refresh refused',
      expect.objectContaining({ cartId: CART_ID, code: 'buyer_out_of_scope', caller: 'lock' }),
    )
  })

  it('rethrows an error that is not a refusal and writes nothing', async () => {
    const row = seedBuyerCart()
    const snapshot = { ...row }
    const failure = new Error('directory unavailable')
    const storeContextService = { resolveForBuyer: jest.fn(async () => { throw failure }) }
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    const em = makeEm()
    await expect(
      handler.execute(
        { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
        makeCtx({ em, storeContextService }),
      ),
    ).rejects.toBe(failure)
    expect(row).toEqual(snapshot)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['customerUserId alone when the cart has one', { customerUserId: 'customer-user-1' }, { customerUserId: 'customer-user-1' }],
    ['customerId when the cart has no customer user', {}, { customerId: 'customer-1' }],
    ['the store only when the cart has one', { channel: 'pay_link', storeId: 'store-1' }, { storeId: 'store-1', customerId: 'customer-1' }],
  ])('passes %s', async (_label, cartOverrides, expectedFields) => {
    seedBuyerCart(cartOverrides)
    const storeContextService = { resolveForBuyer: jest.fn(async () => resolvedBuyer(cartOverrides)) }
    await attemptLock({}, makeEm(), { storeContextService })
    expect(storeContextService.resolveForBuyer).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: ORG_ID, ...expectedFields })
  })

  it('resolves before the cart lock and re-prices the refreshed buyer, without applying its assortment scope', async () => {
    const row = seedBuyerCart()
    const order: string[] = []
    const em = makeEm()
    em.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) order.push('cart-lock')
      return [{ locked: true }]
    })
    const storeContextService = {
      resolveForBuyer: jest.fn(async () => {
        order.push('resolveForBuyer')
        return resolvedBuyer()
      }),
    }
    const pricedWith: unknown[] = []
    const catalogBuyerPricingService = {
      resolveLinePrice: jest.fn(async () => {
        pricedWith.push(row.priceKindId)
        return makeResolvedLinePrice()
      }),
    }
    const attempt = await attemptLock({}, em, { storeContextService, catalogBuyerPricingService })

    expect(attempt.result!.cart.status).toBe('locked')
    expect(order).toEqual(['resolveForBuyer', 'cart-lock'])
    expect(pricedWith).toEqual(['price-kind-wholesale'])
    expect(row).toMatchObject({
      customerIds: ['customer-1', 'company-1'],
      customerGroupIds: ['group-wholesale'],
      priceKindId: 'price-kind-wholesale',
      taxMode: 'net',
      buyerDigest: 'digest-refreshed',
      assortmentScopeHash: null,
    })
    expect(seededCartLines[0].flagState).toBeNull()
  })

  it('never refreshes on an extend, nor for a storefront cart', async () => {
    const storeContextService = { resolveForBuyer: jest.fn(async () => resolvedBuyer()) }
    seedLockedCart({ channel: 'api', customerId: 'customer-1' })
    const extend = await attemptLock({}, makeEm(), { storeContextService })
    expect(extend.result!.extended).toBe(true)
    seededCarts = [makeCartFixture({ channel: 'storefront', storeId: 'store-1', customerId: 'customer-1' })]
    await attemptLock({ routeContext: makeRouteContext() }, makeEm(), { storeContextService })
    expect(storeContextService.resolveForBuyer).not.toHaveBeenCalled()
  })

  it('answers 409 cart_lock_conflict when the stored buyer changed between the refresh and the cart lock', async () => {
    const row = seedBuyerCart()
    const em = makeEm()
    let armed = false
    em.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) armed = true
      return [{ locked: true }]
    })
    em.refresh.mockImplementation(async (target: FakeRow) => {
      if (armed) target.customerId = 'customer-2'
      return target
    })
    const storeContextService = { resolveForBuyer: jest.fn(async () => resolvedBuyer()) }
    const attempt = await attemptLock({}, em, { storeContextService })
    expect(attempt.error?.body).toMatchObject({ code: 'cart_lock_conflict' })
    expect(row.status).toBe('active')
    expect(row.priceKindId).toBeNull()
  })
})

describe('cart.markConverted line map, conversion identity and replay (K8, D-R5-26, D-R5-CA12)', () => {
  const SESSION = 'checkout-session-1'

  function seedConvertibleCart(overrides: FakeRow = {}): FakeRow {
    const row = seedHeldLock(overrides)
    seededCartLines = [
      makeLineFixture({ id: 'line-1' }),
      makeLineFixture({ id: 'gift-1', lineNumber: 2, origin: 'promotion', unitPriceNet: '0', unitPriceGross: '0' }),
      makeLineFixture({ id: 'line-gone', lineNumber: 3, deletedAt: new Date('2026-03-01T00:00:00.000Z') }),
    ]
    return row
  }

  const orderMap = [
    { cartLineId: 'line-1', salesOrderLineId: 'order-line-1' },
    { cartLineId: 'gift-1', salesOrderLineId: 'order-line-2' },
  ]

  function convert(input: Partial<CartMarkConvertedInput>) {
    return attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', { checkoutSessionId: SESSION, ...input })
  }

  it('converts with a full order line map and emits the full payload', async () => {
    const row = seedConvertibleCart()
    const attempt = await convert({ salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: orderMap })

    expect(attempt.result).toEqual({ cart: expect.objectContaining({ status: 'converted' }) })
    expect(attempt.result!.alreadyConverted).toBeUndefined()
    expect(row).toMatchObject({ convertedDocumentId: '00000000-0000-4000-8000-00000000a001', convertedDocumentKind: 'order', checkoutSessionId: SESSION })
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.cart.converted',
      {
        cartId: CART_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        checkoutSessionId: SESSION,
        salesOrderId: '00000000-0000-4000-8000-00000000a001',
        salesQuoteId: null,
        lineMap: orderMap,
      },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('converts a quote with a quote line map and records the quote identity', async () => {
    const row = seedConvertibleCart({ lockPurpose: 'quote' })
    const quoteMap = [
      { cartLineId: 'line-1', salesQuoteLineId: 'quote-line-1' },
      { cartLineId: 'gift-1', salesQuoteLineId: 'quote-line-2' },
    ]
    const attempt = await convert({ salesQuoteId: '00000000-0000-4000-8000-00000000b001', lineMap: quoteMap })
    expect(attempt.result!.cart.status).toBe('converted')
    expect(row).toMatchObject({ convertedDocumentId: '00000000-0000-4000-8000-00000000b001', convertedDocumentKind: 'quote' })
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.cart.converted',
      expect.objectContaining({ salesOrderId: null, salesQuoteId: '00000000-0000-4000-8000-00000000b001', lineMap: quoteMap }),
      expect.anything(),
    )
  })

  it('emits null payload fields and records no identity on a legacy conversion', async () => {
    const row = seedConvertibleCart()
    await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    expect(row).toMatchObject({ status: 'converted' })
    expect(row.convertedDocumentId ?? null).toBeNull()
    expect(row.convertedDocumentKind ?? null).toBeNull()
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.cart.converted',
      expect.objectContaining({ checkoutSessionId: SESSION, salesOrderId: null, salesQuoteId: null, lineMap: null }),
      expect.anything(),
    )
  })

  it('emits the parsed line map, without keys the schema does not know', async () => {
    seedConvertibleCart()
    const withExtraKeys = orderMap.map((entry) => ({ ...entry, note: 'ignored' }))
    await convert({ salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: withExtraKeys })
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.cart.converted',
      expect.objectContaining({ lineMap: orderMap }),
      expect.anything(),
    )
  })

  it.each([
    ['an order', { salesOrderId: 'order-1' }],
    ['a quote', { salesQuoteId: 'quote-1' }],
  ])('answers 400 for %s id that is not a UUID with a session and writes nothing', async (_label, outcome) => {
    const row = seedConvertibleCart(outcome.salesQuoteId ? { lockPurpose: 'quote' } : {})
    const snapshot = { ...row }
    const attempt = await convert(outcome)
    expect(attempt.error?.status).toBe(400)
    expect(row).toEqual(snapshot)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalledWith('cart.cart.converted', expect.anything(), expect.anything())
  })

  it('keeps accepting a non-UUID document id without a session (Release 4 callers)', async () => {
    const row = seedConvertibleCart()
    await attemptRelease<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted', { salesOrderId: 'order-1' })
    expect(row.status).toBe('converted')
    expect(row.convertedDocumentId ?? null).toBeNull()
  })

  it('treats a null document id as absent', async () => {
    const row = seedConvertibleCart({ lockPurpose: 'quote' })
    const attempt = await convert({
      salesOrderId: null as unknown as string,
      salesQuoteId: '00000000-0000-4000-8000-00000000b001',
    })
    expect(attempt.result!.cart.status).toBe('converted')
    expect(row).toMatchObject({ convertedDocumentId: '00000000-0000-4000-8000-00000000b001', convertedDocumentKind: 'quote' })
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.cart.converted',
      expect.objectContaining({ salesOrderId: null, salesQuoteId: '00000000-0000-4000-8000-00000000b001' }),
      expect.anything(),
    )
  })

  it('records no identity for a session without a document id', async () => {
    const row = seedConvertibleCart()
    await convert({})
    expect(row.status).toBe('converted')
    expect(row.convertedDocumentId ?? null).toBeNull()
  })

  it.each([
    ['a foreign line', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [...orderMap, { cartLineId: 'line-foreign', salesOrderLineId: 'order-line-3' }] }],
    ['a deleted line', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [...orderMap, { cartLineId: 'line-gone', salesOrderLineId: 'order-line-3' }] }],
    ['a missing gift line', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [orderMap[0]] }],
    ['a missing customer line', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [orderMap[1]] }],
    ['a line named twice', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [orderMap[0], orderMap[0], orderMap[1]] }],
    ['both line ids on an entry', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [{ ...orderMap[0], salesQuoteLineId: 'quote-line-1' }, orderMap[1]] }],
    ['the quote line id on an order', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [{ cartLineId: 'line-1', salesQuoteLineId: 'q-1' }, { cartLineId: 'gift-1', salesQuoteLineId: 'q-2' }] }],
    ['no line id on an entry', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [{ cartLineId: 'line-1' }, orderMap[1]] }],
    ['a map without a document id', { lineMap: orderMap }],
    ['both document ids', { salesOrderId: '00000000-0000-4000-8000-00000000a001', salesQuoteId: '00000000-0000-4000-8000-00000000b001', lineMap: orderMap }],
    ['both document ids without a map', { salesOrderId: '00000000-0000-4000-8000-00000000a001', salesQuoteId: '00000000-0000-4000-8000-00000000b001' }],
    ['a malformed entry', { salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: [{ cartLineId: '', salesOrderLineId: 'order-line-1' }] }],
  ])('answers 400 cart_convert_line_map_invalid for %s and writes nothing', async (_label, input) => {
    const row = seedConvertibleCart({ lockPurpose: null })
    const snapshot = { ...row }
    const attempt = await convert(input as Partial<CartMarkConvertedInput>)
    expect(attempt.error?.status).toBe(400)
    expect(attempt.error?.body).toEqual({ error: '[internal] cart_convert_line_map_invalid', code: 'cart_convert_line_map_invalid' })
    expect(row).toEqual(snapshot)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  function seedConvertedCart(overrides: FakeRow = {}): FakeRow {
    return seedConvertibleCart({
      status: 'converted',
      resolvedAt: new Date('2026-03-01T00:00:00.000Z'),
      checkoutAttempt: null,
      convertedCheckoutAttempt: 2,
      convertedDocumentId: '00000000-0000-4000-8000-00000000a001',
      convertedDocumentKind: 'order',
      ...overrides,
    })
  }

  it('replays the same session, attempt and document: alreadyConverted, nothing written or emitted', async () => {
    const row = seedConvertedCart()
    const snapshot = { ...row }
    const attempt = await convert({ checkoutAttempt: 2, salesOrderId: '00000000-0000-4000-8000-00000000a001', lineMap: orderMap })
    expect(attempt.result).toEqual({ cart: expect.objectContaining({ status: 'converted' }), alreadyConverted: true })
    expect(row).toEqual(snapshot)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('replays an unversioned conversion with the attempt omitted', async () => {
    seedConvertedCart({ convertedCheckoutAttempt: null })
    const attempt = await convert({ salesOrderId: '00000000-0000-4000-8000-00000000a001' })
    expect(attempt.result!.alreadyConverted).toBe(true)
  })

  it.each([
    ['another session', { checkoutSessionId: 'other-session', checkoutAttempt: 2, salesOrderId: '00000000-0000-4000-8000-00000000a001' }, {}],
    ['another attempt', { checkoutAttempt: 1, salesOrderId: '00000000-0000-4000-8000-00000000a001' }, {}],
    ['an omitted attempt', { salesOrderId: '00000000-0000-4000-8000-00000000a001' }, {}],
    ['another order id', { checkoutAttempt: 2, salesOrderId: '00000000-0000-4000-8000-00000000a002' }, {}],
    ['a quote id', { checkoutAttempt: 2, salesQuoteId: '00000000-0000-4000-8000-00000000a001' }, {}],
    ['no document id', { checkoutAttempt: 2 }, {}],
    ['an omitted session', { checkoutSessionId: undefined, checkoutAttempt: 2, salesOrderId: '00000000-0000-4000-8000-00000000a001' }, {}],
    ['a legacy conversion without identity', { checkoutAttempt: 2, salesOrderId: '00000000-0000-4000-8000-00000000a001' }, { convertedDocumentId: null, convertedDocumentKind: null }],
  ])('answers the uniform 404 to a replay with %s and changes nothing', async (_label, input, overrides) => {
    const row = seedConvertedCart(overrides)
    const snapshot = { ...row }
    const attempt = await convert(input as Partial<CartMarkConvertedInput>)
    expect(attempt.error?.status).toBe(404)
    expect(row).toEqual(snapshot)
    expect(attempt.em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })
})

describe('cart.markConverted code release (§9.1 "Codes on conversion", V9)', () => {
  const SESSION = 'checkout-session-1'

  function seedWithCodes(overrides: FakeRow = {}): FakeRow {
    const row = seedHeldLock(overrides)
    seededCartLines = [makeLineFixture({ id: 'line-1' })]
    seededApplications = [
      { id: 'app-1', cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, promotionId: 'promo-1', codeId: 'code-1', scope: 'line', cartLineId: 'line-1' },
      { id: 'app-2', cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, promotionId: 'promo-1', codeId: 'code-1', scope: 'line', cartLineId: 'line-1' },
      { id: 'app-3', cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, promotionId: 'promo-2', codeId: 'code-2', scope: 'order', cartLineId: null },
      { id: 'app-4', cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, promotionId: 'promo-3', codeId: null, scope: 'order', cartLineId: null },
    ]
    return row
  }

  async function convertWith(promotionsService: unknown, input: Partial<CartMarkConvertedInput>) {
    const handler = getHandler<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
    const ctx = makeCtx({ em: makeEm(), promotionsService })
    const result = await handler.execute({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: SESSION, ...input }, ctx)
    return { result, ctx }
  }

  beforeEach(() => {
    mockReportError.mockClear()
  })

  it.each([
    ['the order outcome', 'order', { salesOrderId: '00000000-0000-4000-8000-00000000a001' }],
    ['the quote outcome', 'quote', { salesQuoteId: '00000000-0000-4000-8000-00000000b001' }],
  ])('releases each distinct code once after %s, scoped to the cart tenant', async (_label, lockPurpose, outcome) => {
    seedWithCodes({ lockPurpose })
    const promotionsService = { releaseCode: jest.fn(async () => undefined) }
    const { result, ctx } = await convertWith(promotionsService, outcome)

    expect(result.cart.status).toBe('converted')
    expect(promotionsService.releaseCode.mock.calls).toEqual([['code-1', CART_ID], ['code-2', CART_ID]])
    const [[registration]] = (ctx.container.register as jest.Mock).mock.calls
    expect(registration.auth.resolve(ctx.container)).toEqual({ tenantId: TENANT_ID, orgId: ORG_ID })
    const converted = (emitCartEventMock.mock.invocationCallOrder[emitCartEventMock.mock.calls.findIndex(([id]) => id === 'cart.cart.converted')])
    expect(promotionsService.releaseCode.mock.invocationCallOrder[1]).toBeLessThan(converted)
  })

  it('releases the codes even when emitting the converted event fails', async () => {
    seedWithCodes()
    const failure = new Error('event bus unavailable')
    emitCartEventMock.mockImplementationOnce(async () => {
      throw failure
    })
    const promotionsService = { releaseCode: jest.fn(async () => undefined) }
    await expect(convertWith(promotionsService, { salesOrderId: '00000000-0000-4000-8000-00000000a001' })).rejects.toBe(failure)
    expect(promotionsService.releaseCode.mock.calls).toEqual([['code-1', CART_ID], ['code-2', CART_ID]])
  })

  it('reports a failed release, keeps releasing the rest and never fails the conversion', async () => {
    const row = seedWithCodes()
    const failure = new Error('promotions unavailable')
    const promotionsService = {
      releaseCode: jest.fn(async (codeId: string) => {
        if (codeId === 'code-1') throw failure
      }),
    }
    const { result } = await convertWith(promotionsService, { salesOrderId: '00000000-0000-4000-8000-00000000a001' })

    expect(result.cart.status).toBe('converted')
    expect(row.status).toBe('converted')
    expect(promotionsService.releaseCode).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'cart', code: 'cart.conversion_code_release_failed' })
  })

  it('releases nothing when the cart has no code', async () => {
    seedWithCodes()
    seededApplications = seededApplications.filter((application) => application.codeId === null)
    const promotionsService = { releaseCode: jest.fn(async () => undefined) }
    await convertWith(promotionsService, { salesOrderId: '00000000-0000-4000-8000-00000000a001' })
    expect(promotionsService.releaseCode).not.toHaveBeenCalled()
  })

  it('releases nothing on a replay or a refused conversion', async () => {
    seedWithCodes({
      status: 'converted',
      convertedCheckoutAttempt: null,
      convertedDocumentId: '00000000-0000-4000-8000-00000000a001',
      convertedDocumentKind: 'order',
    })
    const promotionsService = { releaseCode: jest.fn(async () => undefined) }
    const { result } = await convertWith(promotionsService, { salesOrderId: '00000000-0000-4000-8000-00000000a001' })
    expect(result.alreadyConverted).toBe(true)
    await expect(convertWith(promotionsService, { salesOrderId: '00000000-0000-4000-8000-00000000a002' })).rejects.toMatchObject({ status: 404 })
    expect(promotionsService.releaseCode).not.toHaveBeenCalled()
  })
})

describe('cart.lock — approval gate (§9a.3)', () => {
  const USD = restoreMoney({ amount: '0', currencyCode: 'USD', currencyDecimalPlaces: 2 }).currency
  const EUR = restoreMoney({ amount: '0', currencyCode: 'EUR', currencyDecimalPlaces: 2 }).currency
  const APPROVAL_ID = 'approval-1'

  type GateOptions = {
    input?: Partial<CartLockInput>
    cart?: FakeRow
    threshold?: number | null
    approval?: { status: string; amount: string; currency?: typeof USD; subjectType?: string; subjectId?: string } | null
    withFactory?: boolean
    em?: ReturnType<typeof makeEm>
    trace?: string[]
  }

  function seedGatedCart(overrides: FakeRow = {}): FakeRow {
    const row = makeCartFixture({
      customerId: 'customer-1',
      customerIds: ['customer-1'],
      customerUserId: 'customer-user-1',
      approvalId: APPROVAL_ID,
      ...overrides,
    })
    seededCarts = [row]
    seededCartLines = [makeLineFixture()]
    return row
  }

  beforeEach(() => {
    seedGatedCart()
  })

  async function attemptGatedLock(options: GateOptions = {}) {
    const row = options.cart ? seedGatedCart(options.cart) : seededCarts[0]
    const trace = options.trace ?? []
    const em = options.em ?? makeEm()
    const customerGroupsService = {
      resolveTerms: jest.fn(async () => {
        trace.push('terms')
        return { approvalRequiredAbove: options.threshold === undefined ? 20 : options.threshold, termsCurrencyCode: 'USD' }
      }),
    }
    const approvalView = options.approval === undefined
      ? null
      : options.approval && {
          id: APPROVAL_ID,
          status: options.approval.status,
          amountGross: createMoney(options.approval.amount, options.approval.currency ?? USD),
          subjectType: options.approval.subjectType ?? 'cart',
          subjectId: options.approval.subjectId ?? String(row.id),
        }
    const approvalReader = {
      getApproval: jest.fn(async () => {
        trace.push('approval')
        return approvalView
      }),
    }
    const approvalFactory = jest.fn(() => approvalReader)
    const ctx = makeCtx({
      em,
      customerGroupsService,
      customerPurchaseApprovalServiceFactory: options.withFactory === false ? undefined : approvalFactory,
    })
    const handler = getHandler<CartLockInput, CartLockResult>('cart.lock')
    let result: CartLockResult | undefined
    let error: { status: number; body: Record<string, unknown> } | undefined
    try {
      result = await handler.execute(
        { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1', ...options.input },
        ctx,
      )
    } catch (err) {
      if (!isCrudHttpError(err)) throw err
      error = err as unknown as { status: number; body: Record<string, unknown> }
    }
    return { row, em, result, error, customerGroupsService, approvalReader, approvalFactory, ctx }
  }

  function lockAcquiredEmits(): unknown[][] {
    return emitCartEventMock.mock.calls.filter(([id]) => id === 'cart.lock.acquired')
  }

  it('locks an under-threshold cart without reading the approval', async () => {
    const attempt = await attemptGatedLock({ threshold: 100 })
    expect(attempt.result!.cart.status).toBe('locked')
    expect(attempt.row.requiresApproval).toBe(false)
    expect(attempt.approvalReader.getApproval).not.toHaveBeenCalled()
  })

  it('refuses a guest cart over the threshold with approval_requires_identified_buyer', async () => {
    seedGatedCart({ customerId: null, customerIds: [], customerUserId: null })
    const attempt = await attemptGatedLock({ approval: { status: 'approved', amount: '1000' } })
    expect(attempt.error).toMatchObject({
      status: 409,
      body: { error: '[internal] approval_requires_identified_buyer', code: 'approval_requires_identified_buyer' },
    })
    expect(attempt.approvalReader.getApproval).not.toHaveBeenCalled()
    expect(attempt.row.status).toBe('active')
  })

  it('refuses with approval null and the goods gross when the cart has no approval', async () => {
    seedGatedCart({ approvalId: null })
    const attempt = await attemptGatedLock()
    expect(attempt.error).toEqual(
      expect.objectContaining({
        status: 409,
        body: {
          error: '[internal] cart_requires_approval',
          code: 'cart_requires_approval',
          approval: null,
          amountGross: '24',
          currencyCode: 'USD',
        },
      }),
    )
    expect(attempt.approvalReader.getApproval).not.toHaveBeenCalled()
  })

  it.each([
    ['pending', { status: 'pending', amount: '1000' }],
    ['rejected', { status: 'rejected', amount: '1000' }],
    ['in another currency', { status: 'approved', amount: '1000', currency: EUR }],
    ['too small', { status: 'approved', amount: '23.99' }],
  ])('refuses with cart_requires_approval when the approval is %s', async (_label, approval) => {
    const attempt = await attemptGatedLock({ approval })
    expect(attempt.error?.status).toBe(409)
    expect(attempt.error?.body).toEqual({
      error: '[internal] cart_requires_approval',
      code: 'cart_requires_approval',
      approval: {
        id: APPROVAL_ID,
        status: approval.status,
        amountGross: approval.amount,
        currencyCode: approval.currency?.code ?? 'USD',
      },
      amountGross: '24',
      currencyCode: 'USD',
    })
    expect(attempt.approvalReader.getApproval).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      approvalId: APPROVAL_ID,
    })
  })

  it.each([
    ['another cart', { subjectId: 'another-cart-id' }],
    ['another subject type', { subjectType: 'quote' }],
  ])('treats an approved approval of %s as no approval (§9a.4)', async (_label, subject) => {
    const attempt = await attemptGatedLock({ approval: { status: 'approved', amount: '1000', ...subject } })
    expect(attempt.error?.status).toBe(409)
    expect(attempt.error?.body).toMatchObject({ code: 'cart_requires_approval', approval: null, amountGross: '24' })
    expect(lockAcquiredEmits()).toHaveLength(0)
  })

  it('locks when the approval is approved for at least the goods gross', async () => {
    const attempt = await attemptGatedLock({ approval: { status: 'approved', amount: '24.00' } })
    expect(attempt.result!.cart.status).toBe('locked')
    expect(attempt.row.requiresApproval).toBe(true)
    expect(lockAcquiredEmits()).toHaveLength(1)
  })

  it('refuses an over-threshold cart when no approval factory is registered (fail closed)', async () => {
    const attempt = await attemptGatedLock({ approval: { status: 'approved', amount: '1000' }, withFactory: false })
    expect(attempt.error?.body).toMatchObject({ code: 'cart_requires_approval', approval: null })
  })

  it('locks a quote over the threshold without the gate, after the re-price', async () => {
    const attempt = await attemptGatedLock({ input: { purpose: 'quote' } })
    expect(attempt.result!.cart.status).toBe('locked')
    expect(attempt.row.lockPurpose).toBe('quote')
    expect(attempt.row.requiresApproval).toBe(true)
    expect(attempt.customerGroupsService.resolveTerms).toHaveBeenCalled()
    expect(attempt.approvalReader.getApproval).not.toHaveBeenCalled()
  })

  it('commits the re-price on a refusal: requiresApproval stored, cart active, no cart.lock.acquired', async () => {
    seedGatedCart({ approvalId: null, requiresApproval: false })
    const attempt = await attemptGatedLock()
    expect(attempt.error?.body).toMatchObject({ code: 'cart_requires_approval' })
    expect(attempt.row.requiresApproval).toBe(true)
    expect(attempt.row.status).toBe('active')
    expect(attempt.row.totals).toMatchObject({ grandTotalGrossAmount: 24 })
    expect(attempt.em.commit).toHaveBeenCalled()
    expect(attempt.em.rollback).not.toHaveBeenCalled()
    expect(attempt.em.nativeUpdate.mock.calls.filter(([, , data]: [unknown, unknown, FakeRow]) => data?.status === 'locked')).toHaveLength(0)
    expect(lockAcquiredEmits()).toHaveLength(0)
  })

  it('judges the requiresApproval recomputed under the lock, never the stored flag', async () => {
    seedGatedCart({ approvalId: null, requiresApproval: true })
    const attempt = await attemptGatedLock({ threshold: 100 })
    expect(attempt.result!.cart.status).toBe('locked')
    expect(attempt.row.requiresApproval).toBe(false)
  })

  it('does not run the gate on extendOnly or a live same-holder extend', async () => {
    seedLockedCart({ customerUserId: 'customer-user-1', approvalId: null, requiresApproval: true })
    const extendOnly = await attemptGatedLock({ input: { extendOnly: true } })
    expect(extendOnly.result!.extended).toBe(true)
    expect(extendOnly.customerGroupsService.resolveTerms).not.toHaveBeenCalled()

    seedLockedCart({ customerUserId: 'customer-user-1', approvalId: null, requiresApproval: true })
    const liveExtend = await attemptGatedLock()
    expect(liveExtend.result!.extended).toBe(true)
    expect(liveExtend.customerGroupsService.resolveTerms).not.toHaveBeenCalled()
    expect(liveExtend.approvalReader.getApproval).not.toHaveBeenCalled()
  })

  it('runs the gate on a lapsed lock of the same holder', async () => {
    seedLockedCart({
      customerId: 'customer-1',
      customerIds: ['customer-1'],
      customerUserId: 'customer-user-1',
      approvalId: null,
      lockExpiresAt: new Date(Date.now() - 1_000),
    })
    const attempt = await attemptGatedLock()
    expect(attempt.error?.body).toMatchObject({ code: 'cart_requires_approval' })
    expect(seededCarts[0].status).toBe('locked')
    expect(seededCarts[0].lockExpiresAt.getTime()).toBeLessThan(Date.now())
  })

  it('TC-CART-LOCK-07: unlock, then a lock with purpose order runs the gate', async () => {
    seedLockedCart({
      customerId: 'customer-1',
      customerIds: ['customer-1'],
      customerUserId: 'customer-user-1',
      approvalId: null,
      lockPurpose: 'quote',
    })
    const unlock = getHandler<CartUnlockInput, CartUnlockResult>('cart.unlock')
    await unlock.execute(
      { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
      makeCtx({ em: makeEm() }),
    )
    expect(seededCarts[0].status).toBe('active')

    const attempt = await attemptGatedLock({ input: { purpose: 'order' } })
    expect(attempt.error?.body).toMatchObject({ code: 'cart_requires_approval' })
  })

  it('re-reads approval inputs inside the advisory lock, on the lock em', async () => {
    const trace: string[] = []
    const em = makeEm()
    em.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) trace.push('lock')
      return [{ locked: true }]
    })
    const scopeEms: unknown[] = []
    seedGatedCart()
    const customerGroupsService = {
      resolveTerms: jest.fn(async () => {
        trace.push('terms')
        return { approvalRequiredAbove: 20, termsCurrencyCode: 'USD' }
      }),
    }
    const approvalReader = {
      getApproval: jest.fn(async () => {
        trace.push('approval')
        return { id: APPROVAL_ID, status: 'approved', amountGross: createMoney('30', USD), subjectType: 'cart', subjectId: String(seededCarts[0].id) }
      }),
    }
    const approvalFactory = jest.fn(() => approvalReader)
    const ctx = makeCtx({ em, customerPurchaseApprovalServiceFactory: approvalFactory })
    const baseResolve = ctx.container.resolve.bind(ctx.container)
    const scoped = (scopeEm: unknown) => ({
      resolve: (token: string, options?: unknown) => {
        if (token === 'customerGroupsService') {
          scopeEms.push(scopeEm)
          return customerGroupsService
        }
        return baseResolve(token, options)
      },
      register: (registrations: Record<string, { resolve: () => unknown }>) => {
        scopeEm = registrations.em.resolve()
      },
      dispose: jest.fn(async () => undefined),
    })
    Object.assign(ctx.container, {
      createScope: () => {
        const scope = scoped(undefined)
        return scope
      },
    })

    const result = await getHandler<CartLockInput, CartLockResult>('cart.lock').execute(
      { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'checkout-session-1' },
      ctx,
    )

    expect(result.cart.status).toBe('locked')
    expect(trace).toEqual(['lock', 'terms', 'approval'])
    expect(scopeEms).toEqual([em])
    expect(approvalFactory).toHaveBeenCalledWith(em)
  })

  describe('purpose switch on the holder\'s live lock (RL-62, LOCK-07)', () => {
    function seedLiveQuoteLock(overrides: FakeRow = {}): FakeRow {
      return seedLockedCart({
        customerId: 'customer-1',
        customerIds: ['customer-1'],
        customerUserId: 'customer-user-1',
        approvalId: null,
        lockPurpose: 'quote',
        ...overrides,
      })
    }

    it('quote → order runs the gate and, refused, leaves the quote lock and commits the re-price', async () => {
      const row = seedLiveQuoteLock({ requiresApproval: false })
      const expiry = row.lockExpiresAt
      const attempt = await attemptGatedLock({ input: { purpose: 'order' } })
      expect(attempt.error?.body).toMatchObject({ code: 'cart_requires_approval', approval: null })
      expect(row).toMatchObject({ status: 'locked', lockPurpose: 'quote', checkoutSessionId: 'checkout-session-1', requiresApproval: true })
      expect(row.lockExpiresAt).toBe(expiry)
      expect(lockAcquiredEmits()).toHaveLength(0)
    })

    it('quote → order with a qualifying approval locks as order, then converts to a sales order', async () => {
      const row = seedLiveQuoteLock({ approvalId: APPROVAL_ID })
      const attempt = await attemptGatedLock({ input: { purpose: 'order' }, approval: { status: 'approved', amount: '1000' } })
      expect(attempt.result).toMatchObject({ extended: false })
      expect(row.lockPurpose).toBe('order')
      expect(lockAcquiredEmits()).toHaveLength(1)

      const convert = getHandler<CartMarkConvertedInput, CartMarkConvertedResult>('cart.markConverted')
      const converted = await convert.execute(
        {
          cartId: CART_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          checkoutSessionId: 'checkout-session-1',
          salesOrderId: '00000000-0000-4000-8000-00000000a001',
        },
        makeCtx({ em: makeEm() }),
      )
      expect(converted.cart.status).toBe('converted')
    })

    it('order → quote skips the gate', async () => {
      const row = seedLiveQuoteLock({ lockPurpose: 'order', requiresApproval: true })
      const attempt = await attemptGatedLock({ input: { purpose: 'quote' } })
      expect(attempt.result).toMatchObject({ extended: false })
      expect(row.lockPurpose).toBe('quote')
      expect(attempt.approvalReader.getApproval).not.toHaveBeenCalled()
    })
  })
})
