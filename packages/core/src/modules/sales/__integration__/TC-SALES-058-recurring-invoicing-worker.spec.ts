import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  addMonthsIso,
  createRecurringOrder,
  decimal,
  deleteRecurringOrderGraph,
  isoDayFromToday,
  monthlyStartMonthsAgo,
  readLedger,
  readOrder,
  readOrderInvoices,
  readRecurrence,
  runRecurringInvoicing,
  runRecurringInvoicingAsync,
} from './helpers/recurringInvoicingFixtures'

/**
 * TC-SALES-058 — the recurring invoicing worker (spec 2026-10-21-sales-recurring-orders, Phase 2).
 *
 * `mercato sales run-recurring-invoicing` runs the same sweep as the scheduled worker. Each due
 * period is issued once, today, in advance, with its period in the invoice metadata; totals come
 * from the calculation service and include order-level adjustments; concurrent runs do not
 * duplicate a period; a finite schedule completes; `invoice_issued` is re-emitted when its stamp
 * is missing.
 */
test.describe('TC-SALES-058: recurring invoicing worker', () => {
  test('issues every due period once, with its period and the order totals', async ({ request }) => {
    test.setTimeout(300_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      const startsOn = monthlyStartMonthsAgo(1)
      orderId = await createRecurringOrder(request, token, {
        startsOn,
        label: 'TC-SALES-058 due',
        adjustments: [{ scope: 'order', kind: 'shipping', label: 'Service fee', amountNet: 10, amountGross: 12.3, currencyCode: 'USD' }],
      })
      const order = await readOrder(request, token, orderId)

      const first = runRecurringInvoicing(orderId)
      expect(first.failed).toBe(0)
      expect(first.issued).toBeGreaterThanOrEqual(2)

      const invoices = await readOrderInvoices(orderId)
      expect(invoices).toHaveLength(2)
      const today = isoDayFromToday(0)
      invoices.forEach((invoice, index) => {
        expect(invoice.issue_date).toBe(today)
        expect(decimal(invoice.grand_total_gross_amount)).toBe(decimal(order.grandTotalGrossAmount))
        expect(decimal(invoice.outstanding_amount)).toBe(decimal(order.grandTotalGrossAmount))
        const period = (invoice.metadata as { recurringPeriod?: { index: number; start: string } } | null)?.recurringPeriod
        expect(period?.index).toBe(index)
        expect(period?.start).toBe(addMonthsIso(startsOn, index))
      })

      const lineLinks = await withClient(async (client) => {
        const result = await client.query(
          'select count(*)::int as linked from sales_invoice_lines where invoice_id = any($1::uuid[]) and order_line_id is not null',
          [invoices.map((invoice) => invoice.id)],
        )
        return result.rows[0].linked as number
      })
      expect(lineLinks, 'generated invoice lines keep their order-line link').toBe(2)

      const ledger = await readLedger(orderId)
      expect(ledger.map((row) => row.period_index)).toEqual([0, 1])
      expect(ledger.every((row) => row.invoice_id && row.events_emitted_at)).toBe(true)

      const recurrence = await readRecurrence(request, token, orderId)
      expect((recurrence.recurrence as { status: string }).status).toBe('active')
      expect((recurrence.recurrence as { nextInvoiceOn: string }).nextInvoiceOn).toBe(addMonthsIso(startsOn, 2))

      runRecurringInvoicing(orderId)
      expect(await readOrderInvoices(orderId), 'a second run issues nothing').toHaveLength(2)
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('two concurrent runs issue each period once', async ({ request }) => {
    test.setTimeout(300_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(2), label: 'TC-SALES-058 race' })
      const results = await Promise.all([runRecurringInvoicingAsync(orderId), runRecurringInvoicingAsync(orderId)])
      expect(results.every((result) => result.failed === 0)).toBe(true)
      const invoices = await readOrderInvoices(orderId)
      expect(invoices).toHaveLength(3)
      const indexes = invoices.map((invoice) => (invoice.metadata as { recurringPeriod: { index: number } }).recurringPeriod.index)
      expect(new Set(indexes).size).toBe(3)
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('a finite schedule completes after its last period and the limit leaves the rest for the next run', async ({ request }) => {
    test.setTimeout(300_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(2, 1), periodCount: 2, label: 'TC-SALES-058 finite' })
      const limited = runRecurringInvoicing(orderId, 1)
      expect(limited.limitReached).toBe(true)
      expect(await readOrderInvoices(orderId)).toHaveLength(1)

      runRecurringInvoicing(orderId)
      runRecurringInvoicing(orderId)
      expect(await readOrderInvoices(orderId)).toHaveLength(2)
      const recurrence = await readRecurrence(request, token, orderId)
      expect((recurrence.recurrence as { status: string }).status).toBe('completed')
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('re-emits invoice_issued for a period whose stamp is missing', async ({ request }) => {
    test.setTimeout(300_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(0), label: 'TC-SALES-058 reemit' })
      runRecurringInvoicing(orderId)
      await withClient((client) => client.query('update sales_recurring_periods set events_emitted_at = null where order_id = $1', [orderId]))
      const rerun = runRecurringInvoicing(orderId)
      expect(rerun.reemitted).toBeGreaterThanOrEqual(1)
      const ledger = await readLedger(orderId)
      expect(ledger).toHaveLength(1)
      expect(ledger[0].events_emitted_at).not.toBeNull()
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })
})
