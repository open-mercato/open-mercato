import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  canManageSalesOrders,
  createSalesOrderFixture,
  createSalesQuoteFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'

type TaxRateFixture = {
  id: string
  name: string
  code: string
  rate: number
}

async function createTaxRateFixture(
  request: APIRequestContext,
  token: string,
  name: string,
  code: string,
  rate: number,
): Promise<TaxRateFixture> {
  const response = await apiRequest(request, 'POST', '/api/sales/tax-rates', {
    token,
    data: { name, code, rate },
  })
  const bodyText = await response.text()
  expect(
    response.ok(),
    `Failed POST /api/sales/tax-rates: ${response.status()} ${bodyText.slice(0, 500)}`,
  ).toBeTruthy()
  const payload = JSON.parse(bodyText) as Record<string, unknown>
  const id = typeof payload.id === 'string' ? payload.id : null
  expect(id, 'Expected tax rate id in response').toBeTruthy()
  return { id: id as string, name, code, rate }
}

/**
 * TC-SALES-12861: AdjustmentDialog surfaces a retryable error when /api/sales/tax-rates fails
 */
test.describe('TC-SALES-12861: AdjustmentDialog tax-rate load failure and retry', () => {
  test('order dialog shows error and recovers on retry after page-1 HTTP 500 while preserving draft', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    if (!(await canManageSalesOrders(request, token))) {
      test.skip(true, 'Admin role lacks sales.orders.manage in this environment')
    }

    const stamp = Date.now()
    let orderId: string | null = null
    let taxRate: TaxRateFixture | null = null

    try {
      taxRate = await createTaxRateFixture(
        request,
        token,
        `QA Adj Tax P1 ${stamp}`,
        `qa-adj-p1-${stamp}`,
        17,
      )
      orderId = await createSalesOrderFixture(request, token, 'USD')

      await login(page, 'admin')
      await page.goto(`/backend/sales/orders/${encodeURIComponent(orderId)}`, {
        waitUntil: 'domcontentloaded',
      })

      let failFirst = true
      await page.route('**/api/sales/tax-rates*', async (route) => {
        if (failFirst) {
          failFirst = false
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Injected page-1 failure' }),
          })
          return
        }
        await route.continue()
      })

      await page.getByRole('button', { name: 'Adjustments' }).click()
      await page.getByRole('button', { name: 'Add adjustment' }).click()

      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('heading', { name: 'Add adjustment' })).toBeVisible()

      const alert = dialog.getByRole('alert')
      await expect(alert).toContainText('Could not load tax classes.')
      await expect(dialog.getByText('No tax classes available')).toHaveCount(0)

      const labelInput = dialog.getByPlaceholder('e.g. Shipping fee')
      await labelInput.fill(`QA Retry Draft ${stamp}`)

      await alert.getByRole('button', { name: 'Try again' }).click()
      await expect(dialog.getByRole('alert')).toHaveCount(0)
      await expect(labelInput).toHaveValue(`QA Retry Draft ${stamp}`)

      const taxRateTrigger = dialog.getByRole('combobox').filter({
        hasText: /No tax class selected|VAT|QA Adj Tax/i,
      }).last()
      await expect(taxRateTrigger).toBeEnabled()
      await taxRateTrigger.click()
      await expect(page.getByRole('option', { name: new RegExp(taxRate.name) })).toBeVisible()
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
    } finally {
      await page.unroute('**/api/sales/tax-rates*').catch(() => {})
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/tax-rates', taxRate?.id ?? null)
    }
  })

  test('quote dialog preserves page-1 tax classes on page-2 HTTP 500 and loads page 2 on retry', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    if (!(await canManageSalesOrders(request, token))) {
      test.skip(true, 'Admin role lacks sales.orders.manage in this environment')
    }

    const stamp = Date.now()
    let quoteId: string | null = null
    let taxRateP1: TaxRateFixture | null = null
    let taxRateP2: TaxRateFixture | null = null

    try {
      taxRateP1 = await createTaxRateFixture(
        request,
        token,
        `QA Quote Tax P1 ${stamp}`,
        `qa-quote-p1-${stamp}`,
        11,
      )
      taxRateP2 = await createTaxRateFixture(
        request,
        token,
        `QA Quote Tax P2 ${stamp}`,
        `qa-quote-p2-${stamp}`,
        19,
      )
      quoteId = await createSalesQuoteFixture(request, token, 'USD')

      await login(page, 'admin')
      await page.goto(`/backend/sales/quotes/${encodeURIComponent(quoteId)}`, {
        waitUntil: 'domcontentloaded',
      })

      let failPage2Once = true
      await page.route('**/api/sales/tax-rates*', async (route) => {
        const url = new URL(route.request().url())
        const pageParam = url.searchParams.get('page')
        if (pageParam === '1') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              items: [
                {
                  id: taxRateP1!.id,
                  name: taxRateP1!.name,
                  code: taxRateP1!.code,
                  rate: taxRateP1!.rate,
                  isDefault: true,
                },
              ],
              pageSize: 100,
              totalPages: 2,
              totalIsCapped: false,
            }),
          })
          return
        }
        if (pageParam === '2') {
          if (failPage2Once) {
            failPage2Once = false
            await route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Injected page-2 failure' }),
            })
            return
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              items: [
                {
                  id: taxRateP2!.id,
                  name: taxRateP2!.name,
                  code: taxRateP2!.code,
                  rate: taxRateP2!.rate,
                  isDefault: false,
                },
              ],
              pageSize: 100,
              totalPages: 2,
              totalIsCapped: false,
            }),
          })
          return
        }
        await route.continue()
      })

      await page.getByRole('button', { name: 'Adjustments' }).click()
      await page.getByRole('button', { name: 'Add adjustment' }).click()

      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('heading', { name: 'Add adjustment' })).toBeVisible()

      const alert = dialog.getByRole('alert')
      await expect(alert).toContainText('Could not load tax classes.')
      await expect(dialog.getByText('No tax classes available')).toHaveCount(0)

      // Page-1 tax class is preserved and displayed in the combobox
      const taxRateTrigger = dialog.getByRole('combobox').filter({
        hasText: taxRateP1.name,
      }).first()
      await expect(taxRateTrigger).toBeVisible()
      await expect(taxRateTrigger).toBeEnabled()

      // Retry loads both pages and clears the alert
      await alert.getByRole('button', { name: 'Try again' }).click()
      await expect(dialog.getByRole('alert')).toHaveCount(0)

      await taxRateTrigger.click()
      await expect(page.getByRole('option', { name: new RegExp(taxRateP1.name) })).toBeVisible()
      await expect(page.getByRole('option', { name: new RegExp(taxRateP2.name) })).toBeVisible()
      await page.getByRole('option', { name: new RegExp(taxRateP2.name) }).click()
      await expect(dialog.getByRole('combobox').filter({ hasText: taxRateP2.name }).first()).toBeVisible()
    } finally {
      await page.unroute('**/api/sales/tax-rates*').catch(() => {})
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/tax-rates', taxRateP2?.id ?? null)
      await deleteSalesEntityIfExists(request, token, '/api/sales/tax-rates', taxRateP1?.id ?? null)
    }
  })
})
