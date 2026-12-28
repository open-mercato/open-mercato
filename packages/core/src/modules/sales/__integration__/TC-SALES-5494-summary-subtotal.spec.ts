import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'currencies'] }

const currencyPath = '/api/currencies/currencies'

async function createCustomCurrency(request: APIRequestContext, token: string, decimalPlaces: number) {
  const intlCurrencyCodes = new Set(Intl.supportedValuesOf('currency'))
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const currency = await createRandomCurrencyFixture(request, token, { name: 'QA Sales subtotal precision', decimalPlaces })
    if (!intlCurrencyCodes.has(currency.code)) return currency
    await deleteCurrenciesEntityIfExists(request, token, currencyPath, currency.id)
  }
  throw new Error('[internal] failed to create a currency with a custom code')
}

async function expandTotalsAndAssert(
  page: Page,
  expected: {
    subtotalNet: string
    subtotalGross: string
    grandTotalNet: string
    grandTotalGross: string
  },
) {
  const showDetailsButton = page.getByRole('button', { name: /Show details/i })
  await expect(showDetailsButton).toBeVisible()
  await showDetailsButton.click()

  await expect(
    page.getByRole('row', { name: /Subtotal \(net\)/i }).getByRole('cell', { name: expected.subtotalNet, exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('row', { name: /Subtotal \(gross\)/i }).getByRole('cell', { name: expected.subtotalGross, exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('row', { name: /Grand total \(net\)/i }).getByRole('cell', { name: expected.grandTotalNet, exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('row', { name: /Grand total \(gross\)/i }).getByRole('cell', { name: expected.grandTotalGross, exact: true }),
  ).toBeVisible()
}

test.describe('TC-SALES-5494: pre-adjustment subtotal in document summary breakdown', () => {
  test('order with discount and shipping renders pre-adjustment line subtotal and persists across refresh', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const orderNumber = `QA-5494-STD-${randomUUID().slice(0, 8)}`
    let orderId: string | null = null

    try {
      const created = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        retryTransport: false,
        data: {
          orderNumber,
          currencyCode: 'USD',
          lines: [
            {
              name: 'QA Styling Block',
              currencyCode: 'USD',
              quantity: 6,
              unitPriceNet: 95,
              unitPriceGross: 95,
              taxRate: 0,
            },
          ],
          adjustments: [
            {
              scope: 'order',
              kind: 'discount',
              label: 'Launch courtesy',
              amountNet: 45,
              amountGross: 45,
              currencyCode: 'USD',
              position: 0,
            },
            {
              scope: 'order',
              kind: 'shipping',
              label: 'Express air',
              amountNet: 24.9,
              amountGross: 24.9,
              currencyCode: 'USD',
              position: 1,
            },
          ],
        },
      })
      expect(created.status(), 'POST /api/sales/orders should succeed').toBe(201)
      orderId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Created order ID')

      const detailRes = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=1`, { token })
      expect(detailRes.status()).toBe(200)
      const detailItem = ((await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(detailRes))?.items ?? [])[0]
      expect(detailItem?.subtotalNetAmount).toBe(549.9)
      expect(detailItem?.grandTotalNetAmount).toBe(549.9)
      expect(detailItem?.lineSubtotalNet).toEqual({ amount: '570', currencyCode: 'USD' })
      expect(detailItem?.lineSubtotalGross).toEqual({ amount: '570', currencyCode: 'USD' })

      await login(page, 'admin')
      await page.request.get(`/api/auth/locale?locale=en&redirect=/backend/sales/orders/${orderId}`, { maxRedirects: 0 })
      await page.goto(`/backend/sales/orders/${orderId}`)
      const expected = {
        subtotalNet: '$570.00',
        subtotalGross: '$570.00',
        grandTotalNet: '$549.90',
        grandTotalGross: '$549.90',
      }
      await expandTotalsAndAssert(page, expected)

      await page.reload()
      await expandTotalsAndAssert(page, expected)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('order with clamped discount followed by shipping keeps exact line subtotal after refresh', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const orderNumber = `QA-5494-CLAMP-${randomUUID().slice(0, 8)}`
    let orderId: string | null = null

    try {
      const created = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        retryTransport: false,
        data: {
          orderNumber,
          currencyCode: 'USD',
          lines: [
            {
              name: 'QA Clamped Item',
              currencyCode: 'USD',
              quantity: 1,
              unitPriceNet: 100,
              unitPriceGross: 100,
              taxRate: 0,
            },
          ],
          adjustments: [
            {
              scope: 'order',
              kind: 'discount',
              label: 'Oversized promo',
              amountNet: 150,
              amountGross: 150,
              currencyCode: 'USD',
              position: 0,
            },
            {
              scope: 'order',
              kind: 'shipping',
              label: 'Flat shipping',
              amountNet: 10,
              amountGross: 10,
              currencyCode: 'USD',
              position: 1,
            },
          ],
        },
      })
      expect(created.status(), 'POST /api/sales/orders should succeed').toBe(201)
      orderId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Created order ID')

      const detailRes = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=1`, { token })
      expect(detailRes.status()).toBe(200)
      const detailItem = ((await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(detailRes))?.items ?? [])[0]
      expect(detailItem?.grandTotalNetAmount).toBe(10)
      expect(detailItem?.lineSubtotalNet).toEqual({ amount: '100', currencyCode: 'USD' })
      expect(detailItem?.lineSubtotalGross).toEqual({ amount: '100', currencyCode: 'USD' })

      await login(page, 'admin')
      await page.request.get(`/api/auth/locale?locale=en&redirect=/backend/sales/orders/${orderId}`, { maxRedirects: 0 })
      await page.goto(`/backend/sales/orders/${orderId}`)
      const expected = {
        subtotalNet: '$100.00',
        subtotalGross: '$100.00',
        grandTotalNet: '$10.00',
        grandTotalGross: '$10.00',
      }
      await expandTotalsAndAssert(page, expected)

      await page.reload()
      await expandTotalsAndAssert(page, expected)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('external totals order preserves caller-supplied subtotal instead of summing lines', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const orderNumber = `QA-5494-EXT-${randomUUID().slice(0, 8)}`
    let orderId: string | null = null

    try {
      const created = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        retryTransport: false,
        data: {
          orderNumber,
          currencyCode: 'USD',
          totalsMode: 'external',
          subtotalNetAmount: 88.5,
          subtotalGrossAmount: 108.86,
          discountTotalAmount: 5,
          taxTotalAmount: 20.36,
          grandTotalNetAmount: 83.5,
          grandTotalGrossAmount: 103.86,
          lines: [
            {
              name: 'QA External Line',
              currencyCode: 'USD',
              quantity: 1,
              unitPriceNet: 100,
              unitPriceGross: 123,
              taxRate: 23,
              taxAmount: 23,
              totalNetAmount: 100,
              totalGrossAmount: 123,
            },
          ],
        },
      })
      expect(created.status(), 'POST /api/sales/orders external should succeed').toBe(201)
      orderId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Created external order ID')

      const detailRes = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=1`, { token })
      expect(detailRes.status()).toBe(200)
      const detailItem = ((await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(detailRes))?.items ?? [])[0]
      expect(detailItem?.totalsMode).toBe('external')
      expect(detailItem?.lineSubtotalNet).toBeUndefined()
      expect(detailItem?.lineSubtotalGross).toBeUndefined()

      await login(page, 'admin')
      await page.request.get(`/api/auth/locale?locale=en&redirect=/backend/sales/orders/${orderId}`, { maxRedirects: 0 })
      await page.goto(`/backend/sales/orders/${orderId}`)
      const expected = {
        subtotalNet: '$88.50',
        subtotalGross: '$108.86',
        grandTotalNet: '$83.50',
        grandTotalGross: '$103.86',
      }
      await expandTotalsAndAssert(page, expected)

      await page.reload()
      await expandTotalsAndAssert(page, expected)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('quote with >4 decimal currency keeps full line subtotal precision alongside an order discount', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const quoteNumber = `QA-5494-PREC-${randomUUID().slice(0, 8)}`
    const currency = await createCustomCurrency(request, token, 8)
    let quoteId: string | null = null

    try {
      const created = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        retryTransport: false,
        data: {
          quoteNumber,
          currencyCode: currency.code,
          lines: [
            {
              name: 'QA Precision Quote Line',
              currencyCode: currency.code,
              quantity: 3,
              unitPriceNet: '0.00012345',
              unitPriceGross: '0.00012345',
              taxRate: 0,
            },
          ],
          adjustments: [
            {
              scope: 'order',
              kind: 'discount',
              label: 'Micro discount',
              amountNet: '0.00010000',
              amountGross: '0.00010000',
              currencyCode: currency.code,
              position: 0,
            },
          ],
        },
      })
      expect(created.status(), 'POST /api/sales/quotes should succeed').toBe(201)
      quoteId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Created quote ID')

      const detailRes = await apiRequest(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(quoteId)}&page=1&pageSize=1`, { token })
      expect(detailRes.status()).toBe(200)
      const detailItem = ((await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(detailRes))?.items ?? [])[0]
      expect(detailItem?.lineSubtotalNet).toEqual({ amount: '0.00037035', currencyCode: currency.code })
      expect(detailItem?.lineSubtotalGross).toEqual({ amount: '0.00037035', currencyCode: currency.code })

      await login(page, 'admin')
      await page.request.get(`/api/auth/locale?locale=en&redirect=/backend/sales/quotes/${quoteId}`, { maxRedirects: 0 })
      await page.goto(`/backend/sales/quotes/${quoteId}`)
      const expected = {
        subtotalNet: `${currency.code} 0.00037035`,
        subtotalGross: `${currency.code} 0.00037035`,
        grandTotalNet: `${currency.code} 0.00027035`,
        grandTotalGross: `${currency.code} 0.00027035`,
      }
      await expandTotalsAndAssert(page, expected)

      await page.reload()
      await expandTotalsAndAssert(page, expected)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteCurrenciesEntityIfExists(request, token, currencyPath, currency.id)
    }
  })
})
