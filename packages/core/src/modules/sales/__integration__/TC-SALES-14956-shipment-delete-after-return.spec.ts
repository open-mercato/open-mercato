import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  canManageSalesOrders,
  createOrderLineFixture,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'

/**
 * TC-SALES-14956: a shipment whose units were returned must not be deletable,
 * otherwise the order line ends up with 0 shipped / 10 returned and the same
 * units can be shipped again.
 *
 * Covers:
 *  (a) ship 10 -> return 10 -> delete the shipment is refused (400) and the
 *      shipment stays in place; a second shipment of 10 is still refused.
 *  (b) control: deleting a shipment without returns keeps working.
 *  (c) control: deleting a shipment while another shipment still covers the
 *      returned units keeps working.
 */

type ShipmentRow = { id?: string }

async function createOrderWithLine(
  request: APIRequestContext,
  token: string,
  quantity: number,
  label: string,
): Promise<{ orderId: string; orderLineId: string }> {
  const orderId = await createSalesOrderFixture(request, token, 'USD')
  const orderLineId = await createOrderLineFixture(request, token, orderId, {
    quantity,
    name: `${label} ${Date.now()}`,
    unitPriceNet: 10,
    unitPriceGross: 10,
  })
  return { orderId, orderLineId }
}

async function createShipment(
  request: APIRequestContext,
  token: string,
  orderId: string,
  orderLineId: string,
  quantity: number,
): Promise<string> {
  const res = await apiRequest(request, 'POST', '/api/sales/shipments', {
    token,
    data: { orderId, items: [{ orderLineId, quantity }] },
  })
  expect(res.status(), `ship ${quantity} should be 201`).toBe(201)
  const shipmentId = (await readJsonSafe<{ id?: string }>(res))?.id
  expect(shipmentId).toBeTruthy()
  return shipmentId as string
}

async function createReturn(
  request: APIRequestContext,
  token: string,
  orderId: string,
  orderLineId: string,
  quantity: number,
): Promise<string> {
  const res = await apiRequest(request, 'POST', '/api/sales/returns', {
    token,
    data: { orderId, reason: `TC-SALES-14956 ${Date.now()}`, lines: [{ orderLineId, quantity }] },
  })
  expect(res.status(), `return ${quantity} should be 201`).toBe(201)
  const returnId = (await readJsonSafe<{ id?: string }>(res))?.id
  expect(returnId).toBeTruthy()
  return returnId as string
}

function deleteShipment(request: APIRequestContext, token: string, orderId: string, shipmentId: string) {
  return apiRequest(
    request,
    'DELETE',
    `/api/sales/shipments?id=${encodeURIComponent(shipmentId)}&orderId=${encodeURIComponent(orderId)}`,
    { token },
  )
}

async function listShipmentIds(request: APIRequestContext, token: string, orderId: string): Promise<string[]> {
  const res = await apiRequest(
    request,
    'GET',
    `/api/sales/shipments?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=100`,
    { token },
  )
  expect(res.status(), 'GET /api/sales/shipments should return 200').toBe(200)
  const body = await readJsonSafe<{ items?: ShipmentRow[] }>(res)
  return (Array.isArray(body?.items) ? body.items : []).map((row) => row.id).filter((id): id is string => Boolean(id))
}

async function cleanupOrder(
  request: APIRequestContext,
  token: string,
  orderId: string | null,
  returnIds: string[],
): Promise<void> {
  if (!orderId) return
  for (const returnId of returnIds) {
    await apiRequest(request, 'DELETE', '/api/sales/returns', { token, data: { id: returnId, orderId } }).catch(() => undefined)
  }
  await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
}

test.describe.serial('TC-SALES-14956 shipment delete after return', () => {
  test('(a) refuses to delete a shipment whose units were returned', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant')

    let orderId: string | null = null
    const returnIds: string[] = []
    try {
      const fixture = await createOrderWithLine(request, token, 10, 'TC-SALES-14956-refused')
      orderId = fixture.orderId
      const shipmentId = await createShipment(request, token, orderId, fixture.orderLineId, 10)
      returnIds.push(await createReturn(request, token, orderId, fixture.orderLineId, 10))

      const deleteRes = await deleteShipment(request, token, orderId, shipmentId)
      expect(deleteRes.status(), 'deleting a returned shipment must be refused with 400').toBe(400)
      expect(await listShipmentIds(request, token, orderId)).toContain(shipmentId)

      const reship = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token,
        data: { orderId, items: [{ orderLineId: fixture.orderLineId, quantity: 10 }] },
      })
      expect(reship.status(), 'shipping the returned units again must stay refused').toBe(400)
    } finally {
      await cleanupOrder(request, token, orderId, returnIds)
    }
  })

  test('(b) deletes a shipment when the line has no returns', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant')

    let orderId: string | null = null
    try {
      const fixture = await createOrderWithLine(request, token, 10, 'TC-SALES-14956-no-return')
      orderId = fixture.orderId
      const shipmentId = await createShipment(request, token, orderId, fixture.orderLineId, 10)

      const deleteRes = await deleteShipment(request, token, orderId, shipmentId)
      expect(deleteRes.status(), 'deleting a shipment without returns should be 200').toBe(200)
      expect(await listShipmentIds(request, token, orderId)).not.toContain(shipmentId)
    } finally {
      await cleanupOrder(request, token, orderId, [])
    }
  })

  test('(c) deletes a shipment while another shipment still covers the returned units', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant')

    let orderId: string | null = null
    const returnIds: string[] = []
    try {
      const fixture = await createOrderWithLine(request, token, 10, 'TC-SALES-14956-covered')
      orderId = fixture.orderId
      const firstShipmentId = await createShipment(request, token, orderId, fixture.orderLineId, 5)
      const secondShipmentId = await createShipment(request, token, orderId, fixture.orderLineId, 5)
      returnIds.push(await createReturn(request, token, orderId, fixture.orderLineId, 5))

      const deleteRes = await deleteShipment(request, token, orderId, firstShipmentId)
      expect(deleteRes.status(), 'deleting a shipment still covered by another should be 200').toBe(200)
      const remaining = await listShipmentIds(request, token, orderId)
      expect(remaining).not.toContain(firstShipmentId)
      expect(remaining).toContain(secondShipmentId)

      const lastDelete = await deleteShipment(request, token, orderId, secondShipmentId)
      expect(lastDelete.status(), 'deleting the last shipment covering the return must be refused').toBe(400)
    } finally {
      await cleanupOrder(request, token, orderId, returnIds)
    }
  })
})
