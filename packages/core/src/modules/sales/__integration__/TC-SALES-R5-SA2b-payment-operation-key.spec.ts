import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

type JsonRecord = Record<string, unknown>

async function createOrder(request: APIRequestContext, token: string, marker: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/orders', {
    token,
    data: {
      currencyCode: 'USD',
      lines: [{ currencyCode: 'USD', quantity: 1, name: marker, unitPriceNet: 100, unitPriceGross: 100 }],
    },
  })
  expect(response.status(), 'create order').toBe(201)
  return expectId((await readJsonSafe<JsonRecord>(response))?.id, 'order id')
}

async function postPayment(request: APIRequestContext, token: string, data: JsonRecord) {
  const response = await apiRequest(request, 'POST', '/api/sales/payments', { token, data })
  return { status: response.status(), body: await readJsonSafe<JsonRecord>(response) }
}

async function listPayments(request: APIRequestContext, token: string, orderId: string): Promise<JsonRecord[]> {
  const response = await apiRequest(request, 'GET', `/api/sales/payments?orderId=${encodeURIComponent(orderId)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<JsonRecord>(response)
  return Array.isArray(body?.items) ? (body.items as JsonRecord[]) : []
}

async function paidTotal(request: APIRequestContext, token: string, orderId: string): Promise<number> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<JsonRecord>(response)
  const item = (Array.isArray(body?.items) ? body.items[0] : null) as JsonRecord | null
  return Number(item?.paidTotalAmount)
}

test.describe('TC-SALES-R5-SA2b: opt-in payment operation key', () => {
  test('without operationKey, two payments with one paymentReference are both created', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa2b-${randomUUID()}`
    let orderId: string | null = null
    const paymentIds: string[] = []
    try {
      orderId = await createOrder(request, token, marker)
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const created = await postPayment(request, token, { orderId, amount: 20, currencyCode: 'USD', paymentReference: marker })
        expect(created.status).toBe(201)
        expect(created.body).not.toHaveProperty('duplicate')
        paymentIds.push(expectId(created.body?.id, 'payment id'))
      }
      expect(new Set(paymentIds).size).toBe(2)
      const references = (await listPayments(request, token, orderId)).map((payment) => payment.payment_reference)
      expect(references).toEqual([marker, marker])
      expect(await paidTotal(request, token, orderId)).toBeCloseTo(40, 2)
    } finally {
      for (const id of paymentIds) await deleteGeneralEntityIfExists(request, token, '/api/sales/payments', id)
      await deleteGeneralEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('a repeated operationKey returns the recorded payment with duplicate: true and counts it once', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa2b-${randomUUID()}`
    const operationKey = `checkout:${randomUUID()}:payment`
    let orderId: string | null = null
    let paymentId: string | null = null
    try {
      orderId = await createOrder(request, token, marker)
      const first = await postPayment(request, token, { orderId, amount: 30, currencyCode: 'USD', paymentReference: marker, operationKey })
      expect(first.status).toBe(201)
      expect(first.body).not.toHaveProperty('duplicate')
      paymentId = expectId(first.body?.id, 'payment id')

      const replay = await postPayment(request, token, { orderId, amount: '30.00', currencyCode: 'USD', paymentReference: marker, operationKey })
      expect(replay.status).toBe(201)
      expect(replay.body).toMatchObject({ id: paymentId, duplicate: true, orderTotals: null })

      expect((await listPayments(request, token, orderId)).map((payment) => payment.id)).toEqual([paymentId])
      expect(await paidTotal(request, token, orderId)).toBeCloseTo(30, 2)

      const conflict = await postPayment(request, token, { orderId, amount: 31, currencyCode: 'USD', operationKey })
      expect(conflict.status).toBe(409)
      expect(conflict.body).toMatchObject({ code: 'payment_operation_key_conflict' })
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/sales/payments', paymentId)
      await deleteGeneralEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('PUT with operationKey leaves the key unchanged', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa2b-${randomUUID()}`
    const operationKey = `checkout:${randomUUID()}:payment`
    let orderId: string | null = null
    let paymentId: string | null = null
    try {
      orderId = await createOrder(request, token, marker)
      const created = await postPayment(request, token, { orderId, amount: 15, currencyCode: 'USD', operationKey })
      expect(created.status).toBe(201)
      paymentId = expectId(created.body?.id, 'payment id')

      const update = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token,
        data: { id: paymentId, paymentReference: `${marker}-edited`, operationKey: `checkout:${randomUUID()}:payment` },
      })
      expect(update.status(), 'update payment').toBe(200)
      expect((await listPayments(request, token, orderId)).map((payment) => payment.payment_reference)).toEqual([`${marker}-edited`])

      const replay = await postPayment(request, token, { orderId, amount: 15, currencyCode: 'USD', operationKey })
      expect(replay.status).toBe(201)
      expect(replay.body).toMatchObject({ id: paymentId, duplicate: true })
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/sales/payments', paymentId)
      await deleteGeneralEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
})
