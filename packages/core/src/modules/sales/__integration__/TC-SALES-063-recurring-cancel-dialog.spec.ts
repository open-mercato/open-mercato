import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRecurringOrder,
  deleteRecurringOrderGraph,
  isoDayFromToday,
  monthlyStartMonthsAgo,
  readLedger,
  runRecurringInvoicing,
} from './helpers/recurringInvoicingFixtures'

/**
 * TC-SALES-063 — the *Cancel recurring order* dialog (spec 2026-10-21-sales-recurring-orders, UI/UX).
 *
 * The dialog defaults to today, previews the credit the cancellation creates, closes on Escape
 * without writing, and confirms with Cmd/Ctrl+Enter, after which the section shows the cancelled
 * schedule and the credited period.
 */
test.describe('TC-SALES-063: cancel recurring order dialog', () => {
  test('previews the credit, ignores Escape, and cancels with Cmd/Ctrl+Enter', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createRecurringOrder(request, token, { startsOn: monthlyStartMonthsAgo(0, 10), label: 'TC-SALES-063' })
      runRecurringInvoicing(orderId)

      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })
      const openButton = page.getByTestId('sales-recurrence-cancel')
      await expect(openButton).toBeVisible({ timeout: 60_000 })

      const firstPreview = page.waitForRequest((candidate) => candidate.url().endsWith('/recurrence/cancel/preview'))
      await openButton.click()
      const dialog = page.getByTestId('sales-recurrence-cancel-dialog')
      await expect(dialog).toBeVisible()
      const previewBody = JSON.parse((await firstPreview).postData() ?? '{}') as { effectiveOn?: string }
      expect(previewBody.effectiveOn, 'the effective date defaults to today').toBe(isoDayFromToday(0))
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      expect((await readLedger(orderId))[0].credit_memo_id, 'Escape writes nothing').toBeNull()

      await openButton.click()
      await expect(dialog).toBeVisible()
      await page.getByTestId('sales-recurrence-cancel-settlement-prorate').click()
      const preview = page.getByTestId('sales-recurrence-cancel-preview')
      await expect(preview).toContainText('Credit', { timeout: 30_000 })
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
      await expect(dialog).toBeHidden({ timeout: 30_000 })

      await expect(page.getByTestId('sales-recurrence-status')).toContainText('Cancelled', { timeout: 30_000 })
      await expect(page.getByTestId('sales-recurrence-periods')).toContainText('Credited by')
      expect((await readLedger(orderId))[0].credit_memo_id).not.toBeNull()
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })
})
