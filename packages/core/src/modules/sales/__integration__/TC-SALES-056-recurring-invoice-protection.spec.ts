import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRecurringOrder,
  deleteRecurringOrderGraph,
  isoDayFromToday,
  monthlyStartMonthsAgo,
  readJson,
  readLedger,
  readOrderInvoices,
  runRecurringInvoicing,
} from './helpers/recurringInvoicingFixtures'

/**
 * TC-SALES-056 — documents issued by a recurrence are protected (spec 2026-10-21-sales-recurring-orders,
 * "What is locked"). Deleting a generated invoice or changing its money is refused with
 * `409 recurring_invoice`, so its period can never lose the invoice; header fields stay editable.
 * Invoices outside a recurrence are unaffected, and invoice lines must reference lines of their order.
 */
test.describe('TC-SALES-056: recurring invoice protection', () => {
  test('refuses deleting or re-pricing a generated invoice and keeps its period linked', async ({ request }) => {
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenContext(token)
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(0), label: 'TC-SALES-056' })
      runRecurringInvoicing(orderId)
      const [invoice] = await readOrderInvoices(orderId)
      expect(invoice, 'the worker issued the first period').toBeTruthy()

      const deleteResponse = await apiRequest(request, 'DELETE', `/api/sales/invoices?id=${invoice.id}`, { token })
      expect(deleteResponse.status()).toBe(409)
      expect((await readJson(deleteResponse)).code).toBe('recurring_invoice')

      const repriceResponse = await apiRequest(request, 'PUT', '/api/sales/invoices', {
        token,
        data: { id: invoice.id, ...scope, grandTotalGrossAmount: 1, outstandingAmount: 0 },
      })
      expect(repriceResponse.status()).toBe(409)
      expect((await readJson(repriceResponse)).code).toBe('recurring_invoice')

      const headerResponse = await apiRequest(request, 'PUT', '/api/sales/invoices', {
        token,
        data: { id: invoice.id, ...scope, dueDate: isoDayFromToday(14), grandTotalGrossAmount: Number(invoice.grand_total_gross_amount) },
      })
      expect(headerResponse.status(), 'an echoed total with a header change is accepted').toBe(200)

      const [after] = await readOrderInvoices(orderId)
      expect(after.deleted_at).toBeNull()
      expect(after.grand_total_gross_amount).toBe(invoice.grand_total_gross_amount)
      expect((await readLedger(orderId))[0].invoice_id).toBe(invoice.id)
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('still deletes an invoice outside a recurrence and validates order-line references', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    let invoiceId: string | null = null
    try {
      const badLine = await apiRequest(request, 'POST', '/api/sales/invoices', {
        token,
        data: {
          currencyCode: 'USD',
          lines: [{ currencyCode: 'USD', name: 'QA TC-SALES-056 orphan', quantity: 1, orderLineId: '00000000-0000-4000-8000-000000000001' }],
        },
      })
      expect(badLine.status(), 'an order-line reference without its order is refused').toBe(400)

      const created = await apiRequest(request, 'POST', '/api/sales/invoices', {
        token,
        data: { currencyCode: 'USD', grandTotalGrossAmount: 50, outstandingAmount: 50 },
      })
      expect(created.status()).toBe(201)
      const createdBody = await readJson(created)
      invoiceId = (createdBody.invoiceId ?? createdBody.id) as string
      const deleted = await apiRequest(request, 'DELETE', `/api/sales/invoices?id=${invoiceId}`, { token })
      expect(deleted.status()).toBe(200)
      invoiceId = null
    } finally {
      if (invoiceId) await apiRequest(request, 'DELETE', `/api/sales/invoices?id=${invoiceId}`, { token }).catch(() => undefined)
    }
  })
})
