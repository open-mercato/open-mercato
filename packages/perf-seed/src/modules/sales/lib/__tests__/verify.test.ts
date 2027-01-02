import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  SalesChannel,
  SalesCreditMemo,
  SalesDocumentAddress,
  SalesInvoice,
  SalesNote,
  SalesOrder,
  SalesOrderLine,
  SalesPayment,
  SalesQuote,
  SalesQuoteLine,
  SalesReturn,
  SalesShipment,
} from '@open-mercato/core/modules/sales/data/entities'
import { buildOrderBatch, buildQuoteBatch } from '../generator'
import * as insertModule from '../insert'
import { emptyManifestCounts, TABLE_BY_MANIFEST_KEY, type ManifestCounts } from '../types'
import { compareCounts, sampleIndices, verifySeed } from '../verify'
import { makeTestContext } from './fixtures'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

afterEach(() => {
  jest.restoreAllMocks()
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
})

describe('sales perfSeed verify', () => {
  it('samples evenly distributed indices and compares baseline deltas', () => {
    expect(sampleIndices(10, 4)).toEqual([0, 2, 5, 7])
    expect(sampleIndices(3, 50)).toEqual([0, 1, 2])

    const baseline = { ...emptyManifestCounts(), orders: 5 }
    const expected = { ...emptyManifestCounts(), channels: 6, orders: 10, quotes: 4 }
    const current = { ...emptyManifestCounts(), orders: 15, quotes: 4 }
    const comparisons = compareCounts(expected, baseline, current, {
      channels: 6,
      shippingMethods: 0,
      deliveryWindows: 0,
      paymentMethods: 0,
      taxRates: 0,
      tags: 0,
    })
    expect(comparisons.every((item) => item.expected === item.actual)).toBe(true)
  })

  it('passes when counts, decrypted entities, and ciphertext at rest all match', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const ctx = makeTestContext({ orderCount: 10, quoteCount: 4 })
    const orderBatch = buildOrderBatch(ctx, 0, 10)
    const quoteBatch = buildQuoteBatch(ctx, 0, 4)

    const expected: ManifestCounts = {
      channels: ctx.refs.channels.length,
      shippingMethods: ctx.refs.shippingMethods.length,
      deliveryWindows: ctx.refs.deliveryWindows.length,
      paymentMethods: ctx.refs.paymentMethods.length,
      taxRates: ctx.refs.taxRates.length,
      tags: ctx.refs.tags.length,
      orders: orderBatch.rows.sales_orders.length,
      orderLines: orderBatch.rows.sales_order_lines.length,
      orderAdjustments: orderBatch.rows.sales_order_adjustments.length,
      quotes: quoteBatch.rows.sales_quotes.length,
      quoteLines: quoteBatch.rows.sales_quote_lines.length,
      quoteAdjustments: quoteBatch.rows.sales_quote_adjustments.length,
      shipments: orderBatch.rows.sales_shipments.length,
      shipmentItems: orderBatch.rows.sales_shipment_items.length,
      invoices: orderBatch.rows.sales_invoices.length,
      invoiceLines: orderBatch.rows.sales_invoice_lines.length,
      returns: orderBatch.rows.sales_returns.length,
      returnLines: orderBatch.rows.sales_return_lines.length,
      creditMemos: orderBatch.rows.sales_credit_memos.length,
      creditMemoLines: orderBatch.rows.sales_credit_memo_lines.length,
      payments: orderBatch.rows.sales_payments.length,
      paymentAllocations: orderBatch.rows.sales_payment_allocations.length,
      notes: orderBatch.rows.sales_notes.length + quoteBatch.rows.sales_notes.length,
      documentAddresses: orderBatch.rows.sales_document_addresses.length + quoteBatch.rows.sales_document_addresses.length,
      tagAssignments: orderBatch.rows.sales_document_tag_assignments.length + quoteBatch.rows.sales_document_tag_assignments.length,
    }

    jest.spyOn(insertModule, 'countScopedRows').mockImplementation(async (_db, table) => {
      const entry = Object.entries(TABLE_BY_MANIFEST_KEY).find(([, t]) => t === table)
      return entry ? expected[entry[0] as keyof ManifestCounts] : 0
    })
    jest.spyOn(insertModule, 'countByColumnValues').mockImplementation(async (_db, _table, _col, _scope, values) => values.length)
    jest.spyOn(insertModule, 'selectRowsByIds').mockImplementation(async (_db, _table, _scope, ids) =>
      ids.map((id) => ({
        id,
        comments: 'iv:cipher:tag:v1',
        internal_notes: 'iv:cipher:tag:v1',
        customer_snapshot: 'iv:cipher:tag:v1',
        body: 'iv:cipher:tag:v1',
        name: 'iv:cipher:tag:v1',
        contact_email: 'iv:cipher:tag:v1',
      })),
    )

    const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
    mockFind.mockImplementation(async (_em, entityClass) => {
      if (entityClass === SalesOrder) {
        return orderBatch.rows.sales_orders.map((row) => ({
          id: row.id,
          orderNumber: row.order_number,
          status: row.status,
          currencyCode: row.currency_code,
          comments: row.comments,
          internalNotes: row.internal_notes,
          customerSnapshot: JSON.parse(String(row.customer_snapshot)),
          subtotalNetAmount: row.subtotal_net_amount,
          grandTotalGrossAmount: row.grand_total_gross_amount,
          paidTotalAmount: row.paid_total_amount,
          outstandingAmount: row.outstanding_amount,
        })) as never
      }
      if (entityClass === SalesOrderLine) {
        return orderBatch.rows.sales_order_lines.map((row) => ({
          id: row.id,
          name: row.name,
          currencyCode: row.currency_code,
          unitPriceNet: row.unit_price_net,
          totalGrossAmount: row.total_gross_amount,
        })) as never
      }
      if (entityClass === SalesQuote) {
        return quoteBatch.rows.sales_quotes.map((row) => ({
          id: row.id,
          quoteNumber: row.quote_number,
          status: row.status,
          currencyCode: row.currency_code,
          comments: row.comments,
          customerSnapshot: JSON.parse(String(row.customer_snapshot)),
          grandTotalGrossAmount: row.grand_total_gross_amount,
        })) as never
      }
      if (entityClass === SalesQuoteLine) {
        return quoteBatch.rows.sales_quote_lines.map((row) => ({
          id: row.id,
          name: row.name,
          currencyCode: row.currency_code,
          totalGrossAmount: row.total_gross_amount,
        })) as never
      }
      if (entityClass === SalesDocumentAddress) {
        return orderBatch.rows.sales_document_addresses.map((row) => ({
          id: row.id,
          name: row.name,
          addressLine1: row.address_line1,
          city: row.city,
          country: row.country,
        })) as never
      }
      if (entityClass === SalesNote) {
        return orderBatch.rows.sales_notes.map((row) => ({
          id: row.id,
          body: row.body,
          contextType: row.context_type,
        })) as never
      }
      if (entityClass === SalesShipment) {
        return orderBatch.rows.sales_shipments.map((row) => ({
          id: row.id,
          shipmentNumber: row.shipment_number,
          status: row.status,
        })) as never
      }
      if (entityClass === SalesInvoice) {
        return orderBatch.rows.sales_invoices.map((row) => ({
          id: row.id,
          invoiceNumber: row.invoice_number,
          status: row.status,
          grandTotalGrossAmount: row.grand_total_gross_amount,
        })) as never
      }
      if (entityClass === SalesPayment) {
        return orderBatch.rows.sales_payments.map((row) => ({
          id: row.id,
          paymentReference: row.payment_reference,
          status: row.status,
          amount: row.amount,
        })) as never
      }
      if (entityClass === SalesReturn) {
        return orderBatch.rows.sales_returns.map((row) => ({
          id: row.id,
          returnNumber: row.return_number,
          status: row.status,
        })) as never
      }
      if (entityClass === SalesCreditMemo) {
        return orderBatch.rows.sales_credit_memos.map((row) => ({
          id: row.id,
          creditMemoNumber: row.credit_memo_number,
          status: row.status,
        })) as never
      }
      if (entityClass === SalesChannel) {
        return ctx.refs.channels.map((channel) => ({ id: channel.id })) as never
      }
      return [] as never
    })

    const service = {
      getEncryptedFieldNames: jest.fn().mockImplementation(async (entityId: string) => {
        if (entityId === 'sales:sales_order') return ['comments', 'customer_snapshot']
        if (entityId === 'sales:sales_quote') return ['comments', 'customer_snapshot']
        if (entityId === 'sales:sales_note') return ['body']
        if (entityId === 'sales:sales_document_address') return ['name']
        if (entityId === 'sales:sales_channel') return ['contact_email']
        return []
      }),
    } as unknown as TenantDataEncryptionService

    const result = await verifySeed({
      ctx,
      db: {} as insertModule.PerfSeedDb,
      em: {} as EntityManager,
      service,
      expected,
      baseline: emptyManifestCounts(),
    })

    expect(result.failures).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.checked.counts).toBe(25)
    expect(result.checked.rows).toBeGreaterThan(0)
  })

  it('detects plaintext JSONB or text at rest when encryption is enabled', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const ctx = makeTestContext({ orderCount: 2, quoteCount: 1 })
    const orderBatch = buildOrderBatch(ctx, 0, 2)

    jest.spyOn(insertModule, 'countScopedRows').mockResolvedValue(0)
    jest.spyOn(insertModule, 'countByColumnValues').mockResolvedValue(0)
    jest.spyOn(insertModule, 'selectRowsByIds').mockImplementation(async (_db, table, _scope, ids) => {
      if (table === 'sales_orders') {
        return orderBatch.rows.sales_orders.map((row) => ({
          id: row.id,
          comments: row.comments,
          customer_snapshot: JSON.parse(String(row.customer_snapshot)),
        }))
      }
      return ids.map((id) => ({ id }))
    })
    ;(findWithDecryption as jest.MockedFunction<typeof findWithDecryption>).mockResolvedValue([] as never)

    const service = {
      getEncryptedFieldNames: jest.fn().mockImplementation(async (entityId: string) =>
        entityId === 'sales:sales_order' ? ['comments', 'customer_snapshot'] : [],
      ),
    } as unknown as TenantDataEncryptionService

    const result = await verifySeed({
      ctx,
      db: {} as insertModule.PerfSeedDb,
      em: {} as EntityManager,
      service,
      expected: emptyManifestCounts(),
      baseline: emptyManifestCounts(),
    })

    expect(result.ok).toBe(false)
    expect(result.failures.some((msg) => msg.includes('sales_orders.comments: stored as plaintext'))).toBe(true)
    expect(result.failures.some((msg) => msg.includes('sales_orders.customer_snapshot: stored as unencrypted JSON'))).toBe(true)
  })
})
