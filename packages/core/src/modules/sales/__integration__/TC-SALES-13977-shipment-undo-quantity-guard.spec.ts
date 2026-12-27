import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  canManageSalesOrders,
  createOrderLineFixture,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  expectOperation,
  redoByLogId,
  redoOk,
  skipIfUndoTestsDisabled,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['audit_logs'] }

/**
 * TC-SALES-13977: Regression tests for shipment over-shipping via undo/redo
 * and parallel shipment updates (security issue #13977).
 *
 * Covers:
 *  (a) Ship full qty -> control over-ship refused (400) -> delete -> ship full
 *      qty again -> undo deletion refused (409), total shipped stays 10.
 *  (b) Parallel PUT /api/sales/shipments raising two shipments of 2 to 8 on a
 *      line of 10 never exceeds ordered qty across repeated rounds; sequential
 *      control rejects the second update with 400.
 *  (c) Create redo and update undo capacity checks reject with 409 when other
 *      active shipments already occupy the line's quantity.
 *  (d) Normal shipment create/update/delete/undo/redo controls pass when
 *      remaining quantity is available.
 */

type ShipmentItemRow = { orderLineId?: string; quantity?: number | string }
type ShipmentRow = { id?: string; status?: string | null; items?: ShipmentItemRow[]; itemsSnapshot?: ShipmentItemRow[]; items_snapshot?: ShipmentItemRow[] }

async function sumShippedQuantity(
  request: APIRequestContext,
  token: string,
  orderId: string,
  orderLineId: string,
): Promise<number> {
  const res = await apiRequest(
    request,
    'GET',
    `/api/sales/shipments?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=100`,
    { token },
  )
  expect(res.status(), 'GET /api/sales/shipments should return 200').toBe(200)
  const body = await readJsonSafe<{ items?: ShipmentRow[] }>(res)
  const shipments = Array.isArray(body?.items) ? body.items : []
  let total = 0
  for (const shipment of shipments) {
    const normalizedStatus = typeof shipment.status === 'string' ? shipment.status.trim().toLowerCase() : null
    if (normalizedStatus === 'canceled' || normalizedStatus === 'cancelled') continue
    const rows = Array.isArray(shipment.items) && shipment.items.length
      ? shipment.items
      : Array.isArray(shipment.itemsSnapshot) && shipment.itemsSnapshot.length
        ? shipment.itemsSnapshot
        : (Array.isArray(shipment.items_snapshot) ? shipment.items_snapshot : [])
    for (const item of rows) {
      if (item.orderLineId === orderLineId) {
        total += Number(item.quantity ?? 0)
      }
    }
  }
  return total
}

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

test.describe.serial('TC-SALES-13977 shipment undo/redo and parallel update quantity guard', () => {
  test('(a) refuses delete undo after remaining quantity is consumed by a replacement shipment', async ({ request }) => {
    skipIfUndoTestsDisabled()
    test.slow()
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant')

    let orderId: string | null = null
    try {
      const fixture = await createOrderWithLine(request, token, 10, 'TC-SALES-13977-delete-undo')
      orderId = fixture.orderId
      const { orderLineId } = fixture

      // 1. Ship full qty 10 as A -> 201
      const createA = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token,
        data: { orderId, items: [{ orderLineId, quantity: 10 }] },
      })
      expect(createA.status(), 'ship 10 as A should be 201').toBe(201)
      const shipmentAId = ((await readJsonSafe<{ id?: string }>(createA))?.id) as string
      expect(shipmentAId).toBeTruthy()

      // Control: shipping 10 more must fail with 400
      const overShip = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token,
        data: { orderId, items: [{ orderLineId, quantity: 10 }] },
      })
      expect(overShip.status(), 'control over-ship should be 400').toBe(400)

      // 2. Delete A -> 200
      const deleteA = await apiRequest(
        request,
        'DELETE',
        `/api/sales/shipments?id=${encodeURIComponent(shipmentAId)}&orderId=${encodeURIComponent(orderId)}`,
        { token },
      )
      expect(deleteA.status(), 'delete A should be 200').toBe(200)
      const deleteOp = expectOperation(deleteA, 'sales.shipments.delete')

      // Ship full qty 10 as B -> 201
      const createB = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token,
        data: { orderId, items: [{ orderLineId, quantity: 10 }] },
      })
      expect(createB.status(), 'ship 10 as B should be 201').toBe(201)

      // 3. Undo deletion of A -> refused (409), total shipped stays 10
      const undoDeleteRes = await undoByToken(request, token, deleteOp.undoToken)
      expect(undoDeleteRes.status(), 'undoing deletion of A must be refused with 409').toBe(409)
      expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(10)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('(b) parallel shipment updates never exceed ordered quantity and sequential control rejects the second', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant')

    const orderIds: string[] = []
    try {
      // Sequential control: two shipments of 2, raise A to 8 (200), then B to 8 (400).
      {
        const { orderId, orderLineId } = await createOrderWithLine(request, token, 10, 'TC-SALES-13977-seq-ctrl')
        orderIds.push(orderId)
        const resA = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 2 }] },
        })
        const resB = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 2 }] },
        })
        expect(resA.status()).toBe(201)
        expect(resB.status()).toBe(201)
        const idA = ((await readJsonSafe<{ id?: string }>(resA))?.id) as string
        const idB = ((await readJsonSafe<{ id?: string }>(resB))?.id) as string

        const updA = await apiRequest(request, 'PUT', '/api/sales/shipments', {
          token,
          data: { id: idA, orderId, items: [{ orderLineId, quantity: 8 }] },
        })
        expect(updA.status(), 'first sequential update to 8 should be 200').toBe(200)

        const updB = await apiRequest(request, 'PUT', '/api/sales/shipments', {
          token,
          data: { id: idB, orderId, items: [{ orderLineId, quantity: 8 }] },
        })
        expect(updB.status(), 'second sequential update to 8 should be 400').toBe(400)
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(10)
      }

      // Parallel race: 5 rounds of concurrent PUTs raising two shipments from 2 to 8 on a line of 10.
      for (let round = 0; round < 5; round += 1) {
        const { orderId, orderLineId } = await createOrderWithLine(request, token, 10, `TC-SALES-13977-race-${round}`)
        orderIds.push(orderId)

        const resA = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 2 }] },
        })
        const resB = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 2 }] },
        })
        expect(resA.status()).toBe(201)
        expect(resB.status()).toBe(201)
        const idA = ((await readJsonSafe<{ id?: string }>(resA))?.id) as string
        const idB = ((await readJsonSafe<{ id?: string }>(resB))?.id) as string

        const [updA, updB] = await Promise.all([
          apiRequest(request, 'PUT', '/api/sales/shipments', {
            token,
            data: { id: idA, orderId, items: [{ orderLineId, quantity: 8 }] },
          }),
          apiRequest(request, 'PUT', '/api/sales/shipments', {
            token,
            data: { id: idB, orderId, items: [{ orderLineId, quantity: 8 }] },
          }),
        ])

        const statuses = [updA.status(), updB.status()].sort((a, b) => a - b)
        expect(statuses, `round ${round}: exactly one parallel update must succeed and one fail with 400`).toEqual([200, 400])
        expect(
          await sumShippedQuantity(request, token, orderId, orderLineId),
          `round ${round}: total shipped must not exceed 10`,
        ).toBe(10)
      }
    } finally {
      for (const orderId of orderIds) {
        await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      }
    }
  })

  test('(c) & (d) enforces capacity on create redo and update undo while allowing valid undo/redo controls', async ({ request }) => {
    skipIfUndoTestsDisabled()
    test.slow()
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant')

    const orderIds: string[] = []
    try {
      // (c1) Create redo capacity check
      {
        const { orderId, orderLineId } = await createOrderWithLine(request, token, 10, 'TC-SALES-13977-create-redo')
        orderIds.push(orderId)

        const createA = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 10 }] },
        })
        expect(createA.status()).toBe(201)
        const createAOp = expectOperation(createA, 'sales.shipments.create')

        // Undo create A -> shipped drops to 0
        await undoOk(request, token, createAOp.undoToken, 'undo create A')
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(0)

        // Ship 10 as replacement B -> shipped is now 10
        const createB = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 10 }] },
        })
        expect(createB.status()).toBe(201)

        // Redo create A must be refused with 409 because B already shipped 10
        const redoARes = await redoByLogId(request, token, createAOp.logId)
        expect(redoARes.status(), 'create redo exceeding capacity must be refused with 409').toBe(409)
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(10)
      }

      // (c2) Update undo capacity check
      {
        const { orderId, orderLineId } = await createOrderWithLine(request, token, 10, 'TC-SALES-13977-update-undo')
        orderIds.push(orderId)

        const createA = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 10 }] },
        })
        expect(createA.status()).toBe(201)
        const idA = ((await readJsonSafe<{ id?: string }>(createA))?.id) as string

        // Reduce A from 10 down to 2
        const reduceA = await apiRequest(request, 'PUT', '/api/sales/shipments', {
          token,
          data: { id: idA, orderId, items: [{ orderLineId, quantity: 2 }] },
        })
        expect(reduceA.status()).toBe(200)
        const reduceOp = expectOperation(reduceA, 'sales.shipments.update')

        // Ship remaining 8 as B
        const createB = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 8 }] },
        })
        expect(createB.status()).toBe(201)

        // Undoing A's reduction (2 -> 10) would make 10 + 8 = 18 > 10 -> refused (409)
        const undoReduceRes = await undoByToken(request, token, reduceOp.undoToken)
        expect(undoReduceRes.status(), 'update undo exceeding capacity must be refused with 409').toBe(409)
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(10)
      }

      // (d) Normal controls: create -> undo -> redo, update -> undo, delete -> undo all succeed when capacity allows
      {
        const { orderId, orderLineId } = await createOrderWithLine(request, token, 10, 'TC-SALES-13977-controls')
        orderIds.push(orderId)

        const createRes = await apiRequest(request, 'POST', '/api/sales/shipments', {
          token,
          data: { orderId, items: [{ orderLineId, quantity: 6 }] },
        })
        expect(createRes.status()).toBe(201)
        const shipmentId = ((await readJsonSafe<{ id?: string }>(createRes))?.id) as string
        const createOp = expectOperation(createRes, 'control create')

        // Undo create then redo create
        await undoOk(request, token, createOp.undoToken, 'control undo create')
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(0)
        await redoOk(request, token, createOp.logId, 'control redo create')
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(6)

        // Update 6 -> 4 then undo back to 6
        const updateRes = await apiRequest(request, 'PUT', '/api/sales/shipments', {
          token,
          data: { id: shipmentId, orderId, items: [{ orderLineId, quantity: 4 }] },
        })
        expect(updateRes.status()).toBe(200)
        const updateOp = expectOperation(updateRes, 'control update')
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(4)

        await undoOk(request, token, updateOp.undoToken, 'control undo update')
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(6)

        // Delete then undo delete
        const deleteRes = await apiRequest(
          request,
          'DELETE',
          `/api/sales/shipments?id=${encodeURIComponent(shipmentId)}&orderId=${encodeURIComponent(orderId)}`,
          { token },
        )
        expect(deleteRes.status()).toBe(200)
        const deleteOp = expectOperation(deleteRes, 'control delete')
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(0)

        await undoOk(request, token, deleteOp.undoToken, 'control undo delete')
        expect(await sumShippedQuantity(request, token, orderId, orderLineId)).toBe(6)
      }
    } finally {
      for (const orderId of orderIds) {
        await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      }
    }
  })
})
