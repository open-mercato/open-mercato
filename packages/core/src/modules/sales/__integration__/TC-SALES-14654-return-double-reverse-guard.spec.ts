import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  canManageSalesOrders,
  createOrderLineFixture,
  createSalesOrderFixture,
  createShipmentFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  expectOperation,
  skipIfUndoTestsDisabled,
  undoByToken,
} from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = {
  dependsOnModules: ['sales', 'audit_logs'],
}

/**
 * TC-SALES-14654: A sales return must never be reversed twice (security issue #14654).
 *
 * Covers:
 *  (a) Sequential delete by another organization user followed by create-undo by the
 *      creator is refused with 404; `returned_quantity` and order totals stay intact
 *      and returning more units than remain returnable is refused with 400.
 *  (b) Parallel `DELETE /api/sales/returns` requests for the same return allow exactly
 *      one 200 and reject the remaining contenders with 404; `returned_quantity` is
 *      decremented once and over-returning is refused with 400.
 *  (c) Positive control: normal create-undo of an existing return succeeds with 200,
 *      decrements `returned_quantity` once, and rejects a repeat undo with 400.
 */

type OrderReturnState = {
  returnedQuantity: number
  returnIds: string[]
  returnLineCount: number
  returnAdjustmentCount: number
  grandTotalGross: number
}

async function createShippedOrder(
  request: APIRequestContext,
  token: string,
  quantity: number,
  unitPrice: number,
  label: string,
  onOrderCreated: (orderId: string) => void,
): Promise<{ orderId: string; orderLineId: string }> {
  const orderId = await createSalesOrderFixture(request, token, 'USD')
  onOrderCreated(orderId)
  const orderLineId = await createOrderLineFixture(request, token, orderId, {
    quantity,
    name: `${label} ${Date.now()}`,
    unitPriceNet: unitPrice,
    unitPriceGross: unitPrice,
  })
  await createShipmentFixture(request, token, orderId, [{ orderLineId, quantity }])
  return { orderId, orderLineId }
}

async function deleteOrderWithReturnsIfExists(
  request: APIRequestContext,
  token: string,
  orderId: string | null,
): Promise<void> {
  if (!orderId) return
  try {
    const returnsResponse = await apiRequest(
      request,
      'GET',
      `/api/sales/returns?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=100`,
      { token },
    )
    if (returnsResponse.ok()) {
      const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(returnsResponse)
      const items = Array.isArray(body?.items) ? body.items : []
      for (const item of items) {
        if (typeof item.id !== 'string' || !item.id) continue
        await apiRequest(request, 'DELETE', '/api/sales/returns', {
          token,
          data: { id: item.id, orderId },
        }).catch(() => undefined)
      }
    }
  } catch {
    // Best-effort cleanup of child returns before deleting the parent order
  }
  await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
}

async function createReturn(
  request: APIRequestContext,
  token: string,
  orderId: string,
  orderLineId: string,
  quantity: number,
  reason: string,
): Promise<{ returnId: string; response: APIResponse }> {
  const response = await apiRequest(request, 'POST', '/api/sales/returns', {
    token,
    data: { orderId, reason, lines: [{ orderLineId, quantity }] },
  })
  expect(response.status(), `POST /api/sales/returns (${reason}) should be 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(typeof body?.id, 'POST /api/sales/returns response should include id').toBe('string')
  return { returnId: body!.id as string, response }
}

async function readOrderReturnState(orderId: string, orderLineId: string): Promise<OrderReturnState> {
  return withClient(async (client) => {
    const line = await client.query<{ returned_quantity: string }>(
      'select returned_quantity from sales_order_lines where id = $1',
      [orderLineId],
    )
    const returns = await client.query<{ id: string }>(
      'select id from sales_returns where order_id = $1 and deleted_at is null order by created_at',
      [orderId],
    )
    const returnLines = await client.query<{ count: string }>(
      'select count(*)::text as count from sales_return_lines where order_line_id = $1 and deleted_at is null',
      [orderLineId],
    )
    const adjustments = await client.query<{ count: string }>(
      "select count(*)::text as count from sales_order_adjustments where order_id = $1 and kind = 'return' and deleted_at is null",
      [orderId],
    )
    const order = await client.query<{ grand_total_gross_amount: string }>(
      'select grand_total_gross_amount from sales_orders where id = $1',
      [orderId],
    )
    return {
      returnedQuantity: Number(line.rows[0]?.returned_quantity),
      returnIds: returns.rows.map((row) => row.id),
      returnLineCount: Number(returnLines.rows[0]?.count),
      returnAdjustmentCount: Number(adjustments.rows[0]?.count),
      grandTotalGross: Number(order.rows[0]?.grand_total_gross_amount),
    }
  })
}

test.describe('TC-SALES-14654: sales return cannot be reversed twice', () => {
  test('refuses create-undo with 404 after another user deletes the return and blocks over-return', async ({
    request,
  }) => {
    skipIfUndoTestsDisabled()
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, adminToken)), 'sales.orders.manage not granted on this tenant')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const password = `Pass14654!${suffix}`

    let roleId: string | null = null
    let employeeAId: string | null = null
    let employeeBId: string | null = null
    let orderId: string | null = null

    try {
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-14654-returns-${suffix}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'sales.orders.view',
          'sales.orders.manage',
          'sales.shipments.manage',
          'sales.returns.view',
          'sales.returns.create',
          'sales.returns.manage',
          'audit_logs.undo_self',
        ],
      })

      const emailA = `qa-14654-a-${suffix}@example.test`
      const emailB = `qa-14654-b-${suffix}@example.test`
      employeeAId = await createUserFixture(request, superadminToken, {
        email: emailA,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
        name: `QA 14654 Employee A ${suffix}`,
      })
      employeeBId = await createUserFixture(request, superadminToken, {
        email: emailB,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
        name: `QA 14654 Employee B ${suffix}`,
      })

      const tokenA = await getAuthToken(request, emailA, password)
      const tokenB = await getAuthToken(request, emailB, password)

      // 1. Order with 1 line of 5 units @ 500 (total 2500), all 5 shipped
      const fixture = await createShippedOrder(
        request,
        tokenA,
        5,
        500,
        `TC-SALES-14654-seq-${suffix}`,
        (createdOrderId) => {
          orderId = createdOrderId
        },
      )
      const createdOrderId = fixture.orderId
      orderId = createdOrderId
      const { orderLineId } = fixture

      // 2. Employee A creates return R1 (2 units) and keeps its undo token
      const r1 = await createReturn(request, tokenA, createdOrderId, orderLineId, 2, `R1-${suffix}`)
      const r1CreateOp = expectOperation(r1.response, 'sales.returns.create R1')

      // 3. Employee A creates return R2 (3 units) -> line shows 5 returned
      const r2 = await createReturn(request, tokenA, createdOrderId, orderLineId, 3, `R2-${suffix}`)
      const stateAfterBoth = await readOrderReturnState(createdOrderId, orderLineId)
      expect(stateAfterBoth.returnedQuantity).toBe(5)
      expect(stateAfterBoth.returnIds).toEqual([r1.returnId, r2.returnId])

      // 4. Employee B deletes R1 -> 200; line shows 3 returned, grand total 1000
      const deleteR1 = await apiRequest(request, 'DELETE', '/api/sales/returns', {
        token: tokenB,
        data: { id: r1.returnId, orderId: createdOrderId },
      })
      expect(deleteR1.status(), 'Employee B DELETE R1 should return 200').toBe(200)
      const stateAfterDelete = await readOrderReturnState(createdOrderId, orderLineId)
      expect(stateAfterDelete.returnedQuantity).toBe(3)
      expect(stateAfterDelete.returnIds).toEqual([r2.returnId])
      expect(stateAfterDelete.returnLineCount).toBe(1)
      expect(stateAfterDelete.returnAdjustmentCount).toBe(1)
      expect(stateAfterDelete.grandTotalGross).toBe(1000)

      // 5. Employee A tries to undo R1's create -> MUST be refused with 404
      const undoR1 = await undoByToken(request, tokenA, r1CreateOp.undoToken)
      expect(undoR1.status(), 'Undoing already-deleted return R1 must return 404').toBe(404)

      // State must remain unchanged after the refused undo
      const stateAfterRefusedUndo = await readOrderReturnState(createdOrderId, orderLineId)
      expect(stateAfterRefusedUndo).toEqual(stateAfterDelete)

      // 6. Trying to return 4 more units must be refused with 400 (only 2 remain)
      const overReturn = await apiRequest(request, 'POST', '/api/sales/returns', {
        token: tokenA,
        data: { orderId: createdOrderId, reason: `over-return-${suffix}`, lines: [{ orderLineId, quantity: 4 }] },
      })
      expect(overReturn.status(), 'Over-return of 4 units when 3 are returned out of 5 must return 400').toBe(400)

      // Positive control: returning the remaining 2 units succeeds
      await createReturn(request, tokenA, createdOrderId, orderLineId, 2, `R3-${suffix}`)
      const finalState = await readOrderReturnState(createdOrderId, orderLineId)
      expect(finalState.returnedQuantity).toBe(5)
    } finally {
      await deleteOrderWithReturnsIfExists(request, adminToken, orderId)
      await deleteUserIfExists(request, superadminToken, employeeAId)
      await deleteUserIfExists(request, superadminToken, employeeBId)
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
  })

  test('parallel DELETE requests for the same return succeed at most once and never double-reverse', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, adminToken)), 'sales.orders.manage not granted on this tenant')
    const suffix = randomUUID().slice(0, 8)
    let orderId: string | null = null

    try {
      const fixture = await createShippedOrder(
        request,
        adminToken,
        5,
        500,
        `TC-SALES-14654-par-${suffix}`,
        (createdOrderId) => {
          orderId = createdOrderId
        },
      )
      const createdOrderId = fixture.orderId
      orderId = createdOrderId
      const { orderLineId } = fixture

      const r1 = await createReturn(request, adminToken, createdOrderId, orderLineId, 2, `R1-par-${suffix}`)
      const r2 = await createReturn(request, adminToken, createdOrderId, orderLineId, 3, `R2-par-${suffix}`)

      const beforeDelete = await readOrderReturnState(createdOrderId, orderLineId)
      expect(beforeDelete.returnedQuantity).toBe(5)

      // Fire 4 concurrent DELETE requests for R1
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          apiRequest(request, 'DELETE', '/api/sales/returns', {
            token: adminToken,
            data: { id: r1.returnId, orderId: createdOrderId },
            retryTransport: false,
          }),
        ),
      )

      const statuses = responses.map((res) => res.status()).sort((a, b) => a - b)
      expect(statuses, 'Exactly one parallel DELETE should succeed with 200 and three should fail with 404').toEqual([
        200, 404, 404, 404,
      ])

      const afterDelete = await readOrderReturnState(createdOrderId, orderLineId)
      expect(afterDelete.returnedQuantity).toBe(3)
      expect(afterDelete.returnIds).toEqual([r2.returnId])
      expect(afterDelete.returnLineCount).toBe(1)
      expect(afterDelete.returnAdjustmentCount).toBe(1)
      expect(afterDelete.grandTotalGross).toBe(1000)

      // Over-return of 4 units must be refused with 400
      const overReturn = await apiRequest(request, 'POST', '/api/sales/returns', {
        token: adminToken,
        data: { orderId: createdOrderId, reason: `over-return-par-${suffix}`, lines: [{ orderLineId, quantity: 4 }] },
      })
      expect(overReturn.status(), 'Over-return after parallel delete must return 400').toBe(400)

      // Positive control: returning the remaining 2 units succeeds
      await createReturn(request, adminToken, createdOrderId, orderLineId, 2, `R3-par-${suffix}`)
      const finalState = await readOrderReturnState(createdOrderId, orderLineId)
      expect(finalState.returnedQuantity).toBe(5)
    } finally {
      await deleteOrderWithReturnsIfExists(request, adminToken, orderId)
    }
  })

  test('normal create-undo reverses an existing return once and rejects a second undo', async ({ request }) => {
    skipIfUndoTestsDisabled()
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, adminToken)), 'sales.orders.manage not granted on this tenant')
    const suffix = randomUUID().slice(0, 8)
    let orderId: string | null = null

    try {
      const fixture = await createShippedOrder(
        request,
        adminToken,
        5,
        500,
        `TC-SALES-14654-ctl-${suffix}`,
        (createdOrderId) => {
          orderId = createdOrderId
        },
      )
      const createdOrderId = fixture.orderId
      orderId = createdOrderId
      const { orderLineId } = fixture

      const r1 = await createReturn(request, adminToken, createdOrderId, orderLineId, 2, `R1-ctl-${suffix}`)
      const r2 = await createReturn(request, adminToken, createdOrderId, orderLineId, 3, `R2-ctl-${suffix}`)
      const r2CreateOp = expectOperation(r2.response, 'sales.returns.create R2')

      const firstUndo = await undoByToken(request, adminToken, r2CreateOp.undoToken)
      expect(firstUndo.status(), 'First undo of existing return R2 should return 200').toBe(200)

      const stateAfterUndo = await readOrderReturnState(createdOrderId, orderLineId)
      expect(stateAfterUndo.returnedQuantity).toBe(2)
      expect(stateAfterUndo.returnIds).toEqual([r1.returnId])
      expect(stateAfterUndo.grandTotalGross).toBe(1500)

      const secondUndo = await undoByToken(request, adminToken, r2CreateOp.undoToken)
      expect(secondUndo.status(), 'Second undo with the same token should return 400').toBe(400)
      expect((await readOrderReturnState(createdOrderId, orderLineId)).returnedQuantity).toBe(2)
    } finally {
      await deleteOrderWithReturnsIfExists(request, adminToken, orderId)
    }
  })
})
