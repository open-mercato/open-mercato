import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  createRecurringOrder,
  deleteRecurringOrderGraph,
  isoDayFromToday,
  monthlyStartMonthsAgo,
  readOrder,
  readOrderInvoices,
  readRecurrence,
  runRecurringInvoicing,
} from './helpers/recurringInvoicingFixtures'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-065 — invoice and credit memo pages (spec 2026-12-21-sales-invoices-credit-memos-backend-ui).
 *
 * A recurring order's *Billing periods* link to the invoice and the credit memo; the detail pages
 * link back to the order and to each other; the list pages find documents by number; an invoice
 * without an order still renders.
 */
test.describe('TC-SALES-065: invoice and credit memo pages', () => {
  test('billing periods, detail pages and lists link the documents together', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(0, 10), label: 'TC-SALES-065' })
      runRecurringInvoicing(orderId)
      const [invoice] = await readOrderInvoices(orderId)
      const detail = await readRecurrence(request, token, orderId)
      const cancel = await apiRequest(request, 'POST', `/api/sales/orders/${orderId}/recurrence/cancel`, {
        token,
        data: {
          effectiveOn: isoDayFromToday(0),
          settlement: 'prorate',
          idempotencyKey: randomUUID(),
          scheduleVersion: (detail.recurrence as { scheduleVersion: number }).scheduleVersion,
        },
      })
      expect(cancel.status(), await cancel.text()).toBe(200)
      const [creditMemoId] = (await readJsonSafe<{ creditMemoIds: string[] }>(cancel))?.creditMemoIds ?? []
      expect(creditMemoId).toBeTruthy()
      const order = await readOrder(request, token, orderId)
      const orderNumber = String(order.orderNumber)

      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })
      const invoiceLink = page.getByTestId('sales-recurrence-period-0-invoice')
      await expect(invoiceLink).toBeVisible({ timeout: 60_000 })
      await expect(invoiceLink).toHaveText(invoice.invoice_number)
      await expect(page.getByTestId('sales-recurrence-period-0-credit-memo')).toHaveAttribute('href', `/backend/sales/credit-memos/${creditMemoId}`)

      await invoiceLink.click()
      await expect(page).toHaveURL(new RegExp(`/backend/sales/invoices/${invoice.id}$`))
      await expect(page.getByRole('heading', { name: invoice.invoice_number })).toBeVisible({ timeout: 60_000 })
      await expect(page.getByText(/Billing period 1:/)).toBeVisible()
      await expect(page.getByTestId('billing-total-credited')).toBeVisible()
      const memoLink = page.locator(`a[href="/backend/sales/credit-memos/${creditMemoId}"]`)
      await expect(memoLink).toBeVisible()
      await memoLink.click()
      await expect(page).toHaveURL(new RegExp(`/backend/sales/credit-memos/${creditMemoId}$`))
      await expect(page.getByRole('link', { name: invoice.invoice_number })).toBeVisible({ timeout: 60_000 })

      await page.getByRole('link', { name: orderNumber }).click()
      await expect(page).toHaveURL(new RegExp(`/backend/sales/orders/${orderId}`))
      await expect(page.getByTestId('sales-recurrence-section')).toBeVisible({ timeout: 60_000 })

      await page.goto(`/backend/sales/invoices?search=${encodeURIComponent(invoice.invoice_number)}`, { waitUntil: 'domcontentloaded' })
      const invoiceRow = page.getByRole('row').filter({ hasText: invoice.invoice_number })
      await expect(invoiceRow).toBeVisible({ timeout: 60_000 })
      await expect(invoiceRow).toContainText(orderNumber)
      await invoiceRow.getByRole('link', { name: invoice.invoice_number }).click()
      await expect(page).toHaveURL(new RegExp(`/backend/sales/invoices/${invoice.id}$`))

      await page.goto(`/backend/sales/credit-memos?search=${encodeURIComponent(orderNumber)}`, { waitUntil: 'domcontentloaded' })
      const memoRow = page.getByRole('row').filter({ hasText: invoice.invoice_number })
      await expect(memoRow).toBeVisible({ timeout: 60_000 })
      await expect(memoRow.locator(`a[href="/backend/sales/credit-memos/${creditMemoId}"]`)).toBeVisible()
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('an invoice without an order renders, and an unknown id shows the not-found state', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let invoiceId: string | null = null
    try {
      const created = await apiRequest(request, 'POST', '/api/sales/invoices', {
        token,
        data: { currencyCode: 'USD', grandTotalGrossAmount: 7, outstandingAmount: 7 },
      })
      expect(created.status(), await created.text()).toBe(201)
      const body = await readJsonSafe<{ id?: string; invoiceId?: string }>(created)
      invoiceId = expectId(body?.invoiceId ?? body?.id, 'created invoice')
      const detail = await readJsonSafe<{ invoice: { invoiceNumber: string } }>(
        await apiRequest(request, 'GET', `/api/sales/invoices/${invoiceId}`, { token }),
      )
      const invoiceNumber = detail?.invoice.invoiceNumber ?? ''

      await login(page, 'admin')
      await page.goto(`/backend/sales/invoices/${invoiceId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('heading', { name: invoiceNumber })).toBeVisible({ timeout: 60_000 })
      await expect(page.getByText('No lines.')).toBeVisible()
      await expect(page.getByTestId('billing-total-outstanding')).toBeVisible()

      await page.goto(`/backend/sales/invoices/${randomUUID()}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Document not found.')).toBeVisible({ timeout: 60_000 })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/invoices', invoiceId)
    }
  })
})
