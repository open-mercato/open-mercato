import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture } from '@open-mercato/core/helpers/integration/salesFixtures'

type JsonRecord = Record<string, unknown>

async function readPayment(request: APIRequestContext, token: string, orderId: string, paymentId: string) {
  const response = await apiRequest(request, 'GET', `/api/sales/payments?orderId=${encodeURIComponent(orderId)}`, { token })
  expect(response.status(), 'list payments').toBe(200)
  const body = await readJsonSafe<{ items?: JsonRecord[] }>(response)
  const payment = (body?.items ?? []).find((item) => item.id === paymentId)
  expect(payment, 'payment should stay on its order').toBeTruthy()
  return payment as JsonRecord
}

test.describe('TC-SALES-15228: a payment keeps the currency of its order', () => {
  test('every payment write compares its currency with the stored order', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const orderIds: string[] = []
    let paymentId: string | null = null
    try {
      const usdOrderId = await createSalesOrderFixture(request, token, 'USD')
      orderIds.push(usdOrderId)
      const eurOrderId = await createSalesOrderFixture(request, token, 'EUR')
      orderIds.push(eurOrderId)

      const created = await apiRequest(request, 'POST', '/api/sales/payments', {
        token,
        data: { orderId: usdOrderId, amount: 10, currencyCode: 'USD' },
      })
      expect(created.status(), 'create payment').toBe(201)
      paymentId = expectId((await readJsonSafe<JsonRecord>(created))?.id, 'payment id')

      const refusals: Array<[string, JsonRecord]> = [
        ['another currency without the order', { currencyCode: 'EUR' }],
        ['another currency with the order', { orderId: usdOrderId, currencyCode: 'EUR' }],
        ['another order without the currency', { orderId: eurOrderId }],
      ]
      for (const [label, data] of refusals) {
        const refused = await apiRequest(request, 'PUT', '/api/sales/payments', { token, data: { id: paymentId, ...data } })
        expect(refused.status(), label).toBe(400)
      }
      expect((await readPayment(request, token, usdOrderId, paymentId)).currency_code).toBe('USD')

      const updated = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token,
        data: { id: paymentId, amount: 15, currencyCode: 'USD' },
      })
      expect(updated.status(), 'same currency').toBe(200)
      const payment = await readPayment(request, token, usdOrderId, paymentId)
      expect(Number(payment.amount)).toBeCloseTo(15, 2)
      expect(payment.currency_code).toBe('USD')

      const orderCurrency = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token,
        data: { id: usdOrderId, currencyCode: 'EUR' },
      })
      expect(orderCurrency.status(), 'an order with payments keeps its currency').toBe(400)
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/sales/payments', paymentId)
      for (const orderId of orderIds) await deleteGeneralEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
})
