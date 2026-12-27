type Row = Record<string, unknown>

let seededCarts: Row[] = []
let seededCartLines: Row[] = []
let seededApplications: Row[] = []

function matchesWhere(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    return row[key] === value
  })
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
  seededCarts.find((row) => matchesWhere(row, where)) ?? null)

const mockFindWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === CartPromotionApplication) return seededApplications.filter((row) => matchesWhere(row, where))
  return seededCartLines.filter((row) => matchesWhere(row, where))
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { Cart, CartLine, CartPromotionApplication } from '../../data/entities'
import { buildCartCheckoutPricingInput, buildCartSalesSnapshot, getCartCheckoutPricingInput, getCartSalesSnapshot } from '../toSalesSnapshots'
import type { GetCartSalesSnapshotInput } from '../toSalesSnapshots'

const TENANT_ID = 'tenant-snap-1'
const ORG_ID = 'org-snap-1'
const CART_ID = 'cart-snap-1'
const em = {} as EntityManager

function liveExpiry(): Date {
  return new Date(Date.now() + 60_000)
}

function makeCart(overrides: Row = {}): Cart {
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    kind: 'basket',
    status: 'locked',
    checkoutSessionId: 'session-1',
    checkoutAttempt: null,
    lockExpiresAt: liveExpiry(),
    currencyCode: 'USD',
    locale: 'en-US',
    totals: {
      subtotalNetAmount: 20,
      subtotalGrossAmount: 24,
      discountTotalAmount: 0,
      taxTotalAmount: 4,
      grandTotalNetAmount: 20,
      grandTotalGrossAmount: 24,
    },
    updatedAt: new Date('2026-03-01T00:00:00.000Z'),
    ...overrides,
  } as unknown as Cart
}

function makeLine(overrides: Row = {}): CartLine {
  return {
    id: 'line-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: CART_ID,
    productId: 'product-1',
    variantId: null,
    name: 'Widget',
    quantity: '2',
    quantityUnit: null,
    unitPriceNet: '10',
    unitPriceGross: '12',
    unitPriceOverride: null,
    unitPriceOverrideBasis: null,
    discountTotalNet: null,
    taxRate: '20',
    configuration: null,
    flagState: null,
    origin: 'customer',
    deletedAt: null,
    ...overrides,
  } as unknown as CartLine
}

function makeApplication(overrides: Row = {}): CartPromotionApplication {
  return {
    id: 'application-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: CART_ID,
    promotionId: 'promo-1',
    code: null,
    codeId: null,
    scope: 'order',
    cartLineId: null,
    amountNet: '-5.0000',
    amountGross: '-6.0000',
    effect: { type: 'CART_DISCOUNT', amountNet: '-5.0000', amountGross: '-6.0000', currency: 'USD', label: { en: '10% off' } },
    ...overrides,
  } as unknown as CartPromotionApplication
}

function snapshotInput(overrides: Partial<GetCartSalesSnapshotInput> = {}): GetCartSalesSnapshotInput {
  return { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, checkoutSessionId: 'session-1', ...overrides }
}

beforeEach(() => {
  jest.clearAllMocks()
  seededCarts = []
  seededCartLines = []
  seededApplications = []
})

describe('buildCartSalesSnapshot (checkout C7)', () => {
  it('maps every non-flagged line via toCartTotalsLineSnapshot, paired with cartLineId, gift lines included', () => {
    const cart = makeCart()
    const lines = [makeLine({ id: 'line-1' }), makeLine({ id: 'gift-1', origin: 'promotion', unitPriceNet: '0', unitPriceGross: '0' })]

    const snapshot = buildCartSalesSnapshot(cart, lines, [])

    expect(snapshot.lines.map((line) => line.cartLineId)).toEqual(['line-1', 'gift-1'])
    expect(snapshot.lines[0].snapshot).toMatchObject({ productId: 'product-1', quantity: 2, unitPriceNetExact: '10', unitPriceGrossExact: '12' })
    expect(snapshot.currencyCode).toBe('USD')
    expect(snapshot.totals).toEqual(cart.totals)
    expect(snapshot.updatedAt).toEqual(cart.updatedAt)
  })

  it('excludes a flagged line (defensive: a locked cart cannot have one per §9)', () => {
    const snapshot = buildCartSalesSnapshot(makeCart(), [makeLine({ id: 'line-1' }), makeLine({ id: 'line-2', flagState: 'product_unavailable' })], [])
    expect(snapshot.lines.map((line) => line.cartLineId)).toEqual(['line-1'])
  })

  it('carries an override line on its basis, exactly as Cart.totals priced it', () => {
    const line = makeLine({
      id: 'override-1',
      unitPriceNet: '20.83',
      unitPriceGross: '25',
      unitPriceOverride: { amount: '25.0000', currencyCode: 'USD', currencyDecimalPlaces: 2 },
      unitPriceOverrideBasis: 'gross',
    })

    const [entry] = buildCartSalesSnapshot(makeCart(), [line], []).lines

    expect(entry.snapshot).toMatchObject({
      unitPriceNet: null,
      unitPriceGross: null,
      unitPriceNetExact: null,
      unitPriceGrossExact: '25.0000',
      taxRate: 20,
    })
  })

  it('builds order-scope adjustments with the shared draft builder, exact amounts and metadata.taxRate', () => {
    const snapshot = buildCartSalesSnapshot(makeCart(), [makeLine()], [makeApplication()])

    expect(snapshot.adjustments).toEqual([
      {
        scope: 'order',
        kind: 'discount',
        promotionId: 'promo-1',
        amountNet: -5,
        amountGross: -6,
        amountNetExact: '-5.0000',
        amountGrossExact: '-6.0000',
        currencyCode: 'USD',
        label: '10% off',
        metadata: { taxRate: 20 },
      },
    ])
  })

  it('skips a zeroed application row and a line-scope row as adjustments', () => {
    const snapshot = buildCartSalesSnapshot(makeCart(), [makeLine()], [
      makeApplication({ id: 'zeroed', amountNet: null, amountGross: null }),
      makeApplication({ id: 'line-scope', scope: 'line', cartLineId: 'line-1', effect: { type: 'LINE_DISCOUNT' } }),
    ])
    expect(snapshot.adjustments).toEqual([])
  })

  describe('appliedCodes (rev 10.7, D-R5-CA18)', () => {
    it('is [] when no code applies', () => {
      expect(buildCartSalesSnapshot(makeCart(), [makeLine()], [makeApplication()]).appliedCodes).toEqual([])
    })

    it('lists a line-scoped code over several lines once', () => {
      const lineRow = (id: string, cartLineId: string) =>
        makeApplication({ id, scope: 'line', cartLineId, codeId: 'code-1', code: 'SAVE10', promotionId: 'promo-line', effect: { type: 'LINE_DISCOUNT' } })
      const snapshot = buildCartSalesSnapshot(makeCart(), [makeLine({ id: 'line-1' }), makeLine({ id: 'line-2' })], [
        lineRow('a', 'line-1'),
        lineRow('b', 'line-2'),
      ])
      expect(snapshot.appliedCodes).toEqual([{ codeId: 'code-1', codeString: 'SAVE10', promotionId: 'promo-line' }])
    })

    it('excludes a zeroed row', () => {
      const snapshot = buildCartSalesSnapshot(makeCart(), [makeLine()], [
        makeApplication({ codeId: 'code-1', code: 'GONE', amountNet: null, amountGross: null }),
      ])
      expect(snapshot.appliedCodes).toEqual([])
    })

    it('lists a gift code once when its row names a live promotion-origin line', () => {
      const gift = makeLine({ id: 'gift-1', origin: 'promotion', unitPriceNet: '0', unitPriceGross: '0' })
      const giftRow = makeApplication({
        id: 'gift-row',
        scope: 'line',
        cartLineId: 'gift-1',
        codeId: 'code-gift',
        code: 'FREEGIFT',
        promotionId: 'promo-gift',
        amountNet: null,
        amountGross: null,
        effect: { type: 'ADD_FREE_ITEM' },
      })
      const snapshot = buildCartSalesSnapshot(makeCart(), [makeLine(), gift], [giftRow, { ...giftRow, id: 'gift-row-2' } as CartPromotionApplication])
      expect(snapshot.appliedCodes).toEqual([{ codeId: 'code-gift', codeString: 'FREEGIFT', promotionId: 'promo-gift' }])
    })

    it('excludes a gift row whose line is gone or is not promotion-origin', () => {
      const giftRow = (cartLineId: string) =>
        makeApplication({ scope: 'line', cartLineId, codeId: 'code-gift', code: 'FREEGIFT', amountNet: null, amountGross: null, effect: { type: 'ADD_FREE_ITEM' } })
      expect(buildCartSalesSnapshot(makeCart(), [makeLine()], [giftRow('gift-missing')]).appliedCodes).toEqual([])
      expect(buildCartSalesSnapshot(makeCart(), [makeLine()], [giftRow('line-1')]).appliedCodes).toEqual([])
    })

    it('lists an order code with its adjustment', () => {
      const snapshot = buildCartSalesSnapshot(makeCart(), [makeLine()], [makeApplication({ codeId: 'code-order', code: 'ORDER10' })])
      expect(snapshot.appliedCodes).toEqual([{ codeId: 'code-order', codeString: 'ORDER10', promotionId: 'promo-1' }])
      expect(snapshot.adjustments).toHaveLength(1)
    })
  })
})

describe('getCartSalesSnapshot (C1 session binding, D-R5-CA14 attempt fence)', () => {
  it('answers 404 when the cart does not exist', async () => {
    await expect(getCartSalesSnapshot(em, snapshotInput({ cartId: 'missing' }))).rejects.toMatchObject({ status: 404 })
  })

  it('answers 404 for a missing session id', async () => {
    seededCarts = [makeCart()]
    await expect(getCartSalesSnapshot(em, snapshotInput({ checkoutSessionId: '' }))).rejects.toMatchObject({ status: 404 })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('answers 404 when the cart is not locked', async () => {
    seededCarts = [makeCart({ status: 'active', checkoutSessionId: null, lockExpiresAt: null })]
    await expect(getCartSalesSnapshot(em, snapshotInput())).rejects.toMatchObject({ status: 404 })
  })

  it('answers 404 on a lapsed lock that was not swept yet', async () => {
    seededCarts = [makeCart({ lockExpiresAt: new Date(Date.now() - 1_000) })]
    await expect(getCartSalesSnapshot(em, snapshotInput())).rejects.toMatchObject({ status: 404 })
  })

  it("answers 404 when checkoutSessionId does not match (a stale session cannot read another session's snapshot)", async () => {
    seededCarts = [makeCart({ checkoutSessionId: 'other-session' })]
    await expect(getCartSalesSnapshot(em, snapshotInput())).rejects.toMatchObject({ status: 404 })
  })

  it('answers 404 for another attempt, and for an omitted attempt on an attempt-scoped lock', async () => {
    seededCarts = [makeCart({ checkoutAttempt: 2 })]
    await expect(getCartSalesSnapshot(em, snapshotInput({ checkoutAttempt: 1 }))).rejects.toMatchObject({ status: 404 })
    await expect(getCartSalesSnapshot(em, snapshotInput())).rejects.toMatchObject({ status: 404 })
  })

  it('answers 404 for a present attempt on an unversioned lock', async () => {
    seededCarts = [makeCart()]
    await expect(getCartSalesSnapshot(em, snapshotInput({ checkoutAttempt: 1 }))).rejects.toMatchObject({ status: 404 })
  })

  it('returns the snapshot for the holder pair, reading scoped live lines in line order', async () => {
    seededCarts = [makeCart({ checkoutAttempt: 2 })]
    seededCartLines = [makeLine()]

    const snapshot = await getCartSalesSnapshot(em, snapshotInput({ checkoutAttempt: 2 }))

    expect(snapshot.lines).toHaveLength(1)
    expect(snapshot.appliedCodes).toEqual([])
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      CartLine,
      { cartId: CART_ID, deletedAt: null, tenantId: TENANT_ID, organizationId: ORG_ID },
      { orderBy: { lineNumber: 'ASC' } },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      Cart,
      { id: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'basket' },
      {},
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('passes gross-only unit prices in sales snapshots for gross-mode carts and keeps net for net-mode carts (#7710)', () => {
    const line = makeLine({ unitPriceNet: '16.2602', unitPriceGross: '20', taxRate: '23' })

    const grossSnapshot = buildCartSalesSnapshot(makeCart({ taxMode: 'gross' }), [line], [])
    expect(grossSnapshot.lines[0].snapshot).toMatchObject({
      unitPriceNet: null,
      unitPriceNetExact: null,
      unitPriceGross: 20,
      unitPriceGrossExact: '20',
      taxRate: 23,
    })

    const netSnapshot = buildCartSalesSnapshot(makeCart({ taxMode: 'net' }), [line], [])
    expect(netSnapshot.lines[0].snapshot).toMatchObject({
      unitPriceNet: 16.2602,
      unitPriceNetExact: '16.2602',
      unitPriceGross: 20,
      unitPriceGrossExact: '20',
      taxRate: 23,
    })

    // Net-authored catalog price on a gross-mode cart preserves net basis from lineTotals.line
    const netAuthoredLine = makeLine({
      unitPriceNet: '1.031',
      unitPriceGross: '1.0826',
      taxRate: '5',
      lineTotals: {
        line: { unitPriceNet: 1.031, unitPriceNetExact: '1.031', unitPriceGross: null, unitPriceGrossExact: null },
      },
    })
    const netAuthoredGrossCartSnapshot = buildCartSalesSnapshot(makeCart({ taxMode: 'gross' }), [netAuthoredLine], [])
    expect(netAuthoredGrossCartSnapshot.lines[0].snapshot).toMatchObject({
      unitPriceNet: 1.031,
      unitPriceNetExact: '1.031',
      taxRate: 5,
    })
  })
})

describe('getCartCheckoutPricingInput (rev 10.20, checkout §5.4)', () => {
  const pricingArgs = { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID }

  it('answers null for an unknown cart, a cart of another organization and a proposal cart', async () => {
    expect(await getCartCheckoutPricingInput(em, pricingArgs)).toBeNull()
    seededCarts = [makeCart({ organizationId: 'org-other' })]
    expect(await getCartCheckoutPricingInput(em, pricingArgs)).toBeNull()
    seededCarts = [makeCart({ kind: 'proposal' })]
    expect(await getCartCheckoutPricingInput(em, pricingArgs)).toBeNull()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('answers for an unlocked basket, with the snapshot keys and the promotion context', async () => {
    seededCarts = [makeCart({ status: 'active', checkoutSessionId: null, lockExpiresAt: null })]
    seededCartLines = [makeLine()]
    seededApplications = [makeApplication()]

    const input = await getCartCheckoutPricingInput(em, pricingArgs)

    expect(input).not.toBeNull()
    expect(input!.lines.map((line) => line.cartLineId)).toEqual(['line-1'])
    expect(input!.adjustments).toHaveLength(1)
    expect(input!.totals).toMatchObject({ grandTotalGrossAmount: 24 })
    expect(input!.currencyCode).toBe('USD')
    expect(input!.updatedAt).toEqual(new Date('2026-03-01T00:00:00.000Z'))
    expect(input!.promotion.items).toEqual([
      { lineId: 'line-1', productId: 'product-1', variantId: null, quantity: '2', unitPriceNet: '10', unitPriceGross: '12', priceIsPromotional: false },
    ])
  })

  it('keeps a gift line in lines but not in items, and drops a flagged line from both', () => {
    const cart = makeCart()
    const lines = [
      makeLine(),
      makeLine({ id: 'gift-1', origin: 'promotion', unitPriceNet: '0', unitPriceGross: '0' }),
      makeLine({ id: 'flagged-1', flagState: 'unavailable' }),
    ]

    const input = buildCartCheckoutPricingInput(cart, lines, [])

    expect(input.lines.map((line) => line.cartLineId)).toEqual(['line-1', 'gift-1'])
    expect(input.promotion.items.map((item) => item.lineId)).toEqual(['line-1'])
  })

  it('passes an entered code whose promotion kept a zeroed effect, which appliedCodes leaves out', () => {
    const zeroed = makeApplication({
      id: 'application-zeroed',
      promotionId: 'promo-free-shipping',
      code: 'FREESHIP',
      codeId: 'code-freeship',
      codeType: null,
      amountNet: null,
      amountGross: null,
      effect: {},
    })
    const dynamicCode = makeApplication({ id: 'application-dynamic', codeId: 'code-dynamic', code: 'ONEOFF', codeType: 'dynamic' })
    const sameCodeAgain = makeApplication({ id: 'application-dynamic-2', codeId: 'code-dynamic', code: 'ONEOFF', codeType: 'dynamic', scope: 'line' })

    const input = buildCartCheckoutPricingInput(makeCart(), [makeLine()], [zeroed, dynamicCode, sameCodeAgain])

    expect(input.promotion.codes).toEqual([
      { id: 'code-freeship', type: 'static' },
      { id: 'code-dynamic', type: 'dynamic' },
    ])
    expect(input.appliedCodes.map((code) => code.codeId)).toEqual(['code-dynamic'])
  })

  it('copies the buyer ids from the cart', () => {
    const cart = makeCart({ customerId: 'customer-1', customerIds: ['customer-1', 'customer-2'], customerGroupIds: ['group-1'] })

    const input = buildCartCheckoutPricingInput(cart, [], [])

    expect(input.promotion.buyer).toEqual({ customerId: 'customer-1', customerIds: ['customer-1', 'customer-2'], customerGroupIds: ['group-1'] })
    expect(buildCartCheckoutPricingInput(makeCart(), [], []).promotion.buyer).toEqual({ customerId: null, customerIds: [], customerGroupIds: [] })
  })
})
