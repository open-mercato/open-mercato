import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import {
  appOrigin,
  createTrackedQuote,
  createVisitorRequest,
  deleteOrderQuietly,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  listQuoteViewsOk,
  QUOTE_VIEW_UI,
  readBody,
  readVisitRowById,
  startVisitOk,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-008: visits follow the quote into the order.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Data Models › SalesQuoteView › Conversion)
 *
 * Covers: accepting a tracked quote through the public link converts it, the visit gets the
 * order id, and the order's Customer views tab shows it; undoing a conversion clears `order_id`.
 */
test.describe('TC-SALES-QV-008: conversion keeps the visits', () => {
  test('the order tab shows the visits of the accepted quote', async ({ page, request, browser }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const visitor = await createVisitorRequest(browser, { Origin: appOrigin() })
    let quoteId: string | null = null
    let orderId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const visit = await startVisitOk(visitor, tracked.publicToken, { activeSeconds: 12, tabSeconds: 20, maxScrollPercent: 60 })

        const accept = await visitor.post('/api/sales/quotes/accept', { data: { token: tracked.publicToken } })
        const acceptText = await accept.text()
        expect(accept.status(), `public accept should convert the quote: ${acceptText.slice(0, 300)}`).toBe(200)
        orderId = (JSON.parse(acceptText) as { orderId?: string }).orderId ?? null
        expect(orderId).toBeTruthy()

        expect(await readVisitRowById(visit.viewId), 'the visit carries the order id').toMatchObject({
          quote_id: tracked.quoteId,
          order_id: orderId,
        })
        const orderList = await listQuoteViewsOk(request, adminToken, 'order', orderId!)
        expect(orderList.items.map((item) => item.id)).toEqual([visit.viewId])
        expect(orderList.summary).toMatchObject({ visitCount: 1, objectionCount: 0 })

        await login(page, 'admin')
        await page.goto(`/backend/sales/documents/${encodeURIComponent(orderId!)}?kind=order`, { waitUntil: 'domcontentloaded' })
        await page.getByRole('button', { name: QUOTE_VIEW_UI.tabButton, exact: true }).click()
        await expect(page.getByText(QUOTE_VIEW_UI.visitsKpi).first()).toBeVisible()
        await expect(page.getByText(QUOTE_VIEW_UI.publicLinkChannel).first(), 'the visit row').toBeVisible()
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId, orderId])
      await deleteOrderQuietly(request, adminToken, orderId)
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('undoing the conversion clears order_id', async ({ request, browser }) => {
    skipIfUndoTestsDisabled()
    const adminToken = await getAuthToken(request, 'admin')
    const visitor = await createVisitorRequest(browser)
    let quoteId: string | null = null
    let orderId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const visit = await startVisitOk(visitor, tracked.publicToken)

        const convert = await apiRequest(request, 'POST', '/api/sales/quotes/convert', {
          token: adminToken,
          data: { quoteId: tracked.quoteId },
        })
        expect(convert.status()).toBe(200)
        orderId = (await readBody<{ orderId?: string }>(convert)).orderId ?? null
        expect(orderId).toBeTruthy()
        expect((await readVisitRowById(visit.viewId))?.order_id).toBe(orderId)

        const operation = expectOperation(convert, 'quote conversion')
        await undoOk(request, adminToken, operation.undoToken, 'quote conversion')
        const restored = await readVisitRowById(visit.viewId)
        expect(restored, 'the visit survives the undo').toBeTruthy()
        expect(restored?.order_id, 'undo clears order_id').toBeNull()
        expect(restored?.quote_id).toBe(tracked.quoteId)
        orderId = null
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId, orderId])
      await deleteOrderQuietly(request, adminToken, orderId)
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })
})
