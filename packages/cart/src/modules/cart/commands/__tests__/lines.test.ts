jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

import { MikroORM, Reference } from '@mikro-orm/postgresql'
import * as catalogEntities from '@open-mercato/core/modules/catalog/data/entities'
import { CatalogProduct, CatalogProductPrice, CatalogProductVariant } from '@open-mercato/core/modules/catalog/data/entities'
import { DefaultCatalogBuyerPricingService } from '@open-mercato/core/modules/catalog/services/catalogBuyerPricingService'
import { DefaultCatalogPricingService } from '@open-mercato/core/modules/catalog/services/catalogPricingService'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { Cart, CartLine } from '../../data/entities'
import { emitCartEvent as mockedEmitCartEvent } from '../../events'

const emitCartEventMock = mockedEmitCartEvent as jest.Mock

type Row = Record<string, any>

let seededCarts: Row[] = []
let seededCartLines: Row[] = []
let seededProducts: Row[] = []
let seededVariants: Row[] = []
let seededPriceRows: Row[] = []

function matchesSimpleWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !(value instanceof Date) && '$in' in value) {
      return (value as { $in: unknown[] }).$in.includes(row[key])
    }
    return row[key] === (value ?? null)
  })
}

function filterRows(rows: Row[], where: Row): Row[] {
  return rows.filter((row) => matchesSimpleWhere(row, where))
}

const mockFindWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Row) => {
  if (entity === Cart) return filterRows(seededCarts, where)
  if (entity === CartLine) return filterRows(seededCartLines, where)
  if (entity === CatalogProduct) return filterRows(seededProducts, where)
  if (entity === CatalogProductVariant) return filterRows(seededVariants, where)
  // The batched price-row filter (`buildPriceRowFilter` + a product/variant `$or`) is a
  // complex MikroORM query shape this fake store does not re-implement — catalog's own
  // suites already cover `buildPriceRowFilter`/`selectBestPrice`. This test only asserts
  // cart's own orchestration (did it fetch, did it feed rows to the pricing SERVICE, which
  // is itself mocked below), so every call for this entity returns the full seeded set.
  if (entity === CatalogProductPrice) return [...seededPriceRows]
  return []
})

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Row) => {
  if (entity === Cart) return filterRows(seededCarts, where)[0] ?? null
  if (entity === CartLine) return filterRows(seededCartLines, where)[0] ?? null
  if (entity === CatalogProduct) return filterRows(seededProducts, where)[0] ?? null
  if (entity === CatalogProductVariant) return filterRows(seededVariants, where)[0] ?? null
  if (entity === CatalogProductPrice) return filterRows(seededPriceRows, where)[0] ?? null
  return null
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Row])),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Row])),
}))

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import type {
  CartLinesAddInput,
  CartLinesAddOutcome,
  CartLinesBulkAddInput,
  CartLinesBulkAddResult,
  CartLinesRemoveInput,
  CartLinesRemoveResult,
  CartLinesUpdateInput,
  CartLinesUpdateOutcome,
} from '../lines'
import '../lines'
// Step 8.2 (QA F12) — registers `cart.reprice`/`cart.create`/`cart.get` into the SAME shared
// `commandRegistry` `getHandler` reads from, so the undo-restores-totals tests below can
// dispatch a REAL `cart.reprice` through a test-local `commandBus` stub instead of a
// fully-faked one — see the "undo ... restores Cart.totals" tests.
import '../cart'

const TENANT_ID = 'tenant-cart-1'
const ORG_ID = 'org-cart-1'
const CART_ID = 'cart-1'

let lineIdCounter = 0

function makeCartFixture(overrides: Row = {}): Row {
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    kind: 'basket',
    status: 'active',
    channel: 'pos',
    storeId: null,
    salesChannelId: null,
    currencyCode: 'USD',
    customerId: null,
    customerIds: [],
    customerGroupIds: [],
    priceKindId: null,
    ...overrides,
  }
}

function makeProductFixture(overrides: Row = {}): Row {
  return {
    id: 'product-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    title: 'Widget',
    sku: 'WIDGET-1',
    minOrderQty: null,
    maxOrderQty: null,
    orderQtyIncrement: null,
    deletedAt: null,
    isActive: true,
    ...overrides,
  }
}

function makeResolvedLinePrice(overrides: Row = {}) {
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

function makeLineTotalsFixture(quantity: number) {
  return {
    line: { kind: 'product', quantity, currencyCode: 'USD' },
    netAmount: quantity * 10,
    grossAmount: quantity * 12,
    taxAmount: quantity * 2,
    discountAmount: 0,
    adjustments: [],
  }
}

function makeEm() {
  const em: any = {
    fork: jest.fn(),
    // `deletedAt` defaults to `null` here the same way a real entity's nullable column
    // reads back as `null` once persisted — the merge-by-quantity lookup filters on it.
    create: jest.fn((_ctor: unknown, data: Row) => ({ id: `generated-line-${++lineIdCounter}`, deletedAt: null, ...data })),
    persist: jest.fn((row: Row) => {
      seededCartLines.push(row)
    }),
    flush: jest.fn(async () => undefined),
    nativeUpdate: jest.fn(async (entity: unknown, where: Row, data: Row) => {
      if (entity !== Cart) return 0
      const rows = filterRows(seededCarts, where)
      rows.forEach((row) => Object.assign(row, data))
      return rows.length
    }),
    find: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === CartLine) return filterRows(seededCartLines, where)
      return []
    }),
    findOne: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === CartLine) return filterRows(seededCartLines, where)[0] ?? null
      return null
    }),
    // `cart.lines.add`/`.bulkAdd` wrap their merge-decide-write in
    // `withAtomicFlush({ transaction: true })` plus a `pg_advisory_xact_lock` via
    // `em.execute` (concurrency fix, review finding) — stub the transaction/raw-SQL surface
    // `withAtomicFlush` drives so this fake EM still satisfies it.
    execute: jest.fn(async () => [{ locked: true }]),
    // Under the cart lock every line writer re-reads the cart (and update/remove the line)
    // via `em.refresh`. The fixtures are the same objects `findOneWithDecryption` returns,
    // so returning the row unchanged is the fake EM's faithful no-op.
    refresh: jest.fn(async (row: Row) => row),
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
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeDataEngine() {
  return { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => {}) }
}

// Step 8.2 (QA F12) — every line-mutation command now also runs `buildPromotionsEffectsPhase`
// + `buildRecomputeCartTotalsPhase` after its own mutation, so this harness's container must
// resolve `promotionsService` and support `.register(...)` (the `auth` DI token those phases
// need) even for tests that don't care about promotions themselves. `commandBus` backs the
// `.add`/`.remove`/`.bulkAdd` undo handlers' `cart.reprice` dispatch — a plain stub by
// default; a test that cares about undo-restores-totals overrides it with one that actually
// delegates to the registered `cart.reprice` handler (see that describe block).
function makeCtx(opts: {
  em: unknown
  dataEngine?: unknown
  catalogBuyerPricingService?: unknown
  salesCalculationService?: unknown
  policyResolutionService?: unknown
  catalogScopedProductService?: unknown
  promotionsService?: unknown
  commandBus?: unknown
  systemActor?: boolean
}): CommandRuntimeContext {
  return {
    container: {
      register: jest.fn(),
      resolve: (token: string): any => {
        if (token === 'em') return opts.em
        if (token === 'dataEngine') return opts.dataEngine ?? makeDataEngine()
        if (token === 'catalogBuyerPricingService') {
          return opts.catalogBuyerPricingService ?? { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice()) }
        }
        if (token === 'salesCalculationService') {
          return (
            opts.salesCalculationService ?? {
              calculateLine: jest.fn(async ({ line }: any) => makeLineTotalsFixture(line.quantity)),
              calculateDocumentTotals: jest.fn(async ({ lines, adjustments }: any) => makeDocumentTotalsFixture(lines, adjustments)),
            }
          )
        }
        if (token === 'promotionsService') {
          return (
            opts.promotionsService ?? {
              evaluate: jest.fn(async () => ({ appliedPromotions: [] })),
              extendReservation: jest.fn(async () => undefined),
              reserveCode: jest.fn(),
              releaseCode: jest.fn(),
            }
          )
        }
        if (token === 'commandBus') {
          return opts.commandBus ?? { execute: jest.fn(async () => ({ result: { cart: {}, priceChanges: [] }, logEntry: null })) }
        }
        if (token === 'policyResolutionService') {
          if (opts.policyResolutionService) return opts.policyResolutionService
          throw new Error('policyResolutionService not registered (availability disabled)')
        }
        if (token === 'catalogScopedProductService') {
          if (opts.catalogScopedProductService) return opts.catalogScopedProductService
          throw new Error('catalogScopedProductService not registered')
        }
        if (token === 'customerGroupsService') return undefined
        throw new Error(`Unexpected DI token: ${token}`)
      },
    } as any,
    auth: null,
    selectedOrganizationId: null,
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
    ...(opts.systemActor !== undefined ? { systemActor: opts.systemActor } : {}),
  }
}

/** Default `calculateDocumentTotals` fixture — sums each line's net/gross/discount so a
 * non-zero add and a zeroed-out "last line removed" case both read back correctly without
 * every test having to supply its own `salesCalculationService` override. */
function makeDocumentTotalsFixture(lines: Array<Record<string, any>>, adjustments: Array<Record<string, any>> = []) {
  const subtotalNetAmount = lines.reduce((sum, line) => sum + (line.unitPriceNet ?? 0) * line.quantity, 0)
  const subtotalGrossAmount = lines.reduce((sum, line) => sum + (line.unitPriceGross ?? 0) * line.quantity, 0)
  const lineDiscountTotal = lines.reduce((sum, line) => sum + (line.discountAmount ?? 0), 0)
  const orderDiscountTotal = adjustments.reduce((sum, adjustment) => sum + Math.abs(adjustment.amountNet ?? 0), 0)
  const discountTotalAmount = lineDiscountTotal + orderDiscountTotal
  return {
    totals: {
      subtotalNetAmount,
      subtotalGrossAmount,
      discountTotalAmount,
      taxTotalAmount: subtotalGrossAmount - subtotalNetAmount,
      grandTotalNetAmount: subtotalNetAmount - discountTotalAmount,
      grandTotalGrossAmount: subtotalGrossAmount - discountTotalAmount,
    },
  }
}

function getHandler<I, R>(id: string): CommandHandler<I, R> {
  const handler = commandRegistry.get<I, R>(id)
  if (!handler) throw new Error(`command ${id} not registered`)
  return handler
}

function resetFixtures() {
  seededCarts = [makeCartFixture()]
  seededCartLines = []
  seededProducts = [makeProductFixture()]
  seededVariants = []
  seededPriceRows = [{ id: 'price-row-1', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 1, maxQuantity: null }]
  lineIdCounter = 0
  jest.clearAllMocks()
}

describe('cart.lines.add', () => {
  beforeEach(resetFixtures)

  it.each(['1000000000000', '999999999999.99995', '1.00001', '9'.repeat(2049)])('rejects unsupported command quantity before pricing: %s', async (quantity) => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const resolveLinePrice = jest.fn()
    await expect(handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity, addedByActorType: 'rep' },
      makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } }),
    )).rejects.toMatchObject({ status: 400, body: { code: 'cart_quantity_invalid' } })
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)
  })

  it.each(['999999999999.9999', '0.0001', '1.2345'])('preserves representable quantity %s', async (quantity) => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity, addedByActorType: 'rep' },
      makeCtx({ em: makeEm() }),
    )
    expect(result).toMatchObject({ status: 'added', line: { quantity } })
  })

  it.each([
    ['999999999999.9998', '0.0001', '999999999999.9999'],
    ['999999999999.9991', '0.0001', '999999999999.9993'],
    ['0.1', '0.2', '0.3'],
  ])('preserves the supported result of adding %s and %s', async (initial, added, expected) => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const input = { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', addedByActorType: 'rep' as const }
    await handler.execute({ ...input, quantity: initial }, makeCtx({ em: makeEm() }))
    const result = await handler.execute({ ...input, quantity: added }, makeCtx({ em: makeEm() }))
    expect(result).toMatchObject({ status: 'merged', line: { quantity: expected } })
  })

  it('preserves the supported zero order cap', async () => {
    seededProducts = [makeProductFixture({ maxOrderQty: 0 })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    await expect(handler.execute({
      tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: '1', addedByActorType: 'rep',
    }, makeCtx({ em: makeEm() }))).resolves.toMatchObject({ status: 'added', line: { quantity: '0' }, warnings: ['quantity_capped'] })
  })

  it('retains the storage ceiling when the combined quantity exceeds it', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const input = { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', addedByActorType: 'rep' as const }
    await handler.execute({ ...input, quantity: '999999999999.9999' }, makeCtx({ em: makeEm() }))
    await expect(handler.execute({ ...input, quantity: '0.0001' }, makeCtx({ em: makeEm() })))
      .resolves.toMatchObject({ status: 'merged', line: { quantity: '999999999999.9999' }, warnings: ['quantity_capped'] })
  })

  it.each([
    { taxRate: '-100', unitPriceNet: '10', unitPriceGross: null },
    { taxRate: '-100', unitPriceNet: null, unitPriceGross: '12' },
    { taxRate: '-150', unitPriceNet: '10', unitPriceGross: null },
    { taxRate: '-150', unitPriceNet: null, unitPriceGross: '12' },
  ])('rejects a negative-tax catalog price without writing a line: %j', async (price) => {
    seededPriceRows = [{
      ...seededPriceRows[0],
      ...price,
      currencyCode: 'USD',
      kind: 'regular',
      createdAt: new Date('2024-01-01T00:00:00Z'),
      updatedAt: new Date('2024-01-01T00:00:00Z'),
    }]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const catalogBuyerPricingService = new DefaultCatalogBuyerPricingService(new DefaultCatalogPricingService(null))

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'rep' },
      makeCtx({ em, catalogBuyerPricingService }),
    )

    expect(result).toEqual({ status: 'rejected', reason: 'product_not_priceable' })
    expect(em.persist).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)
  })

  it('rejects an overflowing catalog price without writing a line', async () => {
    seededPriceRows = [{
      ...seededPriceRows[0],
      unitPriceNet: '9'.repeat(300),
      unitPriceGross: null,
      taxRate: '23',
      currencyCode: 'USD',
      kind: 'regular',
      createdAt: new Date('2024-01-01T00:00:00Z'),
      updatedAt: new Date('2024-01-01T00:00:00Z'),
    }]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const catalogBuyerPricingService = new DefaultCatalogBuyerPricingService(new DefaultCatalogPricingService(null))

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'rep' },
      makeCtx({ em, catalogBuyerPricingService }),
    )

    expect(result).toEqual({ status: 'rejected', reason: 'product_not_priceable' })
    expect(em.persist).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)
  })

  it('creates a new line with a correct price snapshot', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const ctx = makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } })

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2, addedByActorType: 'rep' },
      ctx,
    )

    expect(result.status).toBe('added')
    if (result.status !== 'added') throw new Error('expected added')
    expect(result.line.quantity).toBe('2')
    expect(result.line.unitPriceNet).toBe('10')
    expect(result.line.unitPriceGross).toBe('12')
    expect(result.line.priceRowId).toBe('price-row-1')
    expect(result.line.origin).toBe('customer')
    expect(result.line.name).toBe('Widget')
    expect(seededCartLines).toHaveLength(1)
    expect(resolveLinePrice).toHaveBeenCalledTimes(1)
  })

  // Step 5.5 — trigger-isolation gate (§14/§15): `cart.lines.add` is NOT one of the §5.2
  // re-price triggers (only `.update`'s tier-crossing path, trigger 1, and `cart.get`'s
  // trigger 2-4 detection are) — confirmed by reading `execute` above, which never emits
  // `cart.price.changed` on either the fresh-insert or the merge-by-quantity branch.
  it('never fires cart.price.changed — adding a line is not one of the §5.2 re-price triggers', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2, addedByActorType: 'rep' },
      ctx,
    )

    expect(result.status).toBe('added')
    expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.price.changed')).toBe(false)
  })

  it('sums a second add of the identical product/variant/configuration into the existing line and re-prices at the new total quantity', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const em1 = makeEm()
    await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2, addedByActorType: 'rep' },
      makeCtx({ em: em1, catalogBuyerPricingService: { resolveLinePrice } }),
    )
    expect(seededCartLines).toHaveLength(1)

    const em2 = makeEm()
    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 3, addedByActorType: 'rep' },
      makeCtx({ em: em2, catalogBuyerPricingService: { resolveLinePrice } }),
    )

    expect(result.status).toBe('merged')
    if (result.status !== 'merged') throw new Error('expected merged')
    expect(result.line.quantity).toBe('5')
    expect(seededCartLines).toHaveLength(1)
    const lastCall = resolveLinePrice.mock.calls[resolveLinePrice.mock.calls.length - 1]
    expect(lastCall[2].quantity).toBe(5)
  })

  it('undoing a merge restores the line to its pre-merge quantity, never deletes it', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())

    const em1 = makeEm()
    await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2, addedByActorType: 'rep' },
      makeCtx({ em: em1, catalogBuyerPricingService: { resolveLinePrice } }),
    )
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0].quantity).toBe('2')

    const em2 = makeEm()
    const ctx2 = makeCtx({ em: em2, catalogBuyerPricingService: { resolveLinePrice } })
    const mergeResult = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 3, addedByActorType: 'rep' },
      ctx2,
    )
    expect(mergeResult.status).toBe('merged')
    expect(seededCartLines[0].quantity).toBe('5')

    const logEntry = await handler.buildLog!({ input: {} as any, result: mergeResult, ctx: ctx2, snapshots: {} })
    await handler.undo!({
      input: {} as any,
      ctx: ctx2,
      logEntry: { ...(logEntry as any), commandPayload: (logEntry as any).payload } as unknown as CommandUndoLogEntry,
    })

    // The real bug this guards: a merge's "before" snapshot must survive into the
    // undo payload. Losing it makes undo fall through to the "no before" branch, which
    // deletes the whole line (including the 2 units the buyer already had) instead of
    // restoring the pre-merge quantity.
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0].deletedAt).toBeNull()
    expect(seededCartLines[0].quantity).toBe('2')
  })

  it('is rejected by the quantity rule below the minimum, with the minimum as nearestValid', async () => {
    seededProducts = [makeProductFixture({ minOrderQty: 5 })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2 },
      makeCtx({ em }),
    )
    expect(result).toEqual({ status: 'rejected', reason: 'quantity_below_minimum', nearestValid: 5 })
    expect(seededCartLines).toHaveLength(0)
  })

  it('is accepted but clamped to the maximum with a warning, never rejected', async () => {
    seededProducts = [makeProductFixture({ maxOrderQty: 10 })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 25, addedByActorType: 'rep' },
      makeCtx({ em }),
    )
    expect(result.status).toBe('added')
    if (result.status !== 'added') throw new Error('expected added')
    expect(result.line.quantity).toBe('10')
    expect(result.warnings).toEqual(['quantity_capped'])
  })

  it('is rejected by a non-increment quantity, offering the nearest valid quantity', async () => {
    seededProducts = [makeProductFixture({ orderQtyIncrement: 5 })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 7 },
      makeCtx({ em }),
    )
    expect(result).toEqual({ status: 'rejected', reason: 'quantity_invalid_increment', nearestValid: 5 })
    expect(seededCartLines).toHaveLength(0)
  })

  it.each(['product-1', 'product-2'])('keeps single-add parent validation for a variant belonging to %s', async (parentId) => {
    seededVariants = [{
      id: 'variant-1', product: parentId, tenantId: TENANT_ID, organizationId: ORG_ID,
      deletedAt: null, isActive: true,
    }]
    const em = makeEm()
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const result = await handler.execute({
      tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID,
      productId: 'product-1', variantId: 'variant-1', quantity: 1, addedByActorType: 'rep',
    }, makeCtx({ em }))

    if (parentId === 'product-1') {
      expect(result.status).toBe('added')
      expect(seededCartLines).toHaveLength(1)
      expect(seededCartLines[0]).toMatchObject({ productId: 'product-1', variantId: 'variant-1' })
    } else {
      expect(result).toEqual({ status: 'rejected', reason: 'product_unavailable' })
      expect(em.persist).not.toHaveBeenCalled()
    }
  })

  it.each([null, 0.00001])('rejects a restricted product before returning storage errors for cap %s', async (maxOrderQty) => {
    seededProducts = [makeProductFixture({ maxOrderQty })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const loadScopedProducts = jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: [], tagIds: [], isActive: true }]]))
    const ctx = makeCtx({ em, catalogScopedProductService: { loadScopedProducts } })

    let threw = false
    let result: CartLinesAddOutcome | undefined
    try {
      result = await handler.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          cartId: CART_ID,
          productId: 'product-1',
          quantity: 1,
          // A restricted scope that never matches — any non-null, non-matching
          // AssortmentScope[] is enough since `matchesScope` is exercised by
          // Step 4.4's own suite, not re-tested here.
          assortmentScope: [{ categoryIds: ['does-not-exist'] }] as any,
        },
        ctx,
      )
    } catch {
      threw = true
    }

    expect(threw).toBe(false)
    expect(result).toEqual({ status: 'rejected', reason: 'product_unavailable' })
    expect(seededCartLines).toHaveLength(0)
  })

  // TC-CART-R1-10: `cart.line.visibility_rejected` fires once per request with the correct
  // `rejectedCount`/`triggeredBy`, from the §6a.1c enforcement point this command owns.
  it('emits cart.line.visibility_rejected once with rejectedCount 1 and triggeredBy lines.add', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const loadScopedProducts = jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: [], tagIds: [], isActive: true }]]))
    const ctx = makeCtx({ em, catalogScopedProductService: { loadScopedProducts } })

    await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        productId: 'product-1',
        quantity: 1,
        assortmentScope: [{ categoryIds: ['does-not-exist'] }] as any,
      },
      ctx,
    )

    const visibilityRejectedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
    expect(visibilityRejectedCalls).toHaveLength(1)
    expect(visibilityRejectedCalls[0][1]).toMatchObject({ cartId: CART_ID, rejectedCount: 1, triggeredBy: 'lines.add' })
  })

  // TC-CART-R1-06: a non-storefront ("pos"/"pay_link"/"agent"/"api") cart created via the
  // authenticated path (§6a.4) runs NO assortment check at all — not "runs the check and it
  // happens to pass". Mocking `catalogScopedProductService` to reject the product and never
  // passing `assortmentScope` on the call proves the check is skipped, not merely satisfied:
  // `loadScopedProducts` is never invoked, the line is added, and no `visibility_rejected`
  // event fires, regardless of what the storefront assortment status would have said.
  it('skips the assortment check entirely for a non-storefront cart with no resolved scope (§6a.1b/§6a.4)', async () => {
    seededCarts = [makeCartFixture({ channel: 'agent' })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const loadScopedProducts = jest.fn(async () => new Map())
    const ctx = makeCtx({ em, catalogScopedProductService: { loadScopedProducts } })

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'ai_agent' },
      ctx,
    )

    expect(result.status).toBe('added')
    expect(loadScopedProducts).not.toHaveBeenCalled()
    expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.line.visibility_rejected')).toBe(false)
  })
})

describe('unitPriceOverride — D-R5-19 (slice CA2b, D-CA2b-1)', () => {
  beforeEach(() => {
    resetFixtures()
    seededCarts = [makeCartFixture({ channel: 'pay_link' })]
  })

  function usd(amount: string) {
    return restoreMoney({ amount, currencyCode: 'USD', currencyDecimalPlaces: 2 })
  }

  function makeCalculation() {
    return {
      calculateLine: jest.fn(async ({ line }: any) => makeLineTotalsFixture(line.quantity)),
      calculateDocumentTotals: jest.fn(async ({ lines, adjustments }: any) => makeDocumentTotalsFixture(lines, adjustments)),
    }
  }

  function systemCtx(em: unknown, opts: { resolveLinePrice?: jest.Mock; salesCalculationService?: unknown; systemActor?: boolean } = {}) {
    return makeCtx({
      em,
      catalogBuyerPricingService: { resolveLinePrice: opts.resolveLinePrice ?? jest.fn(async () => makeResolvedLinePrice()) },
      salesCalculationService: opts.salesCalculationService ?? makeCalculation(),
      systemActor: opts.systemActor ?? true,
    })
  }

  const addInput = (overrides: Partial<CartLinesAddInput> = {}): CartLinesAddInput => ({
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: CART_ID,
    productId: 'product-1',
    quantity: 2,
    addedByActorType: 'system',
    ...overrides,
  })

  function seedOverrideLine(overrides: Row = {}): Row {
    const line = {
      id: 'line-override',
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
      unitPriceNet: '19.99',
      unitPriceGross: null,
      taxRate: '20',
      priceKindId: null,
      priceRowId: null,
      priceTierMinQuantity: null,
      unitPriceOverride: { amount: '19.99', currencyCode: 'USD', currencyDecimalPlaces: 2 },
      unitPriceOverrideBasis: 'net',
      pricedAt: new Date('2026-01-01T00:00:00.000Z'),
      lineTotals: makeLineTotalsFixture(2),
      discountTotalNet: null,
      promotionId: null,
      origin: 'customer',
      flagState: null,
      configuration: null,
      addedByActorType: 'system',
      addedByActorId: null,
      metadata: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      deletedAt: null,
      ...overrides,
    }
    seededCartLines.push(line)
    return line
  }

  it('prices a new line from the override as an exact decimal, with the catalog tax rate and no price row', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const calculation = makeCalculation()

    const result = await handler.execute(
      addInput({ unitPriceOverride: { amount: usd('19.99'), basis: 'net' } }),
      systemCtx(makeEm(), { salesCalculationService: calculation }),
    )

    expect(result.status).toBe('added')
    const stored = seededCartLines[0]
    expect(stored.unitPriceOverride).toMatchObject({ amount: '19.99', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    expect(stored.unitPriceOverrideBasis).toBe('net')
    expect(stored.unitPriceNet).toBe('19.99')
    expect(stored.unitPriceGross).toBe('23.99')
    expect(stored.taxRate).toBe('20')
    expect(stored.priceRowId).toBeNull()
    expect(stored.priceKindId).toBeNull()
    expect(stored.priceTierMinQuantity).toBeNull()
    expect(calculation.calculateLine).toHaveBeenCalledWith(expect.objectContaining({
      line: expect.objectContaining({
        unitPriceNet: null,
        unitPriceGross: null,
        unitPriceNetExact: '19.99',
        unitPriceGrossExact: null,
        taxRate: 20,
      }),
    }))
    if (result.status !== 'added') throw new Error('expected added')
    expect(result.line).not.toHaveProperty('unitPriceOverride')
  })

  it('adds a line for a product with no catalog price, on the gross basis, at the product tax rate', async () => {
    seededPriceRows = []
    seededProducts = [makeProductFixture({ taxRate: '8.0000' })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const calculation = makeCalculation()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice({ priceRow: null, taxRatePercent: null, currentTier: null }))

    const result = await handler.execute(
      addInput({ unitPriceOverride: { amount: usd('49.50'), basis: 'gross' } }),
      systemCtx(makeEm(), { resolveLinePrice, salesCalculationService: calculation }),
    )

    expect(result.status).toBe('added')
    expect(seededCartLines[0].unitPriceGross).toBe('49.5')
    expect(seededCartLines[0].unitPriceNet).toBe('45.83')
    expect(seededCartLines[0].taxRate).toBe('8.0000')
    expect(calculation.calculateLine).toHaveBeenCalledWith(expect.objectContaining({
      line: expect.objectContaining({ unitPriceGrossExact: '49.5', unitPriceNetExact: null, taxRate: 8 }),
    }))
  })

  it('refuses a system context scoped to another tenant (404) or organization (403) than the cart', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const resolveLinePrice = jest.fn()
    const scopedTo = (tenantId: string, organizationId: string): CommandRuntimeContext => ({
      ...systemCtx(makeEm(), { resolveLinePrice }),
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
      organizationScope: { selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId], tenantId },
    })

    await expect(handler.execute(
      addInput({ unitPriceOverride: { amount: usd('19.99'), basis: 'net' } }),
      scopedTo('other-tenant', ORG_ID),
    )).rejects.toMatchObject({ status: 404 })
    await expect(handler.execute(
      addInput({ unitPriceOverride: { amount: usd('19.99'), basis: 'net' } }),
      scopedTo(TENANT_ID, 'other-org'),
    )).rejects.toMatchObject({ status: 403 })
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)

    const result = await handler.execute(
      addInput({ unitPriceOverride: { amount: usd('19.99'), basis: 'net' } }),
      { ...scopedTo(TENANT_ID, ORG_ID), container: systemCtx(makeEm()).container },
    )
    expect(result.status).toBe('added')
  })

  it("prefers the variant's own tax rate over the product's when no row carries one", async () => {
    seededProducts = [makeProductFixture({ taxRate: '8' })]
    seededVariants = [{ id: 'variant-1', product: 'product-1', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, isActive: true, name: 'Blue', sku: 'WIDGET-1-B', taxRate: '5' }]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice({ taxRatePercent: null }))

    const result = await handler.execute(
      addInput({ variantId: 'variant-1', unitPriceOverride: { amount: usd('10.00'), basis: 'net' } }),
      systemCtx(makeEm(), { resolveLinePrice }),
    )

    expect(result.status).toBe('added')
    expect(seededCartLines[0].taxRate).toBe('5')
  })

  it('refuses a caller that is not a system actor with 403 before any pricing work', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const resolveLinePrice = jest.fn()

    await expect(handler.execute(
      addInput({ unitPriceOverride: { amount: usd('19.99'), basis: 'net' } }),
      systemCtx(em, { resolveLinePrice, systemActor: false }),
    )).rejects.toMatchObject({ status: 403 })
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)
  })

  it('refuses a system actor override on a cart that is not pay_link (R22)', async () => {
    seededCarts = [makeCartFixture({ channel: 'pos' })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')

    await expect(handler.execute(
      addInput({ unitPriceOverride: { amount: usd('19.99'), basis: 'net' } }),
      systemCtx(makeEm()),
    )).rejects.toMatchObject({ status: 403 })
    expect(seededCartLines).toHaveLength(0)
  })

  it('refuses a Money in another currency than the cart with 400', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const eur = restoreMoney({ amount: '19.99', currencyCode: 'EUR', currencyDecimalPlaces: 2 })

    const error = await handler.execute(addInput({ unitPriceOverride: { amount: eur, basis: 'net' } }), systemCtx(makeEm())).catch((err) => err)

    expect(isCrudHttpError(error)).toBe(true)
    expect(error.status).toBe(400)
    expect(seededCartLines).toHaveLength(0)
  })

  it('refuses a negative amount and an unknown basis with 400', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')

    await expect(handler.execute(addInput({ unitPriceOverride: { amount: usd('-1.00'), basis: 'net' } }), systemCtx(makeEm())))
      .rejects.toMatchObject({ status: 400 })
    await expect(handler.execute(addInput({ unitPriceOverride: { amount: usd('1.00'), basis: 'list' as 'net' } }), systemCtx(makeEm())))
      .rejects.toMatchObject({ status: 400 })
    expect(seededCartLines).toHaveLength(0)
  })

  it('a merge that sets a new override is undone back to the plain catalog line', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    await handler.execute(addInput({ quantity: 2 }), systemCtx(makeEm()))
    expect(seededCartLines[0].unitPriceOverride).toBeUndefined()

    const ctx = systemCtx(makeEm())
    const merged = await handler.execute(addInput({ quantity: 1, unitPriceOverride: { amount: usd('7.25'), basis: 'net' } }), ctx)

    expect(merged.status).toBe('merged')
    expect(seededCartLines[0].unitPriceOverride).toMatchObject({ amount: '7.25' })
    expect(seededCartLines[0].unitPriceNet).toBe('7.25')
    expect(seededCartLines[0].quantity).toBe('3')

    const logEntry = await handler.buildLog!({ input: {} as any, result: merged, ctx, snapshots: {} })
    expect((logEntry as any).payload.undo.beforeUnitPriceOverride).toBeNull()
    await handler.undo!({
      input: {} as any,
      ctx,
      logEntry: { ...(logEntry as any), commandPayload: (logEntry as any).payload } as unknown as CommandUndoLogEntry,
    })

    expect(seededCartLines[0].quantity).toBe('2')
    expect(seededCartLines[0].unitPriceNet).toBe('10')
    expect(seededCartLines[0].priceRowId).toBe('price-row-1')
    expect(seededCartLines[0].unitPriceOverride).toBeNull()
    expect(seededCartLines[0].unitPriceOverrideBasis).toBeNull()
  })

  it('a merge that replaces a different override is undone back to the previous override', async () => {
    seedOverrideLine()
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const ctx = systemCtx(makeEm())

    const merged = await handler.execute(addInput({ quantity: 1, unitPriceOverride: { amount: usd('30.00'), basis: 'gross' } }), ctx)

    expect(merged.status).toBe('merged')
    expect(seededCartLines[0].unitPriceOverride).toMatchObject({ amount: '30' })
    expect(seededCartLines[0].unitPriceOverrideBasis).toBe('gross')
    expect(seededCartLines[0].unitPriceGross).toBe('30')
    expect(seededCartLines[0].unitPriceNet).toBe('25')

    const logEntry = await handler.buildLog!({ input: {} as any, result: merged, ctx, snapshots: {} })
    expect((logEntry as any).payload.undo.beforeUnitPriceOverride).toEqual({
      amount: '19.99',
      currencyCode: 'USD',
      currencyDecimalPlaces: 2,
      basis: 'net',
    })
    await handler.undo!({
      input: {} as any,
      ctx,
      logEntry: { ...(logEntry as any), commandPayload: (logEntry as any).payload } as unknown as CommandUndoLogEntry,
    })

    expect(seededCartLines[0].quantity).toBe('2')
    expect(seededCartLines[0].unitPriceNet).toBe('19.99')
    expect(seededCartLines[0].unitPriceOverride).toMatchObject({ amount: '19.99', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    expect(seededCartLines[0].unitPriceOverrideBasis).toBe('net')
  })

  it('a plain add that merges into an override line keeps the override', async () => {
    seedOverrideLine()
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())

    const result = await handler.execute(addInput({ quantity: 1 }), systemCtx(makeEm(), { resolveLinePrice }))

    expect(result.status).toBe('merged')
    expect(seededCartLines[0].quantity).toBe('3')
    expect(seededCartLines[0].unitPriceNet).toBe('19.99')
    expect(seededCartLines[0].priceRowId).toBeNull()
    expect(seededCartLines[0].unitPriceOverride).toMatchObject({ amount: '19.99' })
  })

  it('cart.lines.update on an override line recomputes totals from the override and never re-resolves the catalog', async () => {
    seededPriceRows = []
    seedOverrideLine()
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const resolveLinePrice = jest.fn()
    const calculation = makeCalculation()

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-override', quantity: 4 },
      systemCtx(makeEm(), { resolveLinePrice, salesCalculationService: calculation, systemActor: false }),
    )

    expect(result.status).toBe('updated')
    if (result.status !== 'updated') throw new Error('expected updated')
    expect(result.priceChanges).toEqual([])
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(seededCartLines[0].quantity).toBe('4')
    expect(seededCartLines[0].unitPriceNet).toBe('19.99')
    expect(seededCartLines[0].unitPriceOverride).toMatchObject({ amount: '19.99' })
    expect(calculation.calculateLine).toHaveBeenCalledWith(expect.objectContaining({
      line: expect.objectContaining({ quantity: 4, unitPriceNetExact: '19.99', taxRate: 20 }),
    }))
  })

  it('cart.lines.remove undo restores the line with its override', async () => {
    seedOverrideLine()
    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const ctx = systemCtx(makeEm())

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-override' }, ctx)
    expect(seededCartLines[0].deletedAt).not.toBeNull()
    const logEntry = await handler.buildLog!({ input: {} as any, result, ctx, snapshots: {} })
    await handler.undo!({
      input: {} as any,
      ctx,
      logEntry: { ...(logEntry as any), commandPayload: (logEntry as any).payload } as unknown as CommandUndoLogEntry,
    })

    expect(seededCartLines[0].deletedAt).toBeNull()
    expect(seededCartLines[0].unitPriceOverride).toMatchObject({ amount: '19.99' })
    expect(seededCartLines[0].unitPriceOverrideBasis).toBe('net')
  })

  it('cart.lines.bulkAdd refuses an entry carrying unitPriceOverride with 400 and writes nothing', async () => {
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    const resolveLinePrice = jest.fn()

    const error = await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        lines: [
          { productId: 'product-1', quantity: 1 },
          { productId: 'product-1', quantity: 1, unitPriceOverride: { amount: usd('1.00'), basis: 'net' } } as unknown as CartLinesBulkAddInput['lines'][number],
        ],
        addedByActorType: 'system',
      },
      systemCtx(em, { resolveLinePrice }),
    ).catch((err) => err)

    expect(isCrudHttpError(error)).toBe(true)
    expect(error.status).toBe(400)
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)
  })

  it('cart.lines.bulkAdd merging into an override line keeps the override', async () => {
    seedOverrideLine()
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lines: [{ productId: 'product-1', quantity: 3 }], addedByActorType: 'system' },
      systemCtx(makeEm()),
    )

    expect(result.results[0].status).toBe('merged')
    expect(seededCartLines[0].quantity).toBe('5')
    expect(seededCartLines[0].unitPriceNet).toBe('19.99')
    expect(seededCartLines[0].priceRowId).toBeNull()
    expect(seededCartLines[0].unitPriceOverride).toMatchObject({ amount: '19.99' })
  })
})

describe('cart.lines.update', () => {
  beforeEach(resetFixtures)

  async function seedLine(overrides: Row = {}): Promise<Row> {
    const line = {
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
      quantity: '5',
      unitPriceNet: '10',
      unitPriceGross: '12',
      taxRate: '20',
      priceKindId: null,
      priceRowId: 'price-row-1',
      priceTierMinQuantity: 1,
      pricedAt: new Date('2026-01-01T00:00:00.000Z'),
      lineTotals: makeLineTotalsFixture(5),
      discountTotalNet: null,
      promotionId: null,
      origin: 'customer',
      configuration: null,
      addedByActorType: 'buyer',
      addedByActorId: null,
      metadata: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      deletedAt: null,
      ...overrides,
    }
    seededCartLines = [line]
    return line
  }

  it.each(['1000000000000', '1.00001'])('rejects unsupported update quantity %s without changing the line', async (quantity) => {
    await seedLine()
    const em = makeEm()
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    await expect(handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity }, makeCtx({ em })))
      .rejects.toMatchObject({ status: 400, body: { code: 'cart_quantity_invalid' } })
    expect(seededCartLines[0].quantity).toBe('5')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('keeps the stored boundary update consistent with the existing Sales quantity', async () => {
    await seedLine()
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: '999999999999.9997' }, makeCtx({ em: makeEm() }))
    expect(result).toMatchObject({ status: 'updated', line: { quantity: '999999999999.9998' } })
  })

  it('rejects an update on a promotion-origin line with a thrown conflict', async () => {
    await seedLine({ origin: 'promotion' })
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 8 }, makeCtx({ em }))
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
  })

  it('re-prices when the new quantity crosses the current price row tier boundary, discloses a tier_change priceChange, and stamps cart.lastPriceChangeAt', async () => {
    await seedLine()
    seededPriceRows = [{ id: 'price-row-1', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 1, maxQuantity: 9 }]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice({ priceRow: { id: 'price-row-2' }, amountNet: 8, amountGross: 9.6, currentTier: { minQuantity: 10, maxQuantity: null, amountNet: 8, amountGross: 9.6 } }))
    const ctx = makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 15 }, ctx)

    expect(result.status).toBe('updated')
    if (result.status !== 'updated') throw new Error('expected updated')
    expect(result.line.quantity).toBe('15')
    expect(result.line.priceRowId).toBe('price-row-2')
    expect(result.line.priceTierMinQuantity).toBe(10)
    expect(resolveLinePrice).toHaveBeenCalledTimes(1)
    expect(result.priceChanges).toEqual([
      {
        lineId: 'line-1',
        productId: 'product-1',
        oldUnitPriceNet: '10',
        newUnitPriceNet: '8',
        oldUnitPriceGross: '12',
        newUnitPriceGross: '9.6',
        reason: 'tier_change',
      },
    ])
    expect(seededCarts[0].lastPriceChangeAt).toBeInstanceOf(Date)
    const priceChangedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.price.changed')
    expect(priceChangedCalls).toHaveLength(1)
    expect(priceChangedCalls[0][1]).toMatchObject({ cartId: CART_ID, changes: result.priceChanges })
  })

  it('does not call the pricing service for a same-tier quantity change, and does not disclose a priceChange or stamp lastPriceChangeAt', async () => {
    await seedLine()
    seededPriceRows = [{ id: 'price-row-1', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 1, maxQuantity: 9 }]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const ctx = makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 6 }, ctx)

    expect(result.status).toBe('updated')
    if (result.status !== 'updated') throw new Error('expected updated')
    expect(result.line.quantity).toBe('6')
    expect(result.line.priceRowId).toBe('price-row-1')
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalledWith(expect.anything(), CatalogProductPrice, expect.anything())
    expect(result.priceChanges).toEqual([])
    expect(seededCarts[0].lastPriceChangeAt).toBeUndefined()
    expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.price.changed')).toBe(false)
  })

  // TC-CART-R1-05/R1-10: a line whose product has since become restricted is rejected, left
  // untouched (not deleted, quantity unchanged), and emits `cart.line.visibility_rejected`
  // once with `triggeredBy: 'lines.update'`.
  it('rejects an update when the product has since become restricted, leaves the line untouched, and emits visibility_rejected', async () => {
    await seedLine({ quantity: '5' })
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    const loadScopedProducts = jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: [], tagIds: [], isActive: true }]]))
    const ctx = makeCtx({ em, catalogScopedProductService: { loadScopedProducts } })

    const result = await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        lineId: 'line-1',
        quantity: 8,
        assortmentScope: [{ categoryIds: ['does-not-exist'] }] as any,
      },
      ctx,
    )

    expect(result).toEqual({ status: 'rejected', reason: 'product_unavailable' })
    expect(seededCartLines[0].deletedAt).toBeNull()
    expect(seededCartLines[0].quantity).toBe('5')

    const visibilityRejectedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
    expect(visibilityRejectedCalls).toHaveLength(1)
    expect(visibilityRejectedCalls[0][1]).toMatchObject({ cartId: CART_ID, rejectedCount: 1, triggeredBy: 'lines.update' })
  })
})

describe('cart.lines.remove', () => {
  beforeEach(resetFixtures)

  it('soft-deletes the line and is undoable via extractUndoPayload', async () => {
    seededCartLines = [{
      id: 'line-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      lineNumber: 1,
      productId: 'product-1',
      variantId: null,
      sku: null,
      name: 'Widget',
      optionValues: null,
      quantity: '1',
      unitPriceNet: '10',
      unitPriceGross: '12',
      taxRate: '20',
      priceKindId: null,
      priceRowId: 'price-row-1',
      priceTierMinQuantity: 1,
      pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(1),
      discountTotalNet: null,
      promotionId: null,
      origin: 'customer',
      configuration: null,
      addedByActorType: 'buyer',
      addedByActorId: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    }]
    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }, ctx)
    expect(result.removed).toBe(true)
    expect(seededCartLines[0].deletedAt).not.toBeNull()

    const logEntry = await handler.buildLog!({ input: {} as any, result, ctx, snapshots: {} })
    expect(handler.undo).toBeDefined()
    await handler.undo!({
      input: {} as any,
      ctx,
      logEntry: { ...(logEntry as any), commandPayload: (logEntry as any).payload } as unknown as CommandUndoLogEntry,
    })
    expect(seededCartLines[0].deletedAt).toBeNull()
  })

  // Step 5.5 — trigger-isolation gate (§14/§15): removing a line is not one of the §5.2
  // re-price triggers either — `removeLineCommand.execute` never emits `cart.price.changed`.
  it('never fires cart.price.changed — removing a line is not one of the §5.2 re-price triggers', async () => {
    seededCartLines = [{
      id: 'line-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      lineNumber: 1,
      productId: 'product-1',
      variantId: null,
      sku: null,
      name: 'Widget',
      optionValues: null,
      quantity: '1',
      unitPriceNet: '10',
      unitPriceGross: '12',
      taxRate: '20',
      priceKindId: null,
      priceRowId: 'price-row-1',
      priceTierMinQuantity: 1,
      pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(1),
      discountTotalNet: null,
      promotionId: null,
      origin: 'customer',
      configuration: null,
      addedByActorType: 'buyer',
      addedByActorId: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    }]
    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }, ctx)

    expect(result.removed).toBe(true)
    expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.price.changed')).toBe(false)
  })
})

describe('cart.lines.bulkAdd', () => {
  let orm: MikroORM

  beforeAll(async () => {
    orm = await MikroORM.init({ entities: Object.values(catalogEntities), dbName: 'cart_variant_test', connect: false })
  })

  afterAll(async () => {
    await orm?.close(true)
  })

  beforeEach(resetFixtures)

  it('prevalidates every bulk input before any entry is persisted', async () => {
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    await expect(handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep', lines: [
      { productId: 'product-1', quantity: '1' },
      { productId: 'product-1', quantity: '1000000000000' },
    ] }, makeCtx({ em }))).rejects.toMatchObject({ status: 400, body: { code: 'cart_quantity_invalid' } })
    expect(em.persist).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)
  })

  it.each([
    ['999999999999.9998', '999999999999.9999'],
    ['999999999999.9991', '999999999999.9993'],
  ])('preserves a bulk increment of boundary quantity %s', async (initial, expected) => {
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep', lines: [
      { productId: 'product-1', quantity: initial },
      { productId: 'product-1', quantity: '0.0001' },
    ] }, makeCtx({ em: makeEm() }))
    expect(result.results[1]).toMatchObject({ status: 'merged', line: { quantity: expected } })
  })

  it.each([0, 1])('uses the committed quantity after waiting for the lock with %i initial units', async (initialQuantity) => {
    const addHandler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const bulkHandler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const input = { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', addedByActorType: 'rep' as const }
    if (initialQuantity) {
      await addHandler.execute({ ...input, quantity: initialQuantity }, makeCtx({ em: makeEm() }))
    }
    const em = makeEm()
    em.execute.mockImplementationOnce(async () => {
      seededCartLines = seededCartLines.map((line) => ({ ...line }))
      await addHandler.execute({ ...input, quantity: 5 }, makeCtx({ em: makeEm() }))
      return [{ locked: true }]
    })

    const result = await bulkHandler.execute(
      { ...input, lines: [{ productId: input.productId, quantity: 2 }] },
      makeCtx({ em }),
    )

    expect(result.results[0]).toMatchObject({ status: 'merged', line: { quantity: String(initialQuantity + 7) } })
    expect(seededCartLines).toHaveLength(1)
    expect(Number(seededCartLines[0].quantity)).toBe(initialQuantity + 7)
    expect(seededCarts[0].totals.grandTotalGrossAmount).toBe((initialQuantity + 7) * 12)
  })

  it('allocates line numbers after a preceding writer commits', async () => {
    seededProducts.push(makeProductFixture({ id: 'product-2' }))
    const addHandler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const bulkHandler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep' as const }
    const em = makeEm()
    em.execute.mockImplementationOnce(async () => {
      await addHandler.execute({ ...scope, productId: 'product-2', quantity: 1 }, makeCtx({ em: makeEm() }))
      return [{ locked: true }]
    })

    const result = await bulkHandler.execute(
      { ...scope, lines: [{ productId: 'product-1', quantity: 2 }] },
      makeCtx({ em }),
    )

    expect(result.results[0]).toMatchObject({ status: 'added', line: { lineNumber: 2 } })
    expect(seededCartLines.map((line) => line.lineNumber)).toEqual([1, 2])
  })

  it('rejects a variant from another product before quantity rules, pricing or persistence', async () => {
    seededProducts = [makeProductFixture({ minOrderQty: 10 })]
    seededVariants = [{
      id: 'variant-2',
      product: Reference.create(orm.em.fork().getReference(CatalogProduct, 'product-2')),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: null,
      isActive: true,
    }]
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')

    const result = await handler.execute({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      addedByActorType: 'rep',
      lines: [{ productId: 'product-1', variantId: 'variant-2', quantity: 1 }],
    }, makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } }))

    expect(result).toEqual({
      addedCount: 0,
      rejectedCount: 1,
      results: [{ index: 0, status: 'rejected', reason: 'product_unavailable' }],
    })
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(seededCartLines).toHaveLength(0)
    expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.line.added')).toBe(false)
  })

  it.each([false, true])('keeps valid variant pricing independent of a mismatched entry (invalid first: %s)', async (invalidFirst) => {
    seededProducts = [makeProductFixture(), makeProductFixture({ id: 'product-2' })]
    seededVariants = [{
      id: 'variant-2',
      product: Reference.create(orm.em.fork().getReference(CatalogProduct, 'product-2')),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: null,
      isActive: true,
    }]
    seededPriceRows = [
      { id: 'cheap-price', product: 'product-1', variant: null },
      { id: 'parent-price', product: 'product-2', variant: null },
      { id: 'variant-price', product: 'product-2', variant: 'variant-2' },
    ]
    const valid = { productId: 'product-2', variantId: 'variant-2', quantity: 2 }
    const invalid = { productId: 'product-1', variantId: 'variant-2', quantity: 1 }
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')

    const result = await handler.execute({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      addedByActorType: 'rep',
      lines: invalidFirst ? [invalid, valid] : [valid, invalid],
    }, makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } }))

    expect(result.addedCount).toBe(1)
    expect(result.rejectedCount).toBe(1)
    expect(result.results[invalidFirst ? 0 : 1]).toEqual({
      index: invalidFirst ? 0 : 1, status: 'rejected', reason: 'product_unavailable',
    })
    expect(resolveLinePrice).toHaveBeenCalledTimes(1)
    expect(resolveLinePrice).toHaveBeenCalledWith(
      em, [seededPriceRows[1], seededPriceRows[2]], expect.objectContaining({ quantity: 2 }),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID }),
    )
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0]).toMatchObject({ productId: 'product-2', variantId: 'variant-2', quantity: '2' })
  })

  it('does not merge a mismatched variant into an existing line', async () => {
    seededVariants = [{
      id: 'variant-2',
      product: { id: 'product-2' },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: null,
      isActive: true,
    }]
    seededCartLines = [{
      id: 'existing-line', cartId: CART_ID, productId: 'product-1', variantId: 'variant-2',
      quantity: '3', configuration: null, promotionId: null, deletedAt: null, discountTotalNet: null,
      tenantId: TENANT_ID, organizationId: ORG_ID,
    }]
    const before = { ...seededCartLines[0] }
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')

    const result = await handler.execute({
      tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep',
      lines: [{ productId: 'product-1', variantId: 'variant-2', quantity: 1 }],
    }, makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } }))

    expect(result.results).toEqual([{ index: 0, status: 'rejected', reason: 'product_unavailable' }])
    expect(seededCartLines).toEqual([before])
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('partially succeeds with per-entry warnings on a mix of valid and invalid entries', async () => {
    seededProducts = [makeProductFixture({ minOrderQty: 3 })]
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const ctx = makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } })

    const result = await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        addedByActorType: 'rep',
        lines: [
          { productId: 'product-1', quantity: 5 },
          { productId: 'product-1', quantity: 1 },
          { productId: 'does-not-exist', quantity: 2 },
        ],
      },
      ctx,
    )

    expect(result.addedCount).toBe(1)
    expect(result.rejectedCount).toBe(2)
    expect(result.results[0]).toMatchObject({ index: 0, status: 'added' })
    expect(result.results[1]).toMatchObject({ index: 1, status: 'rejected', reason: 'quantity_below_minimum', nearestValid: 3 })
    expect(result.results[2]).toMatchObject({ index: 2, status: 'rejected', reason: 'product_unavailable' })
    expect(seededCartLines).toHaveLength(1)
  })

  it('rejects the whole call outright at more than 100 entries, without touching the cart', async () => {
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    const ctx = makeCtx({ em })
    const lines = Array.from({ length: 101 }, () => ({ productId: 'product-1', quantity: 1 }))

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep', lines }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(400)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(em.fork).not.toHaveBeenCalled()
  })

  // TC-CART-R1-04/R1-10: mixing a visible and a scope-restricted product in one batch adds
  // the visible one, reports the restricted one per-line (never a whole-batch failure), and
  // emits `cart.line.visibility_rejected` ONCE for the request with the correct count — not
  // once per rejected entry, and not counting the unrelated quantity-rule rejection below.
  it('adds the visible entry, rejects the restricted one by visibility, and emits one visibility_rejected event with rejectedCount 1', async () => {
    seededProducts = [
      makeProductFixture({ id: 'product-1' }),
      makeProductFixture({ id: 'product-2', sku: 'WIDGET-2', minOrderQty: 10 }),
      makeProductFixture({ id: 'product-3' }),
    ]
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const loadScopedProducts = jest.fn(async () =>
      new Map([
        ['product-1', { id: 'product-1', categoryIds: ['cat-a'], tagIds: [], isActive: true }],
        ['product-3', { id: 'product-3', categoryIds: ['cat-b'], tagIds: [], isActive: true }],
      ]),
    )
    const ctx = makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice }, catalogScopedProductService: { loadScopedProducts } })

    const result = await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        addedByActorType: 'rep',
        assortmentScope: [{ categoryIds: ['cat-a'] }] as any,
        lines: [
          { productId: 'product-1', quantity: 1 },
          { productId: 'product-2', quantity: 1 }, // rejected by the UNRELATED quantity rule, not visibility
          { productId: 'product-3', quantity: 1 }, // rejected by visibility (outside cat-a)
        ],
      },
      ctx,
    )

    expect(result.addedCount).toBe(1)
    expect(result.rejectedCount).toBe(2)
    expect(result.results[0]).toMatchObject({ index: 0, status: 'added' })
    expect(result.results[1]).toMatchObject({ index: 1, status: 'rejected', reason: 'quantity_below_minimum' })
    expect(result.results[2]).toMatchObject({ index: 2, status: 'rejected', reason: 'product_unavailable' })

    const visibilityRejectedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
    expect(visibilityRejectedCalls).toHaveLength(1)
    expect(visibilityRejectedCalls[0][1]).toMatchObject({ cartId: CART_ID, rejectedCount: 1, triggeredBy: 'lines.bulkAdd' })
  })

  it('emits no visibility_rejected event when nothing was rejected for visibility', async () => {
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const ctx = makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } })

    await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep', lines: [{ productId: 'product-1', quantity: 1 }] },
      ctx,
    )

    expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.line.visibility_rejected')).toBe(false)
  })
})

// Step 7.5 — §9: "A locked cart that a client tries to mutate returns 423 Locked with the
// checkout session id, not a generic error." `loadMutableCart`'s own `assertCartNotLocked`
// call runs for EVERY caller, before the `requireActive` branch, so a locked cart always
// gets 423 regardless of `requireActive`.
describe('cart lock-awareness (Step 7.5)', () => {
  beforeEach(resetFixtures)

  function lockCart(): void {
    seededCarts[0] = { ...seededCarts[0], status: 'locked', checkoutSessionId: 'checkout-session-1' }
  }

  it('cart.lines.add returns 423 cart_locked with the checkoutSessionId, not the generic 404', async () => {
    lockCart()
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'rep' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_locked',
      checkoutSessionId: 'checkout-session-1',
    })
  })

  it('cart.lines.update returns 423 cart_locked with the checkoutSessionId, not the generic 404', async () => {
    lockCart()
    seededCartLines = [{
      id: 'line-1', tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineNumber: 1,
      productId: 'product-1', variantId: null, sku: null, name: 'Widget', optionValues: null,
      quantity: '5', unitPriceNet: '10', unitPriceGross: '12', taxRate: '20', priceKindId: null,
      priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(5), discountTotalNet: null, promotionId: null,
      origin: 'customer', configuration: null, addedByActorType: 'buyer', addedByActorId: null,
      metadata: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
    }]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 8 }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_locked',
      checkoutSessionId: 'checkout-session-1',
    })
  })

  it('cart.lines.bulkAdd returns 423 cart_locked with the checkoutSessionId, not the generic 404', async () => {
    lockCart()
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep', lines: [{ productId: 'product-1', quantity: 1 }] },
        ctx,
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_locked',
      checkoutSessionId: 'checkout-session-1',
    })
  })

  it('cart.lines.remove ALSO returns 423 cart_locked, not a silent success', async () => {
    lockCart()
    seededCartLines = [{
      id: 'line-1', tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineNumber: 1,
      productId: 'product-1', variantId: null, sku: null, name: 'Widget', optionValues: null,
      quantity: '1', unitPriceNet: '10', unitPriceGross: '12', taxRate: '20', priceKindId: null,
      priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(1), discountTotalNet: null, promotionId: null,
      origin: 'customer', configuration: null, addedByActorType: 'buyer', addedByActorId: null,
      metadata: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
    }]
    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_locked',
      checkoutSessionId: 'checkout-session-1',
    })
    expect(seededCartLines[0].deletedAt).toBeNull()
  })

  it('cart.lines.remove returns 409 cart_not_active carrying the real status for a converted cart', async () => {
    seededCarts[0] = { ...seededCarts[0], status: 'converted' }
    seededCartLines = [{
      id: 'line-1', tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineNumber: 1,
      productId: 'product-1', variantId: null, sku: null, name: 'Widget', optionValues: null,
      quantity: '1', unitPriceNet: '10', unitPriceGross: '12', taxRate: '20', priceKindId: null,
      priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(1), discountTotalNet: null, promotionId: null,
      origin: 'customer', configuration: null, addedByActorType: 'buyer', addedByActorId: null,
      metadata: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
    }]
    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_not_active',
      status: 'converted',
    })
    expect(seededCartLines[0].deletedAt).toBeNull()
  })

  it('cart.lines.remove reactivates an abandoned basket and removes the line', async () => {
    const abandonedAt = new Date('2026-10-20T10:00:00.000Z')
    seededCarts[0] = {
      ...seededCarts[0],
      status: 'abandoned',
      resolvedAt: abandonedAt,
      lastActivityAt: abandonedAt,
      expiresAt: new Date('2026-10-25T10:00:00.000Z'),
    }
    seededCartLines = [{
      id: 'line-1', tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineNumber: 1,
      productId: 'product-1', variantId: null, sku: null, name: 'Widget', optionValues: null,
      quantity: '1', unitPriceNet: '10', unitPriceGross: '12', taxRate: '20', priceKindId: null,
      priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(1), discountTotalNet: null, promotionId: null,
      origin: 'customer', configuration: null, addedByActorType: 'buyer', addedByActorId: null,
      metadata: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
    }]
    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const em = makeEm()
    const ctx = makeCtx({ em })

    await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }, ctx)

    expect(seededCarts[0].status).toBe('active')
    expect(seededCarts[0].resolvedAt).toBeNull()
    expect(seededCarts[0].lastActivityAt.getTime()).toBeGreaterThan(abandonedAt.getTime())
    expect(seededCarts[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000)
    expect(seededCartLines[0].deletedAt).not.toBeNull()
  })
})

// Step 8.5 — QA finding F15: a write against a non-active (merged/expired/abandoned/
// converted) cart used to collapse into the SAME generic `404 cart not found` as a wrong-
// tenant/nonexistent lookup. `cart.mdx` documents `409` for this case and `GET /current`
// already discloses the real `status` with a `200`, so `loadMutableCart`'s `requireActive`
// branch (`commands/lines.ts`) now throws a distinguishable `409 cart_not_active` carrying
// that status instead. All four line-mutation callers (`.add`/`.update`/`.bulkAdd`/
// `.remove`) pass `requireActive: true` and are affected equally.
describe('cart non-active-cart write gate (Step 8.5, QA F15)', () => {
  beforeEach(resetFixtures)

  it('cart.lines.add returns 409 cart_not_active carrying the real status for a merged cart', async () => {
    seededCarts[0] = { ...seededCarts[0], status: 'merged' }
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'rep' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_not_active',
      status: 'merged',
    })
  })

  it('cart.lines.update returns 409 cart_not_active carrying the real status for an expired cart', async () => {
    seededCarts[0] = { ...seededCarts[0], status: 'expired' }
    seededCartLines = [{
      id: 'line-1', tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineNumber: 1,
      productId: 'product-1', variantId: null, sku: null, name: 'Widget', optionValues: null,
      quantity: '5', unitPriceNet: '10', unitPriceGross: '12', taxRate: '20', priceKindId: null,
      priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(5), discountTotalNet: null, promotionId: null,
      origin: 'customer', configuration: null, addedByActorType: 'buyer', addedByActorId: null,
      metadata: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
    }]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 8 }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_not_active',
      status: 'expired',
    })
  })

  it('cart.lines.bulkAdd returns 409 cart_not_active carrying the real status for a converted cart', async () => {
    seededCarts[0] = { ...seededCarts[0], status: 'converted' }
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, addedByActorType: 'rep', lines: [{ productId: 'product-1', quantity: 1 }] },
        ctx,
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(409)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({
      code: 'cart_not_active',
      status: 'converted',
    })
  })

  // Regression: a `locked` cart MUST still win the distinguishable `423 cart_locked` —
  // `assertCartNotLocked` runs before the `requireActive` check this step changed, so this
  // step's edit must not have disturbed that ordering.
  it('cart.lines.add still returns 423 cart_locked (not 409) for a locked cart', async () => {
    seededCarts[0] = { ...seededCarts[0], status: 'locked', checkoutSessionId: 'checkout-session-1' }
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'rep' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({ code: 'cart_locked' })
  })

  // Regression: a `kind = 'proposal'` cart is invisible to `loadMutableCart`'s own
  // `{ kind: 'basket' }` lookup filter entirely — it falls through the `!cart` branch (plain
  // `404 cart not found`), never reaching the `requireActive` check this step changed.
  it('cart.lines.add still returns a plain 404 (not 409) for a kind=proposal cart', async () => {
    seededCarts[0] = { ...seededCarts[0], kind: 'proposal' }
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({ em })

    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'rep' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
    expect((captured as { body: Record<string, unknown> }).body).not.toMatchObject({ code: 'cart_not_active' })
  })
})

// Step 8.2 — QA finding F12: every line-mutation command now re-evaluates promotions and
// recomputes `Cart.totals` as a whole-cart aggregate (`buildPromotionsEffectsPhase` +
// `buildRecomputeCartTotalsPhase`), instead of only ever touching the single line it
// mutates. These tests encode the exact live repro from the finding.
describe('cart promotions + totals recompute (Step 8.2, QA F12)', () => {
  beforeEach(resetFixtures)

  function makeBareLine(overrides: Row = {}): Row {
    return {
      id: 'line-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      lineNumber: 1,
      productId: 'product-1',
      variantId: null,
      sku: null,
      name: 'Widget',
      optionValues: null,
      quantity: '1',
      unitPriceNet: '10',
      unitPriceGross: '12',
      taxRate: '20',
      priceKindId: null,
      priceRowId: 'price-row-1',
      priceTierMinQuantity: 1,
      pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(1),
      discountTotalNet: null,
      promotionId: null,
      origin: 'customer',
      configuration: null,
      addedByActorType: 'buyer',
      addedByActorId: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      ...overrides,
    }
  }

  // Regression guard: `Cart.totals` must never again land at the zeroed placeholder QA F12
  // found — a plain add with no promotions in play returns a real, non-zero aggregate.
  it('a plain add with no promotions returns non-zero totals, never the zeroed placeholder', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2, addedByActorType: 'rep' },
      ctx,
    )

    expect(result.status).toBe('added')
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 20, grandTotalGrossAmount: 24 })
    expect(seededCarts[0].totalsComputedAt).toBeInstanceOf(Date)
  })

  // Live repro row 2: 2 units qualify for a "2+ items" promotion (simulated here via a
  // quantity-gated `promotionsService.evaluate` mock, since this is a Jest-level test of
  // cart's own orchestration, not the real rule engine). PATCH-ing the quantity to 1 must
  // drop the promotion out of totals AND clear the line's own stale `discountTotalNet` —
  // not merely halve it, since below the "2+" threshold the promotion no longer applies at
  // all. This also exercises `lib/promotionContext.ts`'s Step 8.2 fix: a line's discount is
  // re-derived from EVERY evaluation, not left stale from a PRIOR one that no longer holds.
  it('PATCH-ing quantity below a "2+ items" promotion threshold drops the discount and recomputes totals', async () => {
    seededCartLines = [makeBareLine({ quantity: '2', discountTotalNet: '-1.0000' })]
    seededCarts[0] = { ...seededCarts[0], totals: { subtotalNetAmount: 20, subtotalGrossAmount: 24, discountTotalAmount: 1, taxTotalAmount: 4, grandTotalNetAmount: 19, grandTotalGrossAmount: 23 } }
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    const evaluate = jest.fn(async ({ items }: any) => {
      const line = items[0]
      if (Number(line.quantity) >= 2) {
        return {
          appliedPromotions: [
            {
              promotionId: 'promo-1',
              effects: [{ type: 'LINE_DISCOUNT', targetLineId: line.lineId, amountNet: '-1.0000', amountGross: '-1.2000' }],
            },
          ],
        }
      }
      return { appliedPromotions: [] }
    })
    const ctx = makeCtx({ em, promotionsService: { evaluate } })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 1 }, ctx)

    expect(result.status).toBe('updated')
    if (result.status !== 'updated') throw new Error('expected updated')
    expect(result.line.quantity).toBe('1')
    expect(result.line.discountTotalNet).toBeNull()
    expect(seededCartLines[0].discountTotalNet).toBeNull()
    expect(seededCarts[0].totals).toMatchObject({ discountTotalAmount: 0, grandTotalNetAmount: 10, grandTotalGrossAmount: 12 })
  })

  function makeVisibleScopeCtx(options: Pick<Parameters<typeof makeCtx>[0], 'catalogBuyerPricingService'> = {}) {
    const loadScopedProducts = jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: ['cat-a'], tagIds: [], isActive: true }]]))
    return makeCtx({ em: makeEm(), catalogScopedProductService: { loadScopedProducts }, ...options })
  }

  it('cart.lines.update reprices a newly visible line in the same tier before counting it in cart totals', async () => {
    seededCartLines = [makeBareLine({ quantity: '2', unitPriceNet: '8', unitPriceGross: '9.6', flagState: 'product_unavailable' })]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 3, assortmentScope: [{ categoryIds: ['cat-a'] }] },
      makeVisibleScopeCtx(),
    )

    expect(result.status).toBe('updated')
    if (result.status !== 'updated') throw new Error('[internal] expected updated')
    expect(seededCartLines[0].flagState).toBeNull()
    expect(result.line).toMatchObject({ quantity: '3', unitPriceNet: '10', unitPriceGross: '12', priceRowId: 'price-row-1' })
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 30, grandTotalGrossAmount: 36 })
    expect(result.priceChanges).toEqual([{
      lineId: 'line-1',
      productId: 'product-1',
      oldUnitPriceNet: '8',
      newUnitPriceNet: '10',
      oldUnitPriceGross: '9.6',
      newUnitPriceGross: '12',
      reason: 'stale_snapshot',
    }])
    expect(seededCarts[0].lastPriceChangeAt).toBeInstanceOf(Date)
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.price.changed', expect.objectContaining({ cartId: CART_ID, changes: result.priceChanges }))
  })

  it('cart.lines.update leaves a newly visible line flagged when no current price can be resolved', async () => {
    seededCartLines = [makeBareLine({ quantity: '2', flagState: 'product_unavailable' })]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice({ priceRow: null }))

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 3, assortmentScope: [{ categoryIds: ['cat-a'] }] },
      makeVisibleScopeCtx({ catalogBuyerPricingService: { resolveLinePrice } }),
    )

    expect(result).toEqual({ status: 'rejected', reason: 'product_not_priceable' })
    expect(seededCartLines[0]).toMatchObject({ quantity: '2', flagState: 'product_unavailable' })
    expect(seededCarts[0].lastPriceChangeAt).toBeUndefined()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('cart.lines.update keeps a product_unavailable flag when no assortment scope is enforced', async () => {
    seededCartLines = [makeBareLine({ quantity: '2', flagState: 'product_unavailable' })]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 3 }, makeCtx({ em: makeEm() }))

    expect(result.status).toBe('updated')
    expect(seededCartLines[0].flagState).toBe('product_unavailable')
  })

  it('cart.lines.add merging into a stale product_unavailable line clears the flag and counts it in Cart.totals', async () => {
    seededCartLines = [makeBareLine({ quantity: '2', flagState: 'product_unavailable' })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 3, addedByActorType: 'rep', assortmentScope: [{ categoryIds: ['cat-a'] }] },
      makeVisibleScopeCtx(),
    )

    expect(result.status).toBe('merged')
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0].flagState).toBeNull()
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 50, grandTotalGrossAmount: 60 })
  })

  it('cart.lines.add merging into a product_unavailable line keeps the flag when no assortment scope is enforced', async () => {
    seededCartLines = [makeBareLine({ quantity: '2', flagState: 'product_unavailable' })]
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 3, addedByActorType: 'rep' },
      makeCtx({ em: makeEm() }),
    )

    expect(result.status).toBe('merged')
    expect(seededCartLines[0].flagState).toBe('product_unavailable')
  })

  it('cart.lines.bulkAdd merging into a stale product_unavailable line clears the flag and counts it in Cart.totals', async () => {
    seededCartLines = [makeBareLine({ quantity: '2', flagState: 'product_unavailable' })]
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')

    const result = await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        addedByActorType: 'rep',
        assortmentScope: [{ categoryIds: ['cat-a'] }],
        lines: [{ productId: 'product-1', quantity: 3 }],
      },
      makeVisibleScopeCtx(),
    )

    expect(result.results).toEqual([expect.objectContaining({ index: 0, status: 'merged' })])
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0].flagState).toBeNull()
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 50, grandTotalGrossAmount: 60 })
  })

  // Live repro row 3: deleting the cart's last remaining line must zero every total field,
  // never leave a stale non-zero `grandTotalNetAmount` behind.
  it('deleting the last remaining line zeroes every total field', async () => {
    seededCartLines = [makeBareLine()]
    seededCarts[0] = { ...seededCarts[0], totals: { subtotalNetAmount: 10, subtotalGrossAmount: 12, discountTotalAmount: 0, taxTotalAmount: 2, grandTotalNetAmount: 10, grandTotalGrossAmount: 12 } }
    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const em = makeEm()
    const ctx = makeCtx({ em })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }, ctx)

    expect(result.removed).toBe(true)
    expect(seededCarts[0].totals).toMatchObject({
      subtotalNetAmount: 0,
      subtotalGrossAmount: 0,
      discountTotalAmount: 0,
      taxTotalAmount: 0,
      grandTotalNetAmount: 0,
      grandTotalGrossAmount: 0,
    })
  })

  // Task brief point 7: undo must restore `Cart.totals`, not just the line — a REAL
  // `cart.reprice` dispatch (via a test-local `commandBus` that delegates to the shared
  // `commandRegistry`, not a faked result) is what makes this assertion meaningful.
  function makeRealDispatchingCommandBus() {
    return {
      execute: jest.fn(async (id: string, opts: any) => {
        const target = getHandler<any, any>(id)
        const result = await target.execute(opts.input, opts.ctx)
        return { result, logEntry: null }
      }),
    }
  }

  it('undo of cart.lines.add restores Cart.totals to the pre-mutation value, not just the line', async () => {
    seededCartLines = [makeBareLine({ id: 'line-0' })]
    seededCarts[0] = { ...seededCarts[0], totals: { subtotalNetAmount: 10, subtotalGrossAmount: 12, discountTotalAmount: 0, taxTotalAmount: 2, grandTotalNetAmount: 10, grandTotalGrossAmount: 12 } }
    seededProducts = [...seededProducts, makeProductFixture({ id: 'product-2', sku: 'WIDGET-2' })]

    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({ em, commandBus: makeRealDispatchingCommandBus() })

    const addResult = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-2', quantity: 1, addedByActorType: 'rep' },
      ctx,
    )
    expect(addResult.status).toBe('added')
    expect(seededCarts[0].totals.grandTotalNetAmount).toBe(20)

    const logEntry = await handler.buildLog!({ input: {} as any, result: addResult, ctx, snapshots: {} })
    await handler.undo!({
      input: {} as any,
      ctx,
      logEntry: { ...(logEntry as any), commandPayload: (logEntry as any).payload } as unknown as CommandUndoLogEntry,
    })

    expect(seededCarts[0].totals.grandTotalNetAmount).toBe(10)
  })

  it('undo of cart.lines.remove restores Cart.totals to the pre-removal value, not just the line', async () => {
    seededCartLines = [makeBareLine()]
    seededCarts[0] = { ...seededCarts[0], totals: { subtotalNetAmount: 10, subtotalGrossAmount: 12, discountTotalAmount: 0, taxTotalAmount: 2, grandTotalNetAmount: 10, grandTotalGrossAmount: 12 } }

    const handler = getHandler<CartLinesRemoveInput, CartLinesRemoveResult>('cart.lines.remove')
    const em = makeEm()
    const ctx = makeCtx({ em, commandBus: makeRealDispatchingCommandBus() })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }, ctx)
    expect(result.removed).toBe(true)
    expect(seededCarts[0].totals.grandTotalNetAmount).toBe(0)

    const logEntry = await handler.buildLog!({ input: {} as any, result, ctx, snapshots: {} })
    await handler.undo!({
      input: {} as any,
      ctx,
      logEntry: { ...(logEntry as any), commandPayload: (logEntry as any).payload } as unknown as CommandUndoLogEntry,
    })

    expect(seededCartLines[0].deletedAt).toBeNull()
    expect(seededCarts[0].totals.grandTotalNetAmount).toBe(10)
  })
})

describe('cart.lines.update / cart.lines.remove advisory lock', () => {
  beforeEach(resetFixtures)

  function seedCustomerLine(): Row {
    const line = {
      id: 'line-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      lineNumber: 1,
      productId: 'product-1',
      variantId: null,
      sku: null,
      name: 'Widget',
      optionValues: null,
      quantity: '5',
      unitPriceNet: '10',
      unitPriceGross: '12',
      taxRate: '20',
      priceKindId: null,
      priceRowId: 'price-row-1',
      priceTierMinQuantity: 1,
      pricedAt: new Date('2026-01-01T00:00:00.000Z'),
      lineTotals: makeLineTotalsFixture(5),
      discountTotalNet: null,
      promotionId: null,
      origin: 'customer',
      configuration: null,
      addedByActorType: 'buyer',
      addedByActorId: null,
      metadata: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      deletedAt: null,
    }
    seededCartLines = [line]
    return line
  }

  async function runAfterLockRace(
    commandId: 'cart.lines.update' | 'cart.lines.remove',
    race: (row: Row) => void,
    extraInput: Record<string, unknown> = {},
  ) {
    seedCustomerLine()
    const handler = getHandler<any, any>(commandId)
    const em = makeEm()
    const lockKeys: string[] = []
    let armed = false
    em.execute.mockImplementation(async (sql: string, params: string[]) => {
      lockKeys.push(params[0])
      armed = sql.includes('pg_try_advisory_xact_lock')
      return [{ locked: true }]
    })
    em.refresh.mockImplementation(async (row: Row) => {
      if (armed) race(row)
      return row
    })
    const input = commandId === 'cart.lines.update'
      ? { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 5 }
      : { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }
    let captured: unknown
    try {
      await handler.execute({ ...input, ...extraInput }, makeCtx({ em }))
    } catch (err) {
      captured = err
    }
    return { captured, lockKeys, em }
  }

  it.each(['cart.lines.update', 'cart.lines.remove'] as const)(
    '%s answers the no-oracle 404 when a merge rotated the cart token the route resolved the cart with',
    async (commandId) => {
      seededCarts.find((row) => row.id === CART_ID)!.tokenHash = 'route-token-hash'
      const { captured, em } = await runAfterLockRace(
        commandId,
        (row) => {
          if (row.id === CART_ID) row.tokenHash = 'rotated-by-merge'
        },
        { cartTokenHash: 'route-token-hash' },
      )

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(404)
      expect((captured as { body?: Record<string, unknown> }).body).toEqual({ error: '[internal] cart not found' })
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(seededCartLines[0].deletedAt).toBeNull()
      expect(seededCartLines[0].quantity).toBe('5')
    },
  )

  it.each(['cart.lines.update', 'cart.lines.remove'] as const)(
    '%s proceeds when the cart token the route resolved the cart with still holds under the lock',
    async (commandId) => {
      seededCarts.find((row) => row.id === CART_ID)!.tokenHash = 'route-token-hash'
      const { captured } = await runAfterLockRace(commandId, () => undefined, { cartTokenHash: 'route-token-hash' })

      expect(captured).toBeUndefined()
    },
  )

  it.each(['cart.lines.update', 'cart.lines.remove'] as const)(
    '%s takes the per-cart advisory lock and answers 423 once a concurrent cart.lock committed inside it',
    async (commandId) => {
      const { captured, lockKeys } = await runAfterLockRace(commandId, (row) => {
        if (row.id === CART_ID) {
          row.status = 'locked'
          row.checkoutSessionId = 'other-session'
        }
      })

      expect(lockKeys).toEqual([`cart:lines:${CART_ID}`])
      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(423)
      expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_locked', checkoutSessionId: 'other-session' })
      expect(seededCartLines[0].deletedAt).toBeNull()
      expect(seededCartLines[0].quantity).toBe('5')
    },
  )

  it.each(['cart.lines.update', 'cart.lines.remove'] as const)(
    '%s answers 409 cart_not_active once the cart left active inside the lock',
    async (commandId) => {
      const { captured } = await runAfterLockRace(commandId, (row) => {
        if (row.id === CART_ID) row.status = 'merged'
      })

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(409)
      expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status: 'merged' })
      expect(seededCartLines[0].deletedAt).toBeNull()
    },
  )

  it.each(['cart.lines.update', 'cart.lines.remove'] as const)(
    '%s answers 409 cart_currency_changed when the cart currency changed after looking up its precision',
    async (commandId) => {
      const { captured, em } = await runAfterLockRace(commandId, (row) => {
        if (row.id === CART_ID) row.currencyCode = 'JPY'
      })

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(409)
      expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_currency_changed' })
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(seededCartLines[0].deletedAt).toBeNull()
      expect(seededCartLines[0].quantity).toBe('5')
    },
  )

  it.each(['cart.lines.update', 'cart.lines.remove'] as const)(
    '%s refuses with 404 when the line was removed by a concurrent writer before the lock granted',
    async (commandId) => {
      const { captured } = await runAfterLockRace(commandId, (row) => {
        if (row.id === 'line-1') row.deletedAt = new Date()
      })

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(404)
    },
  )

  it('cart.lines.update judges the price tier against the line read under the lock, re-pricing a line a concurrent update moved to another tier', async () => {
    seedCustomerLine()
    seededPriceRows = [
      { id: 'price-row-1', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 1, maxQuantity: 9 },
      { id: 'price-row-10', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 10, maxQuantity: null },
    ]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    let armed = false
    em.execute.mockImplementation(async (sql: string) => {
      armed = sql.includes('pg_try_advisory_xact_lock')
      return [{ locked: true }]
    })
    em.refresh.mockImplementation(async (row: Row) => {
      if (armed && row.id === 'line-1') {
        row.quantity = '12'
        row.priceRowId = 'price-row-10'
        row.priceTierMinQuantity = 10
        row.unitPriceNet = '8'
        row.unitPriceGross = '9.6'
      }
      return row
    })
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    const ctx = makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } })

    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 6 }, ctx)

    expect(result.status).toBe('updated')
    if (result.status !== 'updated') throw new Error('expected updated')
    expect(resolveLinePrice).toHaveBeenCalledTimes(1)
    expect(result.line.quantity).toBe('6')
    expect(result.line.priceRowId).toBe('price-row-1')
    expect(result.priceChanges).toEqual([
      expect.objectContaining({ lineId: 'line-1', oldUnitPriceNet: '8', newUnitPriceNet: '10', reason: 'tier_change' }),
    ])
  })

  it('cart.lines.update rolls back and answers product_not_priceable when the tier found under the lock has no price', async () => {
    seedCustomerLine()
    seededPriceRows = [{ id: 'price-row-1', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 1, maxQuantity: 9 }]
    const handler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const em = makeEm()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice({ priceRow: null }))

    const result = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 15 },
      makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } }),
    )

    expect(result).toEqual({ status: 'rejected', reason: 'product_not_priceable' })
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
    expect(seededCartLines[0].quantity).toBe('5')
  })

  it.each(['cart.lines.update', 'cart.lines.remove'] as const)(
    '%s backs off and retries when the cart lock is busy, never mutating before it is held',
    async (commandId) => {
      seedCustomerLine()
      const handler = getHandler<any, any>(commandId)
      const em = makeEm()
      em.execute.mockResolvedValueOnce([{ locked: false }])
      const input = commandId === 'cart.lines.update'
        ? { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1', quantity: 5 }
        : { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'line-1' }

      await handler.execute(input, makeCtx({ em }))

      expect(em.rollback).toHaveBeenCalledTimes(1)
      expect(em.execute).toHaveBeenCalledTimes(2)
      expect(em.commit).toHaveBeenCalledTimes(1)
    },
  )
})

describe('cart.lines.add / cart.lines.bulkAdd status re-check inside the advisory lock', () => {
  beforeEach(resetFixtures)

  function armLockRace(em: any, race: (row: Row) => void) {
    let armed = false
    em.execute.mockImplementation(async (sql: string) => {
      armed = sql.includes('pg_try_advisory_xact_lock')
      return [{ locked: true }]
    })
    em.refresh.mockImplementation(async (row: Row) => {
      if (armed) race(row)
      return row
    })
  }

  it('cart.lines.add answers 423 and adds nothing when a concurrent cart.lock committed before the lock granted', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === CART_ID) row.status = 'locked'
    })
    let captured: unknown
    try {
      await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'system' }, makeCtx({ em }))
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(423)
    expect(seededCartLines).toHaveLength(0)
  })

  it('cart.lines.bulkAdd answers 409 cart_not_active and adds nothing when the cart left active before the lock granted', async () => {
    const handler = getHandler<any, any>('cart.lines.bulkAdd')
    const em = makeEm()
    armLockRace(em, (row) => {
      if (row.id === CART_ID) row.status = 'merged'
    })
    let captured: unknown
    try {
      await handler.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lines: [{ productId: 'product-1', quantity: 1 }], addedByActorType: 'system' },
        makeCtx({ em }),
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { body?: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status: 'merged' })
    expect(seededCartLines).toHaveLength(0)
  })
})

describe('simple product default-variant resolution (#7709) and gross-mode totals (#7710)', () => {
  beforeEach(resetFixtures)

  it('resolves the sole active variant when adding a simple product without variantId and merges with explicit variantId (#7709)', async () => {
    seededProducts = [makeProductFixture({ productType: 'simple', isConfigurable: false })]
    seededVariants = [
      {
        id: 'variant-default',
        product: 'product-1',
        sku: 'SIMPLE-DEF',
        name: 'Default',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        deletedAt: null,
        isActive: true,
        isDefault: true,
      },
    ]
    seededPriceRows = [
      {
        id: 'price-row-variant',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        product: { id: 'product-1' },
        variant: { id: 'variant-default' },
        minQuantity: 1,
        maxQuantity: null,
      },
    ]

    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()

    const first = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2, addedByActorType: 'buyer' },
      makeCtx({ em }),
    )
    expect(first.status).toBe('added')
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0].variantId).toBe('variant-default')
    expect(seededCartLines[0].sku).toBe('SIMPLE-DEF')

    // Adding again with explicit variantId merges into the same line.
    const second = await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        productId: 'product-1',
        variantId: 'variant-default',
        quantity: 1,
        addedByActorType: 'buyer',
      },
      makeCtx({ em }),
    )
    expect(second.status).toBe('merged')
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0].quantity).toBe('3')
  })

  it('does not auto-select a variant for configurable, undefined-type, or multi-variant products without variantId (#7709)', async () => {
    const handler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')

    // Case 1: simple product with 2 active variants -> no auto-select
    seededProducts = [makeProductFixture({ productType: 'simple', isConfigurable: false })]
    seededVariants = [
      { id: 'v-1', product: 'product-1', sku: 'S-1', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, isActive: true },
      { id: 'v-2', product: 'product-1', sku: 'S-2', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, isActive: true },
    ]
    const multiOutcome = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'buyer' },
      makeCtx({ em: makeEm() }),
    )
    expect(multiOutcome.status).toBe('added')
    expect(seededCartLines[0].variantId).toBeNull()

    // Case 2: configurable product with 1 active variant -> no auto-select
    resetFixtures()
    seededProducts = [makeProductFixture({ productType: 'configurable', isConfigurable: true })]
    seededVariants = [
      { id: 'v-only', product: 'product-1', sku: 'C-1', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, isActive: true },
    ]
    const cfgOutcome = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'buyer' },
      makeCtx({ em: makeEm() }),
    )
    expect(cfgOutcome.status).toBe('added')
    expect(seededCartLines[0].variantId).toBeNull()

    // Case 3: simple product with 1 active + 1 inactive/deleted variant -> resolves the 1 active variant
    resetFixtures()
    seededProducts = [makeProductFixture({ productType: 'simple', isConfigurable: false })]
    seededVariants = [
      { id: 'v-active', product: 'product-1', sku: 'A-1', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, isActive: true },
      { id: 'v-inactive', product: 'product-1', sku: 'I-1', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null, isActive: false },
      { id: 'v-deleted', product: 'product-1', sku: 'D-1', tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: new Date(), isActive: true },
    ]
    seededPriceRows = [
      {
        id: 'price-row-active',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        product: { id: 'product-1' },
        variant: { id: 'v-active' },
        minQuantity: 1,
        maxQuantity: null,
      },
    ]
    const activeOnlyOutcome = await handler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'buyer' },
      makeCtx({ em: makeEm() }),
    )
    expect(activeOnlyOutcome.status).toBe('added')
    expect(seededCartLines[0].variantId).toBe('v-active')
  })

  it('resolves the sole active variant in cart.lines.bulkAdd and merges omitted + explicit entries in the same batch (#7709)', async () => {
    seededProducts = [makeProductFixture({ productType: 'simple', isConfigurable: false })]
    seededVariants = [
      {
        id: 'variant-bulk-default',
        product: 'product-1',
        sku: 'BULK-DEF',
        name: 'Default',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        deletedAt: null,
        isActive: true,
        isDefault: true,
      },
      {
        id: 'variant-bulk-inactive',
        product: 'product-1',
        sku: 'BULK-OFF',
        name: 'Inactive',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        deletedAt: null,
        isActive: false,
      },
    ]
    seededPriceRows = [
      {
        id: 'price-row-bulk',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        product: { id: 'product-1' },
        variant: { id: 'variant-bulk-default' },
        minQuantity: 1,
        maxQuantity: null,
      },
    ]
    const handler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')
    const em = makeEm()

    const result = await handler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        lines: [
          { productId: 'product-1', quantity: 2 },
          { productId: 'product-1', variantId: 'variant-bulk-default', quantity: 1 },
        ],
        addedByActorType: 'buyer',
      },
      makeCtx({ em }),
    )
    expect(result.addedCount).toBe(2)
    expect(result.rejectedCount).toBe(0)
    expect(seededCartLines).toHaveLength(1)
    expect(seededCartLines[0].variantId).toBe('variant-bulk-default')
    expect(seededCartLines[0].quantity).toBe('3')
  })

  it('computes exact 40.00 gross and 32.5203 net on 2 x $20.00 gross (23% VAT) in cart.lines.add and same-tier cart.lines.update (#7710)', async () => {
    seededCarts = [makeCartFixture({ taxMode: 'gross', currencyCode: 'USD' })]
    seededPriceRows = [{ id: 'price-row-1', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 1, maxQuantity: 9 }]
    const realSalesCalc = new DefaultSalesCalculationService()
    const addHandler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const updateHandler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const resolveLinePrice = jest.fn(async () =>
      makeResolvedLinePrice({
        amountNet: 16.2602,
        amountNetExact: '16.2602',
        amountGross: 20,
        amountGrossExact: '20',
        taxRatePercent: 23,
      }),
    )
    const em = makeEm()
    const ctx = makeCtx({
      em,
      catalogBuyerPricingService: { resolveLinePrice },
      salesCalculationService: realSalesCalc,
    })

    const outcome = await addHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'buyer' },
      ctx,
    )
    expect(outcome.status).toBe('added')
    expect(seededCartLines[0].lineTotals).toMatchObject({ grossAmount: 20 })

    // Same-tier update 1 -> 2 must refresh BOTH lineTotals and cart.totals without re-calling pricing service
    resolveLinePrice.mockClear()
    const updated = await updateHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: seededCartLines[0].id, quantity: 2 },
      ctx,
    )
    expect(updated.status).toBe('updated')
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(seededCartLines[0].lineTotals).toMatchObject({
      grossAmount: 40,
      netAmount: 32.5203,
      taxAmount: 7.4797,
    })
    expect(seededCarts[0].totals).toMatchObject({
      subtotalGrossAmount: 40,
      grandTotalGrossAmount: 40,
      subtotalNetAmount: 32.5203,
      grandTotalNetAmount: 32.5203,
    })
  })

  it('preserves net-basis unitPriceOverride on a gross-mode cart (#7710)', async () => {
    seededCarts = [makeCartFixture({ channel: 'pay_link', taxMode: 'gross', currencyCode: 'USD' })]
    const realSalesCalc = new DefaultSalesCalculationService()
    const addHandler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const em = makeEm()
    const ctx = makeCtx({
      em,
      systemActor: true,
      catalogBuyerPricingService: {
        resolveLinePrice: jest.fn(async () => makeResolvedLinePrice({ taxRatePercent: 23 })),
      },
      salesCalculationService: realSalesCalc,
    })

    const outcome = await addHandler.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        cartId: CART_ID,
        productId: 'product-1',
        quantity: 2,
        addedByActorType: 'system',
        unitPriceOverride: {
          amount: restoreMoney({ amount: '15.00', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
          basis: 'net',
        },
      },
      ctx,
    )
    expect(outcome.status).toBe('added')
    expect(seededCartLines[0].lineTotals).toMatchObject({
      netAmount: 30,
      grossAmount: 36.9,
      taxAmount: 6.9,
    })
    expect(seededCarts[0].totals).toMatchObject({
      grandTotalNetAmount: 30,
      grandTotalGrossAmount: 36.9,
    })
  })

  it('preserves exact net-authored totals on a gross-mode cart across add and same-tier update (TC-ECOM-020)', async () => {
    seededCarts = [makeCartFixture({ taxMode: 'gross', currencyCode: 'EUR' })]
    seededPriceRows = [{ id: 'price-net-only', tenantId: TENANT_ID, organizationId: ORG_ID, minQuantity: 1, maxQuantity: 9 }]
    const realSalesCalc = new DefaultSalesCalculationService()
    const addHandler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const updateHandler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const resolveLinePrice = jest.fn(async () =>
      makeResolvedLinePrice({
        priceRow: {
          id: 'price-net-only',
          unitPriceNet: '1.031',
          unitPriceGross: null,
          taxRate: null,
          priceKind: { id: 'pk-gross', displayMode: 'including-tax' },
        },
        amountNet: 1.031,
        amountNetExact: '1.031',
        amountGross: 1.0826,
        amountGrossExact: '1.0826',
        taxRatePercent: 5,
        priceBasis: 'net',
      }),
    )
    const em = makeEm()
    const ctx = makeCtx({
      em,
      catalogBuyerPricingService: { resolveLinePrice },
      salesCalculationService: realSalesCalc,
    })

    const added = await addHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 2, addedByActorType: 'buyer' },
      ctx,
    )
    expect(added.status).toBe('added')
    expect(seededCartLines[0].unitPriceNet).toBe('1.031')
    expect(seededCartLines[0].unitPriceGross).toBe('1.0826')
    expect(seededCartLines[0].lineTotals).toMatchObject({
      netAmountExact: '2.062',
      taxAmountExact: '0.1031',
      grossAmountExact: '2.1651',
    })
    expect(seededCarts[0].totals).toMatchObject({
      subtotalNetAmountExact: '2.062',
      taxTotalAmountExact: '0.1031',
      subtotalGrossAmountExact: '2.1651',
    })

    // Same-tier update 2 -> 4 must keep the net-authored basis without re-calling pricing service
    resolveLinePrice.mockClear()
    const updated = await updateHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: seededCartLines[0].id, quantity: 4 },
      ctx,
    )
    expect(updated.status).toBe('updated')
    expect(resolveLinePrice).not.toHaveBeenCalled()
    expect(seededCartLines[0].lineTotals).toMatchObject({
      netAmountExact: '4.124',
      taxAmountExact: '0.2062',
      grossAmountExact: '4.3302',
    })
    expect(seededCarts[0].totals).toMatchObject({
      subtotalNetAmountExact: '4.124',
      taxTotalAmountExact: '0.2062',
      subtotalGrossAmountExact: '4.3302',
    })
  })
})

describe('free gift quantity sync across line commands (#13920)', () => {
  beforeEach(resetFixtures)

  function makeBuyXGetYEvaluator(opts: { maxApplications?: number } = {}) {
    return jest.fn(async ({ items }: any) => {
      const paidQty = items
        .filter((item: any) => item.productId === 'product-1')
        .reduce((sum: number, item: any) => sum + Number(item.quantity), 0)
      const applications = opts.maxApplications != null ? Math.min(Math.floor(paidQty), opts.maxApplications) : Math.floor(paidQty)
      if (applications <= 0) return { appliedPromotions: [] }
      return {
        appliedPromotions: [
          {
            promotionId: 'promo-bogo',
            promotionName: 'Buy 1 get 1 free',
            effects: [
              {
                type: 'ADD_FREE_ITEM',
                appliesTo: 'order',
                currency: 'USD',
                label: { en: 'Free gift' },
                productId: 'gift-product-1',
                variantId: null,
                quantity: applications,
                reason: 'BUY_X_GET_Y',
                promotionId: 'promo-bogo',
              },
            ],
          },
        ],
      }
    })
  }

  function seedGiftProduct() {
    seededProducts.push(makeProductFixture({ id: 'gift-product-1', title: 'Free Gift', sku: 'GIFT-1' }))
  }

  it('add 100 paid -> 100 free, lower to 1 -> 1 free with matching totals, remove paid -> gift removed', async () => {
    seedGiftProduct()
    const realSalesCalc = new DefaultSalesCalculationService()
    const evaluate = makeBuyXGetYEvaluator()
    const em = makeEm()
    const ctx = makeCtx({ em, promotionsService: { evaluate, extendReservation: jest.fn(async () => undefined) }, salesCalculationService: realSalesCalc })
    const addHandler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const updateHandler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const removeHandler = getHandler<CartLinesRemoveInput, CartLinesRemoveOutcome>('cart.lines.remove')

    const added = await addHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 100, addedByActorType: 'buyer' },
      ctx,
    )
    expect(added.status).toBe('added')
    const paidLine = seededCartLines.find((line) => line.origin !== 'promotion' && line.deletedAt == null)
    const giftLine = seededCartLines.find((line) => line.origin === 'promotion' && line.deletedAt == null)
    expect(paidLine?.quantity).toBe('100')
    expect(giftLine?.quantity).toBe('100')
    expect(giftLine?.lineTotals).toMatchObject({ line: { quantity: 100 }, netAmount: 0, grossAmount: 0 })
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 1000, grandTotalGrossAmount: 1200 })

    const updated = await updateHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: paidLine!.id, quantity: 1 },
      ctx,
    )
    expect(updated.status).toBe('updated')
    const giftAfterLower = seededCartLines.filter((line) => line.origin === 'promotion' && line.deletedAt == null)
    expect(giftAfterLower).toHaveLength(1)
    expect(giftAfterLower[0].id).toBe(giftLine!.id)
    expect(giftAfterLower[0].quantity).toBe('1')
    expect(giftAfterLower[0].lineTotals).toMatchObject({ line: { quantity: 1 }, netAmount: 0, grossAmount: 0 })
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 10, grandTotalGrossAmount: 12 })

    const removed = await removeHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: paidLine!.id },
      ctx,
    )
    expect(removed.removed).toBe(true)
    expect(seededCartLines.filter((line) => line.origin === 'promotion' && line.deletedAt == null)).toHaveLength(0)
    expect(giftLine!.deletedAt).toBeInstanceOf(Date)
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 0, grandTotalGrossAmount: 0 })
  })

  it('raises kept gift quantity up to the promotion max on update and bulkAdd', async () => {
    seedGiftProduct()
    const realSalesCalc = new DefaultSalesCalculationService()
    const evaluate = makeBuyXGetYEvaluator({ maxApplications: 3 })
    const em = makeEm()
    const ctx = makeCtx({ em, promotionsService: { evaluate, extendReservation: jest.fn(async () => undefined) }, salesCalculationService: realSalesCalc })
    const addHandler = getHandler<CartLinesAddInput, CartLinesAddOutcome>('cart.lines.add')
    const updateHandler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')
    const bulkAddHandler = getHandler<CartLinesBulkAddInput, CartLinesBulkAddResult>('cart.lines.bulkAdd')

    await addHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, productId: 'product-1', quantity: 1, addedByActorType: 'buyer' },
      ctx,
    )
    const paidLine = seededCartLines.find((line) => line.origin !== 'promotion' && line.deletedAt == null)!
    const giftLine = seededCartLines.find((line) => line.origin === 'promotion' && line.deletedAt == null)!
    expect(giftLine.quantity).toBe('1')

    await bulkAddHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lines: [{ productId: 'product-1', quantity: 1 }], addedByActorType: 'buyer' },
      ctx,
    )
    expect(paidLine.quantity).toBe('2')
    expect(giftLine.quantity).toBe('2')
    expect(giftLine.lineTotals).toMatchObject({ line: { quantity: 2 }, netAmount: 0, grossAmount: 0 })

    await updateHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: paidLine.id, quantity: 5 },
      ctx,
    )
    expect(giftLine.quantity).toBe('3')
    expect(giftLine.lineTotals).toMatchObject({ line: { quantity: 3 }, netAmount: 0, grossAmount: 0 })
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 50, grandTotalGrossAmount: 60 })
  })

  it('corrects a pre-existing stale gift line on the next line update', async () => {
    seedGiftProduct()
    const paidLine: Row = {
      id: 'paid-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      lineNumber: 1,
      productId: 'product-1',
      variantId: null,
      sku: 'WIDGET-1',
      name: 'Widget',
      optionValues: null,
      quantity: '10',
      unitPriceNet: '10',
      unitPriceGross: '12',
      taxRate: '20',
      priceKindId: null,
      priceRowId: 'price-row-1',
      priceTierMinQuantity: 1,
      pricedAt: new Date(),
      lineTotals: makeLineTotalsFixture(10),
      discountTotalNet: null,
      promotionId: null,
      origin: 'customer',
      flagState: null,
      configuration: null,
      addedByActorType: 'buyer',
      addedByActorId: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    }
    const staleGiftLine: Row = {
      ...paidLine,
      id: 'gift-stale',
      lineNumber: 2,
      productId: 'gift-product-1',
      sku: 'GIFT-1',
      name: 'Free Gift',
      quantity: '100',
      unitPriceNet: '0',
      unitPriceGross: '0',
      taxRate: null,
      priceRowId: null,
      origin: 'promotion',
      promotionId: 'promo-bogo',
      addedByActorType: 'system',
      lineTotals: { line: { quantity: 100 }, netAmount: 0, grossAmount: 0, taxAmount: 0, discountAmount: 0, adjustments: [] },
    }
    seededCartLines = [paidLine, staleGiftLine]
    const realSalesCalc = new DefaultSalesCalculationService()
    const evaluate = makeBuyXGetYEvaluator()
    const em = makeEm()
    const ctx = makeCtx({ em, promotionsService: { evaluate, extendReservation: jest.fn(async () => undefined) }, salesCalculationService: realSalesCalc })
    const updateHandler = getHandler<CartLinesUpdateInput, CartLinesUpdateOutcome>('cart.lines.update')

    const updated = await updateHandler.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, lineId: 'paid-1', quantity: 2 },
      ctx,
    )
    expect(updated.status).toBe('updated')
    expect(staleGiftLine.quantity).toBe('2')
    expect(staleGiftLine.lineTotals).toMatchObject({ line: { quantity: 2 }, netAmount: 0, grossAmount: 0 })
    expect(seededCarts[0].totals).toMatchObject({ grandTotalNetAmount: 20, grandTotalGrossAmount: 24 })
  })
})
