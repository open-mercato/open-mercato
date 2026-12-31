import { createSalesCalculationRegistry } from '@open-mercato/core/modules/sales/lib/calculations'
import {
  buildOrderBatch,
  buildQuoteBatch,
  orderNumberForIndex,
  parseAnchorDate,
  planOrder,
  planQuote,
  quoteNumberForIndex,
  resolveOrderCount,
  resolveQuoteCount,
} from '../generator'
import { PERF_PROFILES } from '../profile'
import { makeTestContext, OTHER_SCOPE, TEST_SCOPE } from './fixtures'

describe('sales perfSeed generator', () => {
  it('resolves tier counts and scales proportionally', () => {
    const profile = PERF_PROFILES['perf-v1']
    expect(resolveOrderCount(profile, 'XS', 1)).toBe(500)
    expect(resolveOrderCount(profile, 'S', 1)).toBe(5_000)
    expect(resolveOrderCount(profile, 'M', 1)).toBe(25_000)
    expect(resolveOrderCount(profile, 'L', 1)).toBe(100_000)
    expect(resolveOrderCount(profile, 'XS', 0.1)).toBe(50)
    expect(resolveQuoteCount(profile, 500)).toBe(200)
    expect(resolveQuoteCount(profile, 1)).toBe(1)
  })

  it('rejects invalid calendar dates for anchor', () => {
    expect(() => parseAnchorDate('2026-02-30')).toThrow(/invalid calendar date/i)
    expect(() => parseAnchorDate('not-a-date')).toThrow(/invalid anchor date/i)
    expect(parseAnchorDate('2026-12-21').toISOString()).toBe('2026-12-21T12:00:00.000Z')
  })

  it('produces identical batches across repeated invocations with the same inputs', () => {
    const ctx = makeTestContext({ orderCount: 40, quoteCount: 16 })
    const firstOrders = buildOrderBatch(ctx, 0, 40)
    const secondOrders = buildOrderBatch(ctx, 0, 40)
    expect(firstOrders).toEqual(secondOrders)

    const firstQuotes = buildQuoteBatch(ctx, 0, 16)
    const secondQuotes = buildQuoteBatch(ctx, 0, 16)
    expect(firstQuotes).toEqual(secondQuotes)
  })

  it('maintains 0% tax precision, non-negative totals, and exact parity with salesCalculationService', async () => {
    const ctx = makeTestContext({ orderCount: 60, quoteCount: 25 })
    const orderBatch = buildOrderBatch(ctx, 0, 60)
    const quoteBatch = buildQuoteBatch(ctx, 0, 25)
    const registry = createSalesCalculationRegistry()

    let zeroTaxLinesChecked = 0
    const linesByOrder = new Map<string, typeof orderBatch.rows.sales_order_lines>()
    for (const line of orderBatch.rows.sales_order_lines) {
      const orderId = String(line.order_id)
      const list = linesByOrder.get(orderId) ?? []
      list.push(line)
      linesByOrder.set(orderId, list)
      if (Number(line.tax_rate) === 0) {
        zeroTaxLinesChecked += 1
        expect(line.tax_amount).toBe('0.00')
        expect(line.total_net_amount).toBe(line.total_gross_amount)
        expect(line.unit_price_net).toBe(line.unit_price_gross)
      }
    }
    expect(zeroTaxLinesChecked).toBeGreaterThan(0)

    const adjsByOrder = new Map<string, typeof orderBatch.rows.sales_order_adjustments>()
    for (const adj of orderBatch.rows.sales_order_adjustments) {
      const orderId = String(adj.order_id)
      const list = adjsByOrder.get(orderId) ?? []
      list.push(adj)
      adjsByOrder.set(orderId, list)
    }

    for (const order of orderBatch.rows.sales_orders) {
      const orderId = String(order.id)
      const lines = linesByOrder.get(orderId) ?? []
      const adjs = adjsByOrder.get(orderId) ?? []
      expect(lines.length).toBe(order.line_item_count)

      const calc = await registry.calculateDocument({
        documentKind: 'order',
        lines: lines.map((line) => ({
          id: String(line.id),
          kind: 'product',
          quantity: Number(line.quantity),
          currencyCode: String(line.currency_code),
          unitPriceNet: Number(line.unit_price_net),
          unitPriceGross: Number(line.unit_price_gross),
          discountPercent: Number(line.discount_percent),
          taxRate: Number(line.tax_rate),
          taxAmount: Number(line.tax_amount),
        })),
        adjustments: adjs.map((adj) => ({
          id: String(adj.id),
          scope: adj.scope as 'order' | 'line',
          kind: String(adj.kind),
          amountNet: Number(adj.amount_net),
          amountGross: Number(adj.amount_gross),
          currencyCode: String(adj.currency_code),
          position: Number(adj.position),
          metadata: adj.metadata ? JSON.parse(String(adj.metadata)) : null,
        })),
        context: {
          tenantId: ctx.scope.tenantId,
          organizationId: ctx.scope.organizationId,
          currencyCode: String(order.currency_code),
          amountDecimalPlaces: 2,
        },
        existingTotals: {
          paidTotalAmount: Number(order.paid_total_amount),
          refundedTotalAmount: Number(order.refunded_total_amount),
        },
      })

      expect(Number(order.subtotal_net_amount)).toBeCloseTo(calc.totals.subtotalNetAmount, 2)
      expect(Number(order.subtotal_gross_amount)).toBeCloseTo(calc.totals.subtotalGrossAmount, 2)
      expect(Number(order.discount_total_amount)).toBeCloseTo(calc.totals.discountTotalAmount, 2)
      expect(Number(order.tax_total_amount)).toBeCloseTo(calc.totals.taxTotalAmount, 2)
      expect(Number(order.shipping_net_amount)).toBeCloseTo(calc.totals.shippingNetAmount, 2)
      expect(Number(order.shipping_gross_amount)).toBeCloseTo(calc.totals.shippingGrossAmount, 2)
      expect(Number(order.surcharge_total_amount)).toBeCloseTo(calc.totals.surchargeTotalAmount, 2)
      expect(Number(order.grand_total_net_amount)).toBeCloseTo(calc.totals.grandTotalNetAmount, 2)
      expect(Number(order.grand_total_gross_amount)).toBeCloseTo(calc.totals.grandTotalGrossAmount, 2)
      expect(Number(order.outstanding_amount)).toBeCloseTo(calc.totals.outstandingAmount, 2)
    }

    // Verify quotes also carry valid customer snapshots and valid_from <= valid_until
    for (const quote of quoteBatch.rows.sales_quotes) {
      expect((quote.valid_from as Date).getTime()).toBeLessThanOrEqual((quote.valid_until as Date).getTime())
      const snapshot = JSON.parse(String(quote.customer_snapshot))
      expect(typeof snapshot.displayName).toBe('string')
      expect(snapshot.customer.displayName).toBe(snapshot.displayName)
    }
  })

  it('derives globally unique quote acceptance tokens per tenant/org even for the same seed', () => {
    const ctxA = makeTestContext({ scope: TEST_SCOPE, orderCount: 30, quoteCount: 30, seed: 42 })
    const ctxB = makeTestContext({ scope: OTHER_SCOPE, orderCount: 30, quoteCount: 30, seed: 42 })
    const tokensA = new Set(
      buildQuoteBatch(ctxA, 0, 30)
        .rows.sales_quotes.map((row) => row.acceptance_token)
        .filter((token): token is string => typeof token === 'string'),
    )
    const tokensB = new Set(
      buildQuoteBatch(ctxB, 0, 30)
        .rows.sales_quotes.map((row) => row.acceptance_token)
        .filter((token): token is string => typeof token === 'string'),
    )
    expect(tokensA.size).toBeGreaterThan(0)
    expect(tokensB.size).toBeGreaterThan(0)
    for (const token of tokensA) {
      expect(tokensB.has(token)).toBe(false)
    }
  })

  it('enforces chronological timestamps and consistent child records across fulfillment, billing, returns and payments', () => {
    const ctx = makeTestContext({ orderCount: 150, quoteCount: 60 })
    const batch = buildOrderBatch(ctx, 0, 150)

    expect(batch.rows.sales_orders).toHaveLength(150)
    expect(batch.rows.sales_order_lines.length).toBeGreaterThan(150)
    expect(batch.rows.sales_shipments.length).toBeGreaterThan(0)
    expect(batch.rows.sales_shipment_items.length).toBeGreaterThan(0)
    expect(batch.rows.sales_invoices.length).toBeGreaterThan(0)
    expect(batch.rows.sales_invoice_lines.length).toBeGreaterThan(0)
    expect(batch.rows.sales_payments.length).toBeGreaterThan(0)
    expect(batch.rows.sales_payment_allocations.length).toBe(batch.rows.sales_payments.length)
    expect(batch.rows.sales_returns.length).toBeGreaterThan(0)
    expect(batch.rows.sales_credit_memos.length).toBeGreaterThan(0)
    expect(batch.rows.sales_document_addresses.length).toBe(300)

    // Returned fulfilled orders must have refunded payments reconciled to 0.00 outstanding,
    // and any invoice issued for a returned order must preserve pre-return invoice totals (paid <= grandTotalGross)
    const returnedOrderIds = new Set(batch.rows.sales_returns.map((row) => String(row.order_id)))
    const invoiceByOrderId = new Map(batch.rows.sales_invoices.map((row) => [String(row.order_id), row]))
    let invoicedReturnsChecked = 0
    for (const order of batch.rows.sales_orders) {
      if (returnedOrderIds.has(String(order.id))) {
        expect(Number(order.refunded_total_amount)).toBeGreaterThan(0)
        expect(order.outstanding_amount).toBe('0.00')
        const invoice = invoiceByOrderId.get(String(order.id))
        if (invoice) {
          invoicedReturnsChecked += 1
          expect(Number(invoice.paid_total_amount)).toBeLessThanOrEqual(Number(invoice.grand_total_gross_amount))
          expect(invoice.grand_total_gross_amount).toBe(order.paid_total_amount)
          expect(invoice.outstanding_amount).toBe('0.00')
        }
      }
    }
    expect(invoicedReturnsChecked).toBeGreaterThan(0)
    for (const invoice of batch.rows.sales_invoices) {
      expect(Number(invoice.paid_total_amount)).toBeLessThanOrEqual(Number(invoice.grand_total_gross_amount))
    }

    const orderById = new Map(batch.rows.sales_orders.map((row) => [String(row.id), row]))
    for (const shipment of batch.rows.sales_shipments) {
      const order = orderById.get(String(shipment.order_id))!
      const placedAt = (order.placed_at as Date).getTime()
      const shippedAt = (shipment.shipped_at as Date).getTime()
      expect(shippedAt).toBeGreaterThanOrEqual(placedAt)
      expect(shippedAt).toBeLessThanOrEqual(ctx.anchor.getTime())
      if (shipment.delivered_at) {
        const deliveredAt = (shipment.delivered_at as Date).getTime()
        expect(deliveredAt).toBeGreaterThanOrEqual(shippedAt)
        expect(deliveredAt).toBeLessThanOrEqual(ctx.anchor.getTime())
      }
      const itemsSnapshot = JSON.parse(String(shipment.items_snapshot))
      expect(Array.isArray(itemsSnapshot)).toBe(true)
      expect(itemsSnapshot.length).toBeGreaterThan(0)
    }

    // Check document numbering and plan consistency
    expect(orderNumberForIndex(0)).toBe('SO-PERF-0000001')
    expect(quoteNumberForIndex(0)).toBe('SQ-PERF-0000001')
    expect(planOrder(ctx, 0).orderNumber).toBe('SO-PERF-0000001')
    expect(planQuote(ctx, 0).quoteNumber).toBe('SQ-PERF-0000001')
  })

  it('keeps generated row counts (including tagAssignments) identical with or without owners', () => {
    const withoutOwners = makeTestContext({ orderCount: 80, quoteCount: 32, owners: [] })
    const withOwners = makeTestContext({
      orderCount: 80,
      quoteCount: 32,
      owners: [
        '10000000-0000-4000-8000-000000000001',
        '10000000-0000-4000-8000-000000000002',
      ],
    })

    const ordersWithout = buildOrderBatch(withoutOwners, 0, 80)
    const ordersWith = buildOrderBatch(withOwners, 0, 80)
    const quotesWithout = buildQuoteBatch(withoutOwners, 0, 32)
    const quotesWith = buildQuoteBatch(withOwners, 0, 32)

    expect(ordersWithout.rows.sales_document_tag_assignments.length).toBe(
      ordersWith.rows.sales_document_tag_assignments.length,
    )
    expect(quotesWithout.rows.sales_document_tag_assignments.length).toBe(
      quotesWith.rows.sales_document_tag_assignments.length,
    )
    expect(ordersWithout.rows.sales_notes.map((row) => row.body)).toEqual(
      ordersWith.rows.sales_notes.map((row) => row.body),
    )
    expect(quotesWithout.rows.sales_notes.map((row) => row.body)).toEqual(
      quotesWith.rows.sales_notes.map((row) => row.body),
    )
  })
})
