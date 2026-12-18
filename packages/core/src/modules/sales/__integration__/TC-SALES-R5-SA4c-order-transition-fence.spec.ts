/**
 * TC-SALES-R5-SA4c: the order transition fence on PUT /api/sales/orders
 *
 * - a draft order created with suppressStaffNotification is confirmed once through the fence;
 *   the same fenced confirm again answers 409 order_status_conflict with the current status
 * - a fenced cancel answers 200; repeating it answers 409 with currentStatus canceled
 * - expectedStatusEntryId alone is not an edit (400 update_payload_empty); a quote refuses it (400)
 * - an unfenced cancel behaves as before
 *
 * Fixtures: orders and the quote are created through the API and removed in `finally`.
 */
import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales'] }

type JsonRecord = Record<string, unknown>
type Statuses = { draft: string; confirmed: string; canceled: string }

async function resolveStatuses(request: APIRequestContext, token: string): Promise<Statuses> {
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?pageSize=100', { token })
  expect(response.status()).toBe(200)
  const items = (await readJsonSafe<{ items?: Array<{ id?: string; value?: string }> }>(response))?.items ?? []
  const find = (...values: string[]) => items.find((item) => values.includes(item.value ?? ''))?.id
  return {
    draft: expectId(find('draft'), 'draft status entry'),
    confirmed: expectId(find('confirmed'), 'confirmed status entry'),
    canceled: expectId(find('canceled', 'cancelled'), 'canceled status entry'),
  }
}

async function postDocument(request: APIRequestContext, token: string, kind: 'orders' | 'quotes', extra: JsonRecord = {}) {
  const response = await apiRequest(request, 'POST', `/api/sales/${kind}`, {
    token,
    data: {
      currencyCode: 'USD',
      lines: [{ currencyCode: 'USD', quantity: 1, name: `qa-sa4c-${randomUUID()}`, unitPriceNet: 100, unitPriceGross: 100 }],
      ...extra,
    },
  })
  return { status: response.status(), body: await readJsonSafe<JsonRecord>(response) }
}

async function putDocument(request: APIRequestContext, token: string, kind: 'orders' | 'quotes', data: JsonRecord) {
  const response = await apiRequest(request, 'PUT', `/api/sales/${kind}`, { token, data })
  return { status: response.status(), body: await readJsonSafe<JsonRecord>(response) }
}

async function readOrderStatus(request: APIRequestContext, token: string, id: string): Promise<unknown> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(id)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<JsonRecord>(response)
  const items = Array.isArray(body?.items) ? (body.items as JsonRecord[]) : []
  return items.find((item) => item.id === id)?.status ?? null
}

test.describe('TC-SALES-R5-SA4c: order transition fence', () => {
  test('a fenced confirm moves a suppressed draft once and answers 409 the second time', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const statuses = await resolveStatuses(request, token)
    let orderId: string | null = null
    try {
      const created = await postDocument(request, token, 'orders', { statusEntryId: statuses.draft, suppressStaffNotification: true })
      expect(created.status).toBe(201)
      orderId = expectId(created.body?.id, 'order id')

      const fencedConfirm = { id: orderId, statusEntryId: statuses.confirmed, expectedStatusEntryId: statuses.draft }
      const first = await putDocument(request, token, 'orders', fencedConfirm)
      expect(first.status, 'fenced confirm').toBe(200)
      expect(await readOrderStatus(request, token, orderId)).toBe('confirmed')

      const second = await putDocument(request, token, 'orders', fencedConfirm)
      expect(second.status).toBe(409)
      expect(second.body).toMatchObject({
        code: 'order_status_conflict',
        currentStatus: 'confirmed',
        currentStatusEntryId: statuses.confirmed,
      })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('a fenced cancel answers 200 and its repeat answers 409 canceled', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const statuses = await resolveStatuses(request, token)
    let orderId: string | null = null
    try {
      const created = await postDocument(request, token, 'orders', { statusEntryId: statuses.draft })
      expect(created.status).toBe(201)
      orderId = expectId(created.body?.id, 'order id')

      const fencedCancel = { id: orderId, statusEntryId: statuses.canceled, expectedStatusEntryId: statuses.draft }
      const first = await putDocument(request, token, 'orders', fencedCancel)
      expect(first.status, 'fenced cancel').toBe(200)
      expect(await readOrderStatus(request, token, orderId)).toBe('canceled')

      const repeat = await putDocument(request, token, 'orders', fencedCancel)
      expect(repeat.status).toBe(409)
      expect(repeat.body).toMatchObject({ code: 'order_status_conflict', currentStatus: 'canceled' })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('expectedStatusEntryId alone is not an edit and a quote refuses it', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const statuses = await resolveStatuses(request, token)
    let orderId: string | null = null
    let quoteId: string | null = null
    try {
      const order = await postDocument(request, token, 'orders', { statusEntryId: statuses.draft })
      expect(order.status).toBe(201)
      orderId = expectId(order.body?.id, 'order id')
      const alone = await putDocument(request, token, 'orders', { id: orderId, expectedStatusEntryId: statuses.draft })
      expect(alone.status).toBe(400)
      expect(JSON.stringify(alone.body)).toContain('update_payload_empty')

      const quote = await postDocument(request, token, 'quotes')
      expect(quote.status).toBe(201)
      quoteId = expectId(quote.body?.id, 'quote id')
      const fencedQuote = await putDocument(request, token, 'quotes', {
        id: quoteId,
        comments: 'qa-sa4c',
        expectedStatusEntryId: statuses.draft,
      })
      expect(fencedQuote.status).toBe(400)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('an unfenced cancel behaves as before', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const statuses = await resolveStatuses(request, token)
    let orderId: string | null = null
    try {
      const created = await postDocument(request, token, 'orders', { statusEntryId: statuses.confirmed })
      expect(created.status).toBe(201)
      orderId = expectId(created.body?.id, 'order id')

      const cancel = await putDocument(request, token, 'orders', { id: orderId, statusEntryId: statuses.canceled })
      expect(cancel.status).toBe(200)
      const again = await putDocument(request, token, 'orders', { id: orderId, statusEntryId: statuses.canceled })
      expect(again.status).toBe(200)
      expect(await readOrderStatus(request, token, orderId)).toBe('canceled')
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
})
