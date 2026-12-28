import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

test('TC-SALES-11723: the Polish order status editor keeps Cancel inside the status card', async ({ page, request, baseURL }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const orderId = await createSalesOrderFixture(request, token)

  try {
    await page.setViewportSize({ width: 1200, height: 900 })
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })
    await page.goto(`/backend/sales/orders/${orderId}`, { waitUntil: 'domcontentloaded' })

    const main = page.getByRole('main')
    const statusSummary = main.getByRole('button', { name: /^Status .+ Edytuj$/ })
    await expect(statusSummary).toBeVisible()
    const statusCard = await statusSummary.elementHandle()
    await statusSummary.click()

    const cancel = main.getByRole('button', { name: 'Anuluj', exact: true }).filter({ hasText: 'Anuluj' })
    await expect(cancel).toBeVisible()
    await cancel.scrollIntoViewIfNeeded()
    const cardBounds = await statusCard?.boundingBox()
    const cancelBounds = await cancel.boundingBox()
    if (!cardBounds || !cancelBounds) throw new Error('[internal] Expected the order status card and Cancel button to have bounds')
    expect(cancelBounds.x).toBeGreaterThanOrEqual(cardBounds.x)
    expect(cancelBounds.x + cancelBounds.width).toBeLessThanOrEqual(cardBounds.x + cardBounds.width)

    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('order-status-editor-pl-1200.png') })
    }

    await cancel.click({ position: { x: cancelBounds.width * 0.9, y: cancelBounds.height / 2 } })
    await expect(statusSummary).toBeVisible()
    await expect(cancel).toBeHidden()
  } finally {
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
  }
})
