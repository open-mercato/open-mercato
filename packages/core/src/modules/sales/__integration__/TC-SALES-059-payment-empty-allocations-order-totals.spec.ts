import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-SALES-059: updating a payment with `allocations: []` keeps it in the order totals.
 *
 * Create seeds a default allocation when no allocations are sent; update must do the
 * same for an explicit empty list, otherwise the payment drops out of the order's
 * paid/outstanding totals as soon as another payment on the order is allocated.
 */

type JsonRecord = Record<string, unknown>

const ORDER_TOTAL = 100

async function createPayment(request: APIRequestContext, token: string, orderId: string, amount: number) {
  const response = await apiRequest(request, 'POST', '/api/sales/payments', {
    token,
    data: { orderId, amount, currencyCode: 'USD' },
  })
  expect(response.status(), 'create payment').toBe(201)
  return expectId((await readJsonSafe<JsonRecord>(response))?.id, 'payment id')
}

async function readOrderTotals(request: APIRequestContext, token: string, orderId: string) {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<JsonRecord>(response)
  const item = (Array.isArray(body?.items) ? body.items[0] : null) as JsonRecord | null
  expect(item, 'order readable').toBeTruthy()
  return { paid: Number(item?.paidTotalAmount), outstanding: Number(item?.outstandingAmount) }
}

test.describe('TC-SALES-059: payment update with empty allocations keeps order totals', () => {
  test('a payment updated with allocations: [] still counts toward its order paid total', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const paymentIds: string[] = []
    let orderId: string | null = null
    try {
      const orderResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: {
          currencyCode: 'USD',
          lines: [
            { currencyCode: 'USD', quantity: 1, name: 'TC-SALES-059 line', unitPriceNet: ORDER_TOTAL, unitPriceGross: ORDER_TOTAL },
          ],
        },
      })
      expect(orderResponse.status(), 'create order').toBe(201)
      orderId = expectId((await readJsonSafe<JsonRecord>(orderResponse))?.id, 'order id')

      paymentIds.push(await createPayment(request, token, orderId, 25))
      const paymentId = await createPayment(request, token, orderId, 40)
      paymentIds.push(paymentId)
      expect((await readOrderTotals(request, token, orderId)).paid).toBeCloseTo(65, 2)

      const updateResponse = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token,
        data: { id: paymentId, amount: 70, allocations: [] },
      })
      expect(updateResponse.status(), 'update payment').toBe(200)

      const totals = await readOrderTotals(request, token, orderId)
      expect(totals.paid).toBeCloseTo(95, 2)
      expect(totals.outstanding).toBeCloseTo(5, 2)
    } finally {
      for (const id of paymentIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/sales/payments', id)
      }
      await deleteGeneralEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
})
