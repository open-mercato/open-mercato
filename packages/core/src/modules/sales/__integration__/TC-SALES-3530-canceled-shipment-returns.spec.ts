import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  canManageSalesOrders,
  createOrderLineFixture,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'

/**
 * TC-SALES-3530: Canceled and undispatched shipments must not count toward
 * returnable or fulfilled quantity, while only canceled shipments release
 * remaining shippable quantity and the shipped-line edit freeze.
 */

type JsonMap = Record<string, unknown>

const REQUIRED_STATUSES = ['pending', 'packed', 'shipped', 'in_transit', 'delivered', 'canceled'] as const
type ShipmentStatusValue = (typeof REQUIRED_STATUSES)[number]

function listItems(payload: unknown): JsonMap[] {
  if (!payload || typeof payload !== 'object') return []
  const items = (payload as JsonMap).items
  return Array.isArray(items)
    ? items.filter((item): item is JsonMap => !!item && typeof item === 'object' && !Array.isArray(item))
    : []
}

async function resolveShipmentStatuses(
  request: APIRequestContext,
  token: string,
): Promise<{ statusIds: Record<ShipmentStatusValue, string>; createdIds: string[] }> {
  const response = await apiRequest(request, 'GET', '/api/sales/shipment-statuses?page=1&pageSize=100', { token })
  expect(response.ok(), `GET /api/sales/shipment-statuses failed: ${response.status()}`).toBeTruthy()
  const existing = listItems(await readJsonSafe(response))
  const byValue = new Map<string, string>()
  for (const row of existing) {
    if (typeof row.value === 'string' && typeof row.id === 'string') {
      byValue.set(row.value.trim().toLowerCase(), row.id)
    }
  }
  const statusIds = {} as Record<ShipmentStatusValue, string>
  const createdIds: string[] = []
  for (const value of REQUIRED_STATUSES) {
    const found = byValue.get(value)
    if (found) {
      statusIds[value] = found
      continue
    }
    const createRes = await apiRequest(request, 'POST', '/api/sales/shipment-statuses', {
      token,
      data: { value, label: value },
    })
    expect(createRes.ok(), `POST /api/sales/shipment-statuses (${value}) failed: ${createRes.status()}`).toBeTruthy()
    const body = await readJsonSafe<JsonMap>(createRes)
    const id = typeof body?.id === 'string' ? body.id : null
    expect(id, `Created shipment status ${value} should return id`).toBeTruthy()
    statusIds[value] = id as string
    createdIds.push(id as string)
  }
  return { statusIds, createdIds }
}

async function createShipmentWithStatus(
  request: APIRequestContext,
  token: string,
  orderId: string,
  orderLineId: string,
  quantity: number,
  statusEntryId: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/shipments', {
    token,
    data: {
      orderId,
      statusEntryId,
      items: [{ orderLineId, quantity }],
    },
  })
  const text = await response.text()
  expect(response.status(), `POST /api/sales/shipments should be 201: ${text}`).toBe(201)
  const id = (JSON.parse(text) as JsonMap).id
  expect(typeof id === 'string' && id.length > 0).toBeTruthy()
  return id as string
}

async function updateShipmentStatus(
  request: APIRequestContext,
  token: string,
  orderId: string,
  shipmentId: string,
  statusEntryId: string,
): Promise<APIResponse> {
  return apiRequest(request, 'PUT', '/api/sales/shipments', {
    token,
    data: { id: shipmentId, orderId, statusEntryId },
  })
}

async function readFulfilledQuantity(orderLineId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ fulfilled_quantity: string }>(
      'select fulfilled_quantity from sales_order_lines where id = $1',
      [orderLineId],
    )
    return Number(result.rows[0]?.fulfilled_quantity ?? '0')
  })
}

test.describe('TC-SALES-3530 canceled and undispatched shipment status guards', () => {
  test('excludes canceled, pending, and packed from returns/fulfilled while releasing shippable qty and line freeze only on canceled', async ({ request, page, baseURL }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant')

    let orderId: string | null = null
    let createdStatusIds: string[] = []
    const lineName = `TC-SALES-3530 item ${Date.now()}`

    try {
      const resolved = await resolveShipmentStatuses(request, token)
      createdStatusIds = resolved.createdIds
      const { statusIds } = resolved

      orderId = await createSalesOrderFixture(request, token, 'USD')
      const orderLineId = await createOrderLineFixture(request, token, orderId, {
        quantity: 10,
        name: lineName,
        unitPriceNet: 25,
        unitPriceGross: 25,
      })

      // 1. Create a shipment for 4, then cancel it.
      const canceledShipmentId = await createShipmentWithStatus(
        request,
        token,
        orderId,
        orderLineId,
        4,
        statusIds.pending,
      )
      expect(await readFulfilledQuantity(orderLineId)).toBe(0)

      // While pending: return is rejected, lowering line qty below 4 is 409, and shipping 7 more is 400.
      const pendingReturnRes = await apiRequest(request, 'POST', '/api/sales/returns', {
        token,
        data: { orderId, lines: [{ orderLineId, quantity: 1 }] },
      })
      expect(pendingReturnRes.status(), 'pending shipment must not be returnable').toBe(400)

      const pendingEditRes = await apiRequest(request, 'PUT', '/api/sales/order-lines', {
        token,
        data: { id: orderLineId, orderId, currencyCode: 'USD', quantity: 3 },
      })
      expect(pendingEditRes.status(), 'pending shipment must keep line freeze').toBe(409)

      const pendingOverShipRes = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token,
        data: { orderId, statusEntryId: statusIds.shipped, items: [{ orderLineId, quantity: 7 }] },
      })
      expect(pendingOverShipRes.status(), 'pending shipment must still reserve remaining shippable qty').toBe(400)

      // Transition to packed: still unreturnable and unfulfilled, still freezes line.
      const packedRes = await updateShipmentStatus(request, token, orderId, canceledShipmentId, statusIds.packed)
      expect(packedRes.status()).toBe(200)
      expect(await readFulfilledQuantity(orderLineId)).toBe(0)
      const packedReturnRes = await apiRequest(request, 'POST', '/api/sales/returns', {
        token,
        data: { orderId, lines: [{ orderLineId, quantity: 1 }] },
      })
      expect(packedReturnRes.status(), 'packed shipment must not be returnable').toBe(400)

      // Cancel the shipment: returnable=0, fulfilled=0, line edit allowed, shippable qty released.
      const cancelRes = await updateShipmentStatus(request, token, orderId, canceledShipmentId, statusIds.canceled)
      expect(cancelRes.status()).toBe(200)
      expect(await readFulfilledQuantity(orderLineId)).toBe(0)

      const canceledReturnRes = await apiRequest(request, 'POST', '/api/sales/returns', {
        token,
        data: { orderId, lines: [{ orderLineId, quantity: 4 }] },
      })
      expect(canceledReturnRes.status(), 'canceled shipment must not be returnable').toBe(400)

      // Verify Return dialog UI shows no items available while only the canceled shipment exists.
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.goto(`/backend/sales/orders/${encodeURIComponent(orderId)}`, { waitUntil: 'domcontentloaded' })
      const returnsTab = page.locator('button[data-tab-id="returns"]')
      await expect(returnsTab).toBeVisible()
      await returnsTab.click()
      await page.getByRole('button', { name: 'Create return' }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.getByText('No items available to return.')).toBeVisible()
      await dialog.getByRole('button', { name: 'Cancel' }).click()

      // Lowering line quantity to 5 succeeds after cancellation, then raise back to 10.
      const editAfterCancel = await apiRequest(request, 'PUT', '/api/sales/order-lines', {
        token,
        data: { id: orderLineId, orderId, currencyCode: 'USD', quantity: 5 },
      })
      expect(editAfterCancel.status(), 'canceled shipment must release line freeze').toBe(200)
      const restoreQtyRes = await apiRequest(request, 'PUT', '/api/sales/order-lines', {
        token,
        data: { id: orderLineId, orderId, currencyCode: 'USD', quantity: 10 },
      })
      expect(restoreQtyRes.status()).toBe(200)

      // 2. Mix dispatched (shipped=2, in_transit=1, delivered=2 => 5) with pending=2 (and existing canceled=4).
      await createShipmentWithStatus(request, token, orderId, orderLineId, 2, statusIds.shipped)
      await createShipmentWithStatus(request, token, orderId, orderLineId, 1, statusIds.in_transit)
      await createShipmentWithStatus(request, token, orderId, orderLineId, 2, statusIds.delivered)
      await createShipmentWithStatus(request, token, orderId, orderLineId, 2, statusIds.pending)

      expect(await readFulfilledQuantity(orderLineId)).toBe(5)

      // Editing notes while keeping the shipment canceled succeeds even when echoing items beyond remaining capacity.
      const editCanceledNotesRes = await apiRequest(request, 'PUT', '/api/sales/shipments', {
        token,
        data: {
          id: canceledShipmentId,
          orderId,
          notes: 'Canceled due to damaged carton',
          items: [{ orderLineId, quantity: 4 }],
        },
      })
      expect(editCanceledNotesRes.status(), 'editing a canceled shipment with echoed items must succeed').toBe(200)
      expect(await readFulfilledQuantity(orderLineId)).toBe(5)

      // Reactivating the canceled shipment (qty 4) would exceed remaining capacity (10 - 7 active = 3).
      const reactivateRes = await updateShipmentStatus(request, token, orderId, canceledShipmentId, statusIds.shipped)
      expect(reactivateRes.status(), 'reactivating canceled shipment beyond remaining qty must fail').toBe(400)

      // Return qty 6 exceeds dispatched qty 5 -> 400.
      const overReturnRes = await apiRequest(request, 'POST', '/api/sales/returns', {
        token,
        data: { orderId, lines: [{ orderLineId, quantity: 6 }] },
      })
      expect(overReturnRes.status()).toBe(400)

      // Return dialog UI shows Available: 5 (dispatched only: 2 + 1 + 2).
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator('button[data-tab-id="returns"]')).toBeVisible()
      await page.locator('button[data-tab-id="returns"]').click()
      await page.getByRole('button', { name: 'Create return' }).click()
      await expect(page.getByRole('dialog').getByText('Available: 5')).toBeVisible()
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()

      // Return qty 5 succeeds -> 201.
      const validReturnRes = await apiRequest(request, 'POST', '/api/sales/returns', {
        token,
        data: { orderId, lines: [{ orderLineId, quantity: 5 }] },
      })
      expect(validReturnRes.status()).toBe(201)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      for (const id of createdStatusIds) {
        await deleteSalesEntityIfExists(request, token, '/api/sales/shipment-statuses', id)
      }
    }
  })
})
