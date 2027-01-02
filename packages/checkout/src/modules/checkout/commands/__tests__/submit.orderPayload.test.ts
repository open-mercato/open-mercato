import {
  orderAdjustmentCreateSchema,
  orderCreateSchema,
  orderLineCreateSchema,
} from '@open-mercato/core/modules/sales/data/validators'
import { ADJUSTMENT_EXACT_AMOUNT_FIELDS, LINE_EXACT_AMOUNT_FIELDS } from '@open-mercato/core/modules/sales/lib/exactAmountFields'
import type { SalesAdjustmentDraft, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { buildOrderCreateInput, toSalesCreatePayload } from '../submit'
import { ORDER_ID, discountDraft, line, lockResult, makeSession, scope, type Row } from './submitHarness'

type OrderCreateInput = Record<string, unknown> & { lines: Row[]; adjustments: Row[] }

function readListItem(raw: OrderCreateInput, key: 'lines' | 'adjustments', index: number): Row {
  return raw[key][index]
}

/** The parse `sales.orders.create` runs on its input (`commands/documents.ts`), header, lines and adjustments. */
function parseLikeOrderCreate(raw: OrderCreateInput) {
  const header = orderCreateSchema.parse(raw)
  const lines = (header.lines ?? []).map((item, index) =>
    withExactAmounts(
      orderLineCreateSchema.parse({ ...item, ...scope, orderId: ORDER_ID }),
      readListItem(raw, 'lines', index),
      LINE_EXACT_AMOUNT_FIELDS,
    ),
  )
  const adjustments = (header.adjustments ?? []).map((item, index) =>
    withExactAmounts(
      orderAdjustmentCreateSchema.parse({ ...item, ...scope, orderId: ORDER_ID }),
      readListItem(raw, 'adjustments', index),
      ADJUSTMENT_EXACT_AMOUNT_FIELDS,
    ),
  )
  return { header, lines, adjustments }
}

async function totalsOf(lines: SalesLineSnapshot[], adjustments: SalesAdjustmentDraft[]) {
  const result = await new DefaultSalesCalculationService().calculateDocumentTotals({
    documentKind: 'order',
    lines,
    adjustments,
    context: { ...scope, currencyCode: 'EUR', amountDecimalPlaces: 2 },
  })
  return result.totals as Record<string, unknown>
}

const shippingAdjustment: SalesAdjustmentDraft = {
  scope: 'order',
  kind: 'shipping',
  code: 'courier',
  amountNetExact: '10.00',
  currencyCode: 'EUR',
  metadata: { taxRate: '23' },
  position: 1,
}

const deliveryDiscountAdjustment: SalesAdjustmentDraft = {
  scope: 'order',
  kind: 'discount',
  code: 'checkout_delivery_discount',
  promotionId: null,
  amountGrossExact: '4.92',
  currencyCode: 'EUR',
  metadata: { taxRate: '23' },
  position: 2,
}

const PROMOTION_ID = '13131313-1313-4131-8131-131313131313'

function guestLock() {
  const snapshotLine = line({ discountAmount: null, discountAmountExact: null, quantityUnit: null, configuration: null })
  return lockResult({
    cart: { storeId: null, customerId: null, companyId: null },
    snapshot: {
      lines: [{ cartLineId: 'line-1', snapshot: snapshotLine }],
      adjustments: [discountDraft({ promotionId: PROMOTION_ID, metadata: null })],
      appliedCodes: [],
    },
    pricing: {
      shippingAdjustment,
      deliveryDiscountAdjustment,
      documentTotals: {},
      payableGross: { amount: '0', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
    },
  })
}

function guestSession() {
  return makeSession({ billingAddress: null, billingSameAsShipping: false, shippingAddress: null, shippingMethod: null, paymentMethodCode: null })
}

describe('buildOrderCreateInput against the real sales.orders.create parse', () => {
  it('passes the order schema for a guest cart with no addresses, delivery or payment code', () => {
    const input = buildOrderCreateInput(guestLock() as never, guestSession() as never) as OrderCreateInput
    expect(() => orderCreateSchema.parse(input)).not.toThrow()
    expect(input).not.toHaveProperty('customerEntityId')
    expect(input).not.toHaveProperty('billingAddressSnapshot')
    expect(input).not.toHaveProperty('shippingMethodCode')
    expect(input.adjustments[0]).not.toHaveProperty('metadata')
  })

  it('keeps the shipping and delivery-discount amounts exact through the parse, so sales prices what checkout priced', async () => {
    const lock = guestLock()
    const input = buildOrderCreateInput(lock as never, makeSession() as never) as OrderCreateInput
    const parsed = parseLikeOrderCreate(input)

    expect(parsed.adjustments[1]).toMatchObject({ kind: 'shipping', amountNet: 10, amountNetExact: '10' })
    expect(parsed.adjustments[2]).toMatchObject({ kind: 'discount', amountGross: 4.92, amountGrossExact: '4.92' })

    const snapshot = (lock.snapshot as { lines: Array<{ snapshot: SalesLineSnapshot }>; adjustments: SalesAdjustmentDraft[] })
    const priced = await totalsOf(
      snapshot.lines.map((entry) => entry.snapshot),
      [...snapshot.adjustments, shippingAdjustment, deliveryDiscountAdjustment],
    )
    const persisted = await totalsOf(parsed.lines as never, parsed.adjustments as never)
    expect(Number(priced.shippingGrossAmount)).toBeGreaterThan(0)
    expect(persisted.shippingNetAmount).toBe(priced.shippingNetAmount)
    expect(persisted.shippingGrossAmount).toBe(priced.shippingGrossAmount)
    expect(persisted.discountTotalAmount).toBe(priced.discountTotalAmount)
    expect(persisted.grandTotalGrossAmount).toBe(priced.grandTotalGrossAmount)
  })

  it('names the buyer and the delivery when the session has them', () => {
    const input = buildOrderCreateInput(
      lockResult({ cart: { storeId: null, customerId: '12121212-1212-4121-8121-121212121212', companyId: null } }) as never,
      makeSession() as never,
    ) as OrderCreateInput
    expect(input).toMatchObject({ customerEntityId: '12121212-1212-4121-8121-121212121212', shippingMethodCode: 'courier' })
    expect(() => orderCreateSchema.parse(input)).not.toThrow()
  })
})

describe('toSalesCreatePayload', () => {
  it('drops null keys and adds the number copy of an exact-only amount', () => {
    expect(toSalesCreatePayload({ amountNetExact: '10.005', amountGross: null, metadata: null, code: 'x' })).toEqual({
      amountNetExact: '10.005',
      amountNet: 10.005,
      code: 'x',
    })
  })

  it('keeps a number copy the item already carries', () => {
    expect(toSalesCreatePayload({ amountNet: 2, amountNetExact: '2.00' })).toEqual({ amountNet: 2, amountNetExact: '2.00' })
  })
})
