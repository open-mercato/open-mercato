import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRecurringOrder,
  deleteRecurringOrderGraph,
  monthlyStartMonthsAgo,
  readOrder,
  readOrderInvoices,
  readRecurrence,
  runRecurringInvoicing,
} from './helpers/recurringInvoicingFixtures'

/**
 * TC-SALES-061 — recurring billing in the backend (spec 2026-10-21-sales-recurring-orders, UI/UX).
 *
 * The order's *Recurring billing* section lists the billed periods with their invoices and the
 * outstanding amount, shows the scheduler banner exactly when automatic invoicing is inactive, and
 * the orders list shows the billing frequency in its *Recurring* column.
 */
test.describe('TC-SALES-061: recurring billing UI', () => {
  test('the order section lists billed periods and the scheduler state; the list shows the frequency', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(1), label: 'TC-SALES-061' })
      runRecurringInvoicing(orderId)
      const invoices = await readOrderInvoices(orderId)
      expect(invoices).toHaveLength(2)
      const detail = await readRecurrence(request, token, orderId)
      const schedulerInactive = !(detail.schedulerAvailable && detail.scheduleActive)

      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })
      const section = page.getByTestId('sales-recurrence-section')
      await expect(section).toBeVisible({ timeout: 60_000 })
      await expect(page.getByTestId('sales-recurrence-status')).toContainText('Active')
      const periods = page.getByTestId('sales-recurrence-periods')
      await expect(periods).toBeVisible()
      for (const invoice of invoices) {
        await expect(periods).toContainText(invoice.invoice_number)
      }
      await expect(page.getByTestId('sales-recurrence-outstanding')).toBeVisible()
      await expect(page.getByTestId('sales-recurrence-scheduler-banner')).toHaveCount(schedulerInactive ? 1 : 0)
      await expect(page.getByTestId('sales-recurrence-cancel')).toBeVisible()

      const order = await readOrder(request, token, orderId)
      await page.goto(`/backend/sales/orders?search=${encodeURIComponent(String(order.orderNumber))}`, { waitUntil: 'domcontentloaded' })
      const row = page.getByRole('row').filter({ hasText: String(order.orderNumber) })
      await expect(row).toBeVisible({ timeout: 60_000 })
      await expect(row).toContainText('Monthly')
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })
})
