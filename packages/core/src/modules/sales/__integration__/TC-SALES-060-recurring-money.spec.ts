import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createRecurringOrder,
  decimal,
  deleteRecurringOrderGraph,
  monthlyStartMonthsAgo,
  readJson,
  readOrder,
  readOrderInvoices,
  readRecurrence,
  runRecurringInvoicing,
  type JsonRecord,
} from './helpers/recurringInvoicingFixtures'

/**
 * TC-SALES-060 — pay per invoice (spec 2026-10-21-sales-recurring-orders, R8, R12, R13).
 *
 * A recurring order's outstanding is what its invoices still owe; a payment pays the oldest
 * invoice first; a credit memo lowers its invoice's outstanding. The recurrence read model lists
 * the periods with their invoices, and the orders list can show only recurring orders.
 */
test.describe('TC-SALES-060: recurring order money', () => {
  test('derives the order outstanding from its invoices and pays the oldest invoice first', async ({ request }) => {
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(1), label: 'TC-SALES-060 money' })
      runRecurringInvoicing(orderId)
      const invoices = await readOrderInvoices(orderId)
      expect(invoices).toHaveLength(2)
      const perPeriod = decimal(invoices[0].grand_total_gross_amount)

      const detail = await readRecurrence(request, token, orderId)
      const periods = detail.periods as JsonRecord[]
      expect(periods.map((period) => period.invoiceNumber)).toEqual(invoices.map((invoice) => invoice.invoice_number))
      expect(decimal((detail.outstanding as JsonRecord).amount)).toBe(perPeriod * 2)
      expect(detail.canCancel).toBe(true)
      expect(typeof detail.schedulerAvailable).toBe('boolean')

      const payment = await apiRequest(request, 'POST', '/api/sales/payments', {
        token,
        data: { orderId, amount: perPeriod, capturedAmount: perPeriod, currencyCode: 'USD' },
      })
      expect(payment.status(), await payment.text()).toBe(201)

      const paidInvoices = await readOrderInvoices(orderId)
      expect(decimal(paidInvoices[0].outstanding_amount), 'the oldest invoice is paid').toBe(0)
      expect(decimal(paidInvoices[0].paid_total_amount)).toBe(perPeriod)
      expect(decimal(paidInvoices[1].outstanding_amount)).toBe(perPeriod)
      expect(decimal((await readOrder(request, token, orderId)).outstandingAmount)).toBe(perPeriod)

      const credit = await apiRequest(request, 'POST', '/api/sales/credit-memos', {
        token,
        data: { orderId, invoiceId: paidInvoices[1].id, currencyCode: 'USD', grandTotalNetAmount: 10, grandTotalGrossAmount: 10 },
      })
      expect(credit.status(), await credit.text()).toBe(201)
      const creditedInvoices = await readOrderInvoices(orderId)
      expect(decimal(creditedInvoices[1].outstanding_amount)).toBe(decimal(perPeriod - 10))
      expect(decimal((await readOrder(request, token, orderId)).outstandingAmount)).toBe(decimal(perPeriod - 10))
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('an allocation naming only an invoice pays that invoice, not the oldest one', async ({ request }) => {
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(1), label: 'TC-SALES-060 allocation' })
      runRecurringInvoicing(orderId)
      const invoices = await readOrderInvoices(orderId)
      expect(invoices).toHaveLength(2)
      const perPeriod = decimal(invoices[0].grand_total_gross_amount)

      const payment = await apiRequest(request, 'POST', '/api/sales/payments', {
        token,
        data: {
          orderId,
          amount: 50,
          capturedAmount: 50,
          currencyCode: 'USD',
          allocations: [{ invoiceId: invoices[1].id, amount: 50, currencyCode: 'USD' }],
        },
      })
      expect(payment.status(), await payment.text()).toBe(201)

      const paidInvoices = await readOrderInvoices(orderId)
      expect(decimal(paidInvoices[0].outstanding_amount), 'the oldest invoice stays unpaid').toBe(perPeriod)
      expect(decimal(paidInvoices[1].paid_total_amount), 'the named invoice is paid').toBe(50)
      expect(decimal(paidInvoices[1].outstanding_amount)).toBe(decimal(perPeriod - 50))
      expect(decimal((await readOrder(request, token, orderId)).outstandingAmount)).toBe(decimal(perPeriod * 2 - 50))
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('a credit memo lowers a regular invoice outstanding and its delete gives it back', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    let invoiceId: string | null = null
    let creditMemoId: string | null = null
    try {
      const invoice = await apiRequest(request, 'POST', '/api/sales/invoices', {
        token,
        data: { currencyCode: 'USD', grandTotalGrossAmount: 100, outstandingAmount: 80 },
      })
      expect(invoice.status()).toBe(201)
      const invoiceBody = await readJson(invoice)
      invoiceId = (invoiceBody.invoiceId ?? invoiceBody.id) as string
      const credit = await apiRequest(request, 'POST', '/api/sales/credit-memos', {
        token,
        data: { invoiceId, currencyCode: 'USD', grandTotalGrossAmount: 100 },
      })
      expect(credit.status()).toBe(201)
      const creditBody = await readJson(credit)
      creditMemoId = (creditBody.creditMemoId ?? creditBody.id) as string
      const readOutstanding = () => withClient(async (client) => {
        const result = await client.query('select outstanding_amount::text as value from sales_invoices where id = $1', [invoiceId])
        return decimal(result.rows[0].value)
      })
      expect(await readOutstanding(), 'floored at zero').toBe(0)
      const deleted = await apiRequest(request, 'DELETE', `/api/sales/credit-memos?id=${creditMemoId}`, { token })
      expect(deleted.status()).toBe(200)
      creditMemoId = null
      expect(await readOutstanding(), 'exactly the amount taken off comes back').toBe(80)
    } finally {
      if (creditMemoId) await apiRequest(request, 'DELETE', `/api/sales/credit-memos?id=${creditMemoId}`, { token }).catch(() => undefined)
      if (invoiceId) await apiRequest(request, 'DELETE', `/api/sales/invoices?id=${invoiceId}`, { token }).catch(() => undefined)
    }
  })

  test('lists only recurring orders on request and 404s the recurrence of a plain order', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    let recurringId: string | null = null
    let plainId: string | null = null
    try {
      recurringId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(0, -5), label: 'TC-SALES-060 list' })
      const plain = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode: 'USD', lines: [{ currencyCode: 'USD', name: 'QA TC-SALES-060 plain', quantity: 1, unitPriceNet: 10, unitPriceGross: 12.3 }] },
      })
      expect(plain.status()).toBe(201)
      plainId = (await readJson(plain)).id as string

      const ids = `${recurringId},${plainId}`
      const listed = await apiRequest(request, 'GET', `/api/sales/orders?recurring=true&ids=${ids}&pageSize=10`, { token })
      expect(listed.status()).toBe(200)
      const listedIds = ((await readJson(listed)).items as JsonRecord[]).map((item) => item.id)
      expect(listedIds).toContain(recurringId)
      expect(listedIds).not.toContain(plainId)

      const missing = await apiRequest(request, 'GET', `/api/sales/orders/${plainId}/recurrence`, { token })
      expect(missing.status()).toBe(404)
    } finally {
      await deleteRecurringOrderGraph(request, token, recurringId)
      if (plainId) await apiRequest(request, 'DELETE', `/api/sales/orders?id=${plainId}`, { token }).catch(() => undefined)
    }
  })
})
