type Row = Record<string, any>

let seededPriceRows: Row[] = []

const mockFindWithDecryption = jest.fn(async () => [...seededPriceRows])

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import { Cart, CartLine } from '../../data/entities'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import {
  buildCartLineRepricePhases,
  buildRecomputeCartTotalsPhase,
  toCartTotalsLineSnapshot,
} from '../reprice'
import type { CartPriceChange } from '../reprice'

const TENANT_ID = 'tenant-cart-1'
const ORG_ID = 'org-cart-1'

function makeCart(overrides: Row = {}): Cart {
  return {
    id: 'cart-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    channel: 'storefront',
    currencyCode: 'USD',
    customerId: null,
    customerIds: [],
    customerGroupIds: [],
    priceKindId: null,
    salesChannelId: null,
    ...overrides,
  } as Cart
}

function makeLine(overrides: Row = {}): CartLine {
  return {
    id: 'line-1',
    cartId: 'cart-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    productId: 'product-1',
    variantId: null,
    name: 'Widget',
    quantity: '2',
    quantityUnit: null,
    unitPriceNet: '10',
    unitPriceGross: '12',
    taxRate: '20',
    priceKindId: null,
    priceRowId: 'price-row-1',
    priceTierMinQuantity: 1,
    pricedAt: new Date('2026-01-01T00:00:00.000Z'),
    lineTotals: {},
    discountTotalNet: null,
    configuration: null,
    ...overrides,
  } as CartLine
}

function makeResolvedLinePrice(overrides: Row = {}) {
  return {
    priceRow: { id: 'price-row-2' },
    amountNet: 8,
    amountGross: 9.6,
    taxRatePercent: 20,
    priceIsPromotional: false,
    currentTier: { minQuantity: 10, maxQuantity: null, amountNet: 8, amountGross: 9.6 },
    nextTier: null,
    tiers: [],
    ...overrides,
  }
}

function makeContainer(opts: {
  resolveLinePrice?: jest.Mock
  calculateLine?: jest.Mock
  calculateDocumentTotals?: jest.Mock
  customerGroupsService?: unknown
}) {
  const resolveLinePrice = opts.resolveLinePrice ?? jest.fn(async () => makeResolvedLinePrice())
  const calculateLine = opts.calculateLine ?? jest.fn(async ({ line }: any) => ({
    line,
    netAmount: line.quantity * (line.unitPriceNet ?? 0),
    grossAmount: line.quantity * (line.unitPriceGross ?? 0),
    taxAmount: 0,
    discountAmount: 0,
    adjustments: [],
  }))
  const calculateDocumentTotals = opts.calculateDocumentTotals ?? jest.fn(async () => ({
    kind: 'quote',
    currencyCode: 'USD',
    lines: [],
    adjustments: [],
    totals: {
      subtotalNetAmount: 16,
      subtotalGrossAmount: 19.2,
      discountTotalAmount: 0,
      taxTotalAmount: 3.2,
      grandTotalNetAmount: 16,
      grandTotalGrossAmount: 19.2,
    },
    metadata: {},
  }))
  return {
    resolve: (token: string): any => {
      if (token === 'catalogBuyerPricingService') return { resolveLinePrice }
      if (token === 'salesCalculationService') return { calculateLine, calculateDocumentTotals }
      if (token === 'customerGroupsService') return opts.customerGroupsService
      throw new Error(`Unexpected DI token: ${token}`)
    },
    resolveLinePrice,
    calculateLine,
    calculateDocumentTotals,
  }
}

const em = {} as any

beforeEach(() => {
  seededPriceRows = [{ id: 'price-row-2', tenantId: TENANT_ID, organizationId: ORG_ID }]
  jest.clearAllMocks()
})

describe('buildCartLineRepricePhases', () => {
  it('re-snapshots every line, collects a priceChange only when the amount actually moved, and tracks touched lines', async () => {
    const cart = makeCart()
    const changedLine = makeLine({ id: 'line-1' })
    const unchangedLine = makeLine({ id: 'line-2', unitPriceNet: '8', unitPriceGross: '9.6' })
    const container = makeContainer({})

    const changes: CartPriceChange[] = []
    const touched: CartLine[] = []
    const phases = buildCartLineRepricePhases(em, container, cart, [changedLine, unchangedLine], 'stale_snapshot', new Date('2026-02-01T00:00:00.000Z'), changes, touched)

    expect(phases).toHaveLength(2)
    for (const phase of phases) await phase()

    expect(touched).toHaveLength(2)
    expect(changedLine.unitPriceNet).toBe('8')
    expect(changedLine.unitPriceGross).toBe('9.6')
    expect(changedLine.priceRowId).toBe('price-row-2')
    expect(changes).toEqual([
      {
        lineId: 'line-1',
        productId: 'product-1',
        oldUnitPriceNet: '10',
        newUnitPriceNet: '8',
        oldUnitPriceGross: '12',
        newUnitPriceGross: '9.6',
        reason: 'stale_snapshot',
      },
    ])
  })

  it('leaves a line untouched when no price row resolves for it (product withdrawn mid-cart)', async () => {
    const cart = makeCart()
    const line = makeLine()
    const container = makeContainer({ resolveLinePrice: jest.fn(async () => makeResolvedLinePrice({ priceRow: null })) })

    const changes: CartPriceChange[] = []
    const touched: CartLine[] = []
    const phases = buildCartLineRepricePhases(em, container, cart, [line], 'stale_snapshot', new Date(), changes, touched)
    for (const phase of phases) await phase()

    expect(touched).toHaveLength(0)
    expect(changes).toHaveLength(0)
    expect(line.unitPriceNet).toBe('10')
  })

  it('returns an empty phase list for an empty line set', () => {
    const cart = makeCart()
    const container = makeContainer({})
    const phases = buildCartLineRepricePhases(em, container, cart, [], 'stale_snapshot', new Date(), [], [])
    expect(phases).toHaveLength(0)
  })

  // Step 7.1 — §4.2/§6a.2: a flagged line is excluded from re-pricing; a gift (origin:
  // 'promotion') line is excluded too, so the promotions phase's deliberate `unitPriceNet/
  // Gross: '0'` snapshot is never silently overwritten by a real catalog price on the next
  // re-price trigger.
  it('excludes a flagged line and a promotion-origin (gift) line from re-pricing', async () => {
    const cart = makeCart()
    const pricableLine = makeLine({ id: 'line-1' })
    const flaggedLine = makeLine({ id: 'line-2', flagState: 'product_unavailable' })
    const giftLine = makeLine({ id: 'line-3', origin: 'promotion', promotionId: 'promo-1', unitPriceNet: '0', unitPriceGross: '0' })
    const container = makeContainer({})

    const changes: CartPriceChange[] = []
    const touched: CartLine[] = []
    const phases = buildCartLineRepricePhases(
      em,
      container,
      cart,
      [pricableLine, flaggedLine, giftLine],
      'stale_snapshot',
      new Date('2026-02-01T00:00:00.000Z'),
      changes,
      touched,
    )

    // Step 7.4 — the gift (`origin: 'promotion'`) line is still excluded EAGERLY (one phase
    // per non-gift line); the flagged line now gets its OWN phase too, built eagerly, but
    // that phase checks `flagState` again at its own execution time and no-ops — see
    // `buildCartLineRepricePhases`'s own doc comment for why (§6a.2's whole-cart
    // re-visibility pass, run by an EARLIER phase in the same `withAtomicFlush` sequence,
    // may flag a line AFTER this function was already called to build the phase array).
    expect(phases).toHaveLength(2)
    for (const phase of phases) await phase()

    expect(touched).toEqual([pricableLine])
    expect(flaggedLine.unitPriceNet).toBe('10')
    expect(giftLine.unitPriceNet).toBe('0')
  })

  describe('unitPriceOverride lines (slice CA2b, §4.2, D-R5-19)', () => {
    function makeOverrideLine(overrides: Row = {}): CartLine {
      return makeLine({
        id: 'line-override',
        unitPriceOverride: { amount: '49.00', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        unitPriceOverrideBasis: 'gross',
        unitPriceNet: null,
        unitPriceGross: '49.00',
        taxRate: '20',
        priceRowId: null,
        priceTierMinQuantity: null,
        ...overrides,
      })
    }

    it('keeps the override on a re-price, refreshes the tax rate from the catalog and recomputes totals from the exact amount', async () => {
      const cart = makeCart({ channel: 'pay_link' })
      const plainLine = makeLine({ id: 'line-1' })
      const overrideLine = makeOverrideLine()
      const container = makeContainer({ resolveLinePrice: jest.fn(async () => makeResolvedLinePrice({ taxRatePercent: 23 })) })

      const changes: CartPriceChange[] = []
      const touched: CartLine[] = []
      const phases = buildCartLineRepricePhases(em, container, cart, [plainLine, overrideLine], 'buyer_context_changed', new Date('2026-02-01T00:00:00.000Z'), changes, touched)
      for (const phase of phases) await phase()

      expect(plainLine.unitPriceNet).toBe('8')
      expect(overrideLine.unitPriceGross).toBe('49.00')
      expect(overrideLine.unitPriceNet).toBe('39.84')
      expect(overrideLine.taxRate).toBe('23')
      expect(overrideLine.priceRowId).toBeNull()
      expect(overrideLine.priceKindId).toBeNull()
      expect(overrideLine.priceTierMinQuantity).toBeNull()
      expect(touched).toEqual([plainLine, overrideLine])
      expect(changes.map((change) => change.lineId)).toEqual(['line-1'])
      expect(container.calculateLine).toHaveBeenLastCalledWith(expect.objectContaining({
        line: expect.objectContaining({ unitPriceNet: null, unitPriceGross: null, unitPriceGrossExact: '49.00', unitPriceNetExact: null, taxRate: 23 }),
      }))
    })

    it('keeps the override under an admin_reprice (§10.2 trigger 7)', async () => {
      const cart = makeCart({ channel: 'pay_link' })
      const plainLine = makeLine({ id: 'line-1' })
      const overrideLine = makeOverrideLine()
      const container = makeContainer({ resolveLinePrice: jest.fn(async () => makeResolvedLinePrice({ taxRatePercent: 23 })) })

      const changes: CartPriceChange[] = []
      const phases = buildCartLineRepricePhases(em, container, cart, [plainLine, overrideLine], 'admin_reprice', new Date('2026-02-01T00:00:00.000Z'), changes, [])
      for (const phase of phases) await phase()

      expect(plainLine.unitPriceNet).toBe('8')
      expect(overrideLine.unitPriceGross).toBe('49.00')
      expect(changes.map((change) => change.lineId)).toEqual(['line-1'])
      expect(changes[0].reason).toBe('admin_reprice')
    })

    it('keeps the stored tax rate when no catalog row resolves one, and never skips the override line as unpriceable', async () => {
      const cart = makeCart({ channel: 'pay_link' })
      const overrideLine = makeOverrideLine({ taxRate: '8' })
      const container = makeContainer({ resolveLinePrice: jest.fn(async () => makeResolvedLinePrice({ priceRow: null, taxRatePercent: null, currentTier: null })) })

      const touched: CartLine[] = []
      const phases = buildCartLineRepricePhases(em, container, cart, [overrideLine], 'stale_snapshot', new Date('2026-02-01T00:00:00.000Z'), [], touched)
      for (const phase of phases) await phase()

      expect(overrideLine.unitPriceGross).toBe('49.00')
      expect(overrideLine.unitPriceNet).toBe('45.37')
      expect(overrideLine.taxRate).toBe('8')
      expect(touched).toEqual([overrideLine])
    })

    it('reads the override at execution time, so an override set by an earlier phase of the same cycle is kept', async () => {
      const cart = makeCart({ channel: 'pay_link' })
      const line = makeLine({ id: 'line-late' })
      const container = makeContainer({})

      const phases = buildCartLineRepricePhases(em, container, cart, [line], 'stale_snapshot', new Date('2026-02-01T00:00:00.000Z'), [], [])
      Object.assign(line, {
        unitPriceOverride: { amount: '5.5', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        unitPriceOverrideBasis: 'net',
      })
      for (const phase of phases) await phase()

      expect(line.unitPriceNet).toBe('5.5')
      expect(line.unitPriceGross).toBe('6.6')
      expect(line.priceRowId).toBeNull()
    })
  })

  // QA F14 — `fetchLinePriceRows`'s `targetClause` is `{ $or: [{ product: productId }, {
  // variant: variantId }] }`, and every variant's price row ALSO carries the parent
  // `product_id` (not just `variant_id`), so the `{ product: productId }` arm returns every
  // sibling variant's rows too. `mockFindWithDecryption` returns ALL seeded rows regardless
  // of the query, standing in for that over-wide real-DB result; the regression is proven by
  // asserting what `fetchLinePriceRows` hands to `resolveLinePrice` for each line, not by the
  // resolved price (which is mocked here) — each line must see ONLY its own variant's row
  // (plus any product-level row), never a sibling variant's.
  it('TC-CART-PRICE-F14: narrows price rows to each line\'s own variant before resolving', async () => {
    const cart = makeCart()
    const lineForVariantA = makeLine({ id: 'line-a', variantId: 'variant-a' })
    const lineForVariantB = makeLine({ id: 'line-b', variantId: 'variant-b' })

    seededPriceRows = [
      { id: 'price-row-variant-a', tenantId: TENANT_ID, organizationId: ORG_ID, variant: 'variant-a' },
      { id: 'price-row-variant-b', tenantId: TENANT_ID, organizationId: ORG_ID, variant: 'variant-b' },
    ]

    const capturedRows: Row[][] = []
    const resolveLinePrice = jest.fn(async (_em: unknown, rows: Row[]) => {
      capturedRows.push(rows)
      return makeResolvedLinePrice({ priceRow: rows[0] ?? null })
    })
    const container = makeContainer({ resolveLinePrice })

    const changes: CartPriceChange[] = []
    const touched: CartLine[] = []
    const phases = buildCartLineRepricePhases(
      em,
      container,
      cart,
      [lineForVariantA, lineForVariantB],
      'stale_snapshot',
      new Date('2026-02-01T00:00:00.000Z'),
      changes,
      touched,
    )
    for (const phase of phases) await phase()

    expect(capturedRows).toHaveLength(2)
    expect(capturedRows[0].map((row) => row.id)).toEqual(['price-row-variant-a'])
    expect(capturedRows[1].map((row) => row.id)).toEqual(['price-row-variant-b'])
  })
})

describe('toCartTotalsLineSnapshot', () => {
  it('maps a CartLine onto a SalesLineSnapshot, net amounts, product kind', () => {
    const line = makeLine()
    const snapshot = toCartTotalsLineSnapshot(line, 'USD')
    expect(snapshot).toMatchObject({
      kind: 'product',
      productId: 'product-1',
      productVariantId: null,
      quantity: 2,
      currencyCode: 'USD',
      unitPriceNet: 10,
      unitPriceGross: 12,
      taxRate: 20,
      discountAmount: null,
      discountAmountBasis: null,
    })
  })

  it('feeds an override line to the totals from its override side alone, never the derived side (slice CA2b, §4.2)', () => {
    const line = makeLine({
      unitPriceOverride: { amount: '49.00', currencyCode: 'USD', currencyDecimalPlaces: 2 },
      unitPriceOverrideBasis: 'gross',
      unitPriceNet: '40.83',
      unitPriceGross: '49.00',
      taxRate: '20',
    })
    const snapshot = toCartTotalsLineSnapshot(line, 'USD')
    expect(snapshot).toMatchObject({
      unitPriceNet: null,
      unitPriceGross: null,
      unitPriceNetExact: null,
      unitPriceGrossExact: '49.00',
      taxRate: 20,
    })
  })

  it('sets discountAmountBasis: line and an absolute discountAmount when discountTotalNet is set (§3.2 rule 1)', () => {
    const line = makeLine({ discountTotalNet: '-12.00' })
    const snapshot = toCartTotalsLineSnapshot(line, 'USD')
    expect(snapshot.discountAmount).toBe(12)
    expect(snapshot.discountAmountBasis).toBe('line')
  })

  // TC-CART-TOT-03/04 (§3.2 rule 1, SPEC-055 A-R6/`TC-PROM-060`) — regression guard for rev
  // 8's withdrawn per-unit-division rule. `discountTotalNet` is already documented (§4.2) as
  // the persisted NET line-total discount, so this mapper has no gross/net branch to get
  // wrong; the one thing it must never do is divide the stored total back out by quantity.
  // No real promotion integration exists in this worktree yet (Phase 3/7) — this feeds a
  // synthetic `CartLine.discountTotalNet`, the shape a future promotion-applied line would
  // carry, straight at the mapper under test.
  it('TC-CART-TOT-04: a multi-unit line carries its discountTotalNet as-is, never divided by quantity', () => {
    const line = makeLine({ quantity: '5', discountTotalNet: '-12.40' })
    const snapshot = toCartTotalsLineSnapshot(line, 'USD')
    expect(snapshot.discountAmountBasis).toBe('line')
    expect(snapshot.discountAmount).toBe(12.4)
    // Pins the exact regression rev 8's rule produced: 12.40 / 5 = 2.48 must NOT be the result.
    expect(snapshot.discountAmount).not.toBeCloseTo(12.4 / 5)
  })

  it('TC-CART-TOT-04: discountAmountBasis is never unset (and never "unit"/omitted) while discountTotalNet is non-null, regardless of quantity', () => {
    for (const quantity of ['1', '3', '7', '12.5']) {
      const line = makeLine({ quantity, discountTotalNet: '-5.00' })
      const snapshot = toCartTotalsLineSnapshot(line, 'USD')
      expect(snapshot.discountAmountBasis).toBe('line')
      expect(snapshot.discountAmount).toBe(5)
    }
  })
})

describe('buildRecomputeCartTotalsPhase', () => {
  it('calls calculateDocumentTotals with documentKind quote and stores the result verbatim onto Cart.totals', async () => {
    const cart = makeCart()
    const line = makeLine()
    const container = makeContainer({})
    const changes: CartPriceChange[] = []
    const now = new Date('2026-02-01T00:00:00.000Z')

    const phase = buildRecomputeCartTotalsPhase(container, cart, [line], now, changes)
    await phase()

    expect(container.calculateDocumentTotals).toHaveBeenCalledTimes(1)
    const callArgs = container.calculateDocumentTotals.mock.calls[0][0]
    expect(callArgs.documentKind).toBe('quote')
    expect(callArgs.adjustments).toEqual([])
    expect(callArgs.lines).toHaveLength(1)

    expect(cart.totals).toEqual({
      subtotalNetAmount: 16,
      subtotalGrossAmount: 19.2,
      discountTotalAmount: 0,
      taxTotalAmount: 3.2,
      grandTotalNetAmount: 16,
      grandTotalGrossAmount: 19.2,
    })
    expect(cart.totalsComputedAt).toBe(now)
  })

  // Step 7.1 — §4.2/§6a.2: a flagged line is excluded from totals.
  it('excludes a flagged line from the lines sent to calculateDocumentTotals', async () => {
    const cart = makeCart()
    const pricableLine = makeLine({ id: 'line-1' })
    const flaggedLine = makeLine({ id: 'line-2', flagState: 'product_unavailable' })
    const container = makeContainer({})
    const now = new Date('2026-02-01T00:00:00.000Z')

    const phase = buildRecomputeCartTotalsPhase(container, cart, [pricableLine, flaggedLine], now, [])
    await phase()

    const callArgs = container.calculateDocumentTotals.mock.calls[0][0]
    expect(callArgs.lines).toHaveLength(1)
    expect(callArgs.lines[0].productId).toBe(pricableLine.productId)
  })

  // Step 7.1 — a `CART_DISCOUNT`-derived adjustment is threaded straight through.
  it('forwards the supplied adjustments array to calculateDocumentTotals, default [] when omitted', async () => {
    const cart = makeCart()
    const line = makeLine()
    const container = makeContainer({})
    const now = new Date('2026-02-01T00:00:00.000Z')
    const adjustments = [
      { scope: 'order' as const, kind: 'discount', promotionId: 'promo-1', amountNet: -5, amountGross: -6, currencyCode: 'USD' },
    ]

    await buildRecomputeCartTotalsPhase(container, cart, [line], now, [], adjustments)()
    expect(container.calculateDocumentTotals.mock.calls[0][0].adjustments).toBe(adjustments)

    const omittedCallContainer = makeContainer({})
    await buildRecomputeCartTotalsPhase(omittedCallContainer, cart, [line], now, [])()
    expect(omittedCallContainer.calculateDocumentTotals.mock.calls[0][0].adjustments).toEqual([])
  })

  it('sets lastPriceChangeAt only when priceChanges is non-empty', async () => {
    const cart = makeCart()
    const line = makeLine()
    const container = makeContainer({})
    const now = new Date('2026-02-01T00:00:00.000Z')

    await buildRecomputeCartTotalsPhase(container, cart, [line], now, [])()
    expect(cart.lastPriceChangeAt).toBeUndefined()

    const changedCart = makeCart()
    await buildRecomputeCartTotalsPhase(container, changedCart, [line], now, [
      { lineId: 'line-1', productId: 'product-1', oldUnitPriceNet: '10', newUnitPriceNet: '8', oldUnitPriceGross: '12', newUnitPriceGross: '9.6', reason: 'stale_snapshot' },
    ])()
    expect(changedCart.lastPriceChangeAt).toBe(now)
  })

  describe('requiresApproval (§9a.2)', () => {
    function totalsWithGross(grandTotalGrossAmountExact: string) {
      return jest.fn(async () => ({
        totals: { grandTotalGrossAmount: Number(grandTotalGrossAmountExact), grandTotalGrossAmountExact },
      }))
    }

    function termsService(approvalRequiredAbove: number | null, termsCurrencyCode: string | null = 'USD') {
      return { resolveTerms: jest.fn(async () => ({ approvalRequiredAbove, termsCurrencyCode })) }
    }

    it('sets requiresApproval when the recomputed goods gross crosses the threshold', async () => {
      const cart = makeCart({ customerId: 'customer-1', customerIds: ['customer-1'], requiresApproval: false })
      const customerGroupsService = termsService(100)
      const container = makeContainer({ calculateDocumentTotals: totalsWithGross('100.01'), customerGroupsService })

      await buildRecomputeCartTotalsPhase(container, cart, [makeLine()], new Date(), [])()

      expect(cart.requiresApproval).toBe(true)
      expect(customerGroupsService.resolveTerms).toHaveBeenCalledWith({
        customerId: 'customer-1',
        customerIds: ['customer-1'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
    })

    it('clears requiresApproval when the recomputed goods gross is at or below the threshold', async () => {
      const cart = makeCart({ requiresApproval: true })
      const container = makeContainer({ calculateDocumentTotals: totalsWithGross('100'), customerGroupsService: termsService(100) })

      await buildRecomputeCartTotalsPhase(container, cart, [makeLine()], new Date(), [])()

      expect(cart.requiresApproval).toBe(false)
    })

    it('is false when no customerGroupsService is registered', async () => {
      const cart = makeCart({ requiresApproval: true })
      const container = makeContainer({ calculateDocumentTotals: totalsWithGross('1000000') })

      await buildRecomputeCartTotalsPhase(container, cart, [makeLine()], new Date(), [])()

      expect(cart.requiresApproval).toBe(false)
    })

    it("reads the terms on the caller's em through a child scope", async () => {
      const lockEm = { name: 'lock-em' }
      const requestEm = { name: 'request-em' }
      const seenEms: unknown[] = []
      const base = makeContainer({ calculateDocumentTotals: totalsWithGross('50') })
      const buildScope = (scopeEm: unknown) => {
        let currentEm = scopeEm
        const scope = {
          resolve: (token: string): any => {
            if (token === 'customerGroupsService') {
              seenEms.push(currentEm)
              return termsService(10)
            }
            return base.resolve(token)
          },
          register: (registrations: Record<string, { resolve: () => unknown }>) => {
            currentEm = registrations.em.resolve()
          },
          createScope: () => buildScope(currentEm),
          dispose: jest.fn(async () => undefined),
        }
        return scope
      }
      const container = buildScope(requestEm)
      const cart = makeCart()

      await buildRecomputeCartTotalsPhase(container, cart, [makeLine()], new Date(), [], [], null, lockEm as never)()

      expect(seenEms).toEqual([lockEm])
      expect(cart.requiresApproval).toBe(true)
    })
  })

  it('matches backoffice order totals for 2 x $20.00 gross (23% VAT) without 0.0001 rounding drift (#7710)', async () => {
    const realSalesCalc = new DefaultSalesCalculationService()
    const cart = makeCart({ taxMode: 'gross', currencyCode: 'USD' })
    const line = makeLine({
      quantity: '2',
      unitPriceNet: '16.2602',
      unitPriceGross: '20',
      taxRate: '23',
    })
    const container = {
      resolve: <T = unknown>(token: string): T => {
        if (token === 'salesCalculationService') return realSalesCalc as T
        if (token === 'customerGroupsService') return undefined as T
        throw new Error(`Unexpected DI token: ${token}`)
      },
    }

    await buildRecomputeCartTotalsPhase(container, cart, [line], new Date('2026-02-01T00:00:00.000Z'), [])()

    expect(cart.totals).toMatchObject({
      subtotalGrossAmount: 40,
      grandTotalGrossAmount: 40,
      subtotalNetAmount: 32.5203,
      grandTotalNetAmount: 32.5203,
      taxTotalAmount: 7.4797,
    })

    // 5 x $20.00 gross with 10% cart discount -> 90.00 gross (not 90.0002)
    const fiveLine = makeLine({
      quantity: '5',
      unitPriceNet: '16.2602',
      unitPriceGross: '20',
      taxRate: '23',
    })
    await buildRecomputeCartTotalsPhase(
      container,
      cart,
      [fiveLine],
      new Date('2026-02-01T00:00:00.000Z'),
      [],
      [{ scope: 'order', kind: 'discount', amountNet: -8.1301, amountGross: -10, currencyCode: 'USD' }],
    )()
    expect(cart.totals).toMatchObject({
      subtotalGrossAmount: 90,
      grandTotalGrossAmount: 90,
      discountTotalAmount: 8.1301,
    })

    // Net-mode control preserves unitPriceNet as authoritative
    const netCart = makeCart({ taxMode: 'net', currencyCode: 'USD' })
    const netSnap = toCartTotalsLineSnapshot(line, 'USD', netCart.taxMode)
    expect(netSnap.unitPriceNetExact).toBe('16.2602')
    const grossSnap = toCartTotalsLineSnapshot(line, 'USD', 'gross')
    expect(grossSnap.unitPriceNet).toBeNull()
    expect(grossSnap.unitPriceNetExact).toBeNull()
    expect(grossSnap.unitPriceGrossExact).toBe('20')

    // Fallback when unitPriceGross is null on a gross-mode cart: preserves unitPriceNet
    const netOnlyLine = makeLine({ unitPriceNet: '16.2602', unitPriceGross: null, taxRate: '23' })
    const fallbackSnap = toCartTotalsLineSnapshot(netOnlyLine, 'USD', 'gross')
    expect(fallbackSnap.unitPriceNet).toBe(16.2602)
    expect(fallbackSnap.unitPriceNetExact).toBe('16.2602')
    expect(fallbackSnap.unitPriceGross).toBeNull()

    // Net-basis unitPriceOverride on a gross-mode cart keeps unitPriceNetExact authoritative
    const netOverrideLine = makeLine({
      unitPriceNet: '15.00',
      unitPriceGross: '18.45',
      taxRate: '23',
      unitPriceOverride: { amount: '15.00', currencyCode: 'USD', currencyDecimalPlaces: 2 },
      unitPriceOverrideBasis: 'net',
    })
    const overrideSnap = toCartTotalsLineSnapshot(netOverrideLine, 'USD', 'gross')
    expect(overrideSnap.unitPriceNetExact).toBe('15.00')
    expect(overrideSnap.unitPriceGrossExact).toBeNull()
  })

  it('preserves net-authored catalog price basis on a gross-mode cart without rounding drift (TC-ECOM-020)', async () => {
    const realSalesCalc = new DefaultSalesCalculationService()
    const cart = makeCart({ taxMode: 'gross', currencyCode: 'USD' })
    const line = makeLine({
      quantity: '2',
      unitPriceNet: '1.031',
      unitPriceGross: '1.0826',
      taxRate: '5',
      lineTotals: {},
    })
    const resolveLinePrice = jest.fn(async () => ({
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
      priceBasis: 'net' as const,
      priceIsPromotional: false,
      currentTier: null,
      nextTier: null,
      tiers: [],
    }))
    const container = {
      resolve: <T = unknown>(token: string): T => {
        if (token === 'salesCalculationService') return realSalesCalc as T
        if (token === 'catalogBuyerPricingService') return { resolveLinePrice } as T
        if (token === 'customerGroupsService') return undefined as T
        throw new Error(`Unexpected DI token: ${token}`)
      },
    }

    const phases = buildCartLineRepricePhases(
      em,
      container,
      cart,
      [line],
      'stale_snapshot',
      new Date('2026-02-01T00:00:00.000Z'),
      [],
      [],
      2,
    )
    for (const phase of phases) await phase()

    expect(line.unitPriceNet).toBe('1.031')
    expect(line.unitPriceGross).toBe('1.0826')
    expect(line.lineTotals).toMatchObject({
      netAmountExact: '2.062',
      taxAmountExact: '0.1031',
      grossAmountExact: '2.1651',
    })

    await buildRecomputeCartTotalsPhase(container, cart, [line], new Date('2026-02-01T00:00:00.000Z'), [], [], 2)()
    expect(cart.totals).toMatchObject({
      subtotalNetAmountExact: '2.062',
      taxTotalAmountExact: '0.1031',
      subtotalGrossAmountExact: '2.1651',
      grandTotalGrossAmountExact: '2.1651',
    })

    const snap = toCartTotalsLineSnapshot(line, 'USD', 'gross')
    expect(snap.unitPriceNetExact).toBe('1.031')
  })
})
