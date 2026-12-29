import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createOrderLineFixture,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  expectOperation,
  skipIfUndoTestsDisabled,
  undoByToken,
} from '@open-mercato/core/helpers/integration/undoHarness'
import {
  createCrudFixture,
  ensureBooleanFeatureToggle,
  ensureRoleFeatures,
  fetchBalance,
  fetchReservations,
  postAction,
  toNumber,
} from '../../wms/__integration__/helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'sales', 'wms'],
}

type OrderStatusValue = 'draft' | 'confirmed' | 'canceled' | 'on_hold'

type SalesOrderListResponse = {
  items?: Array<{ id?: string; status?: string | null }>
}

async function setOrderStatus(
  request: APIRequestContext,
  token: string,
  orderId: string,
  value: OrderStatusValue,
): Promise<void> {
  const statuses = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(statuses.ok(), `Failed GET /api/sales/order-statuses: ${statuses.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; value?: string }> }>(statuses)
  const statusEntryId = expectId(body?.items?.find((item) => item.value === value)?.id, `Missing order status ${value}`)
  const response = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } })
  expect(response.ok(), `Failed to set order status ${value}: ${response.status()}`).toBeTruthy()
  await drainIntegrationQueue('events')
}

async function readOrderStatus(request: APIRequestContext, token: string, orderId: string): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })
  expect(response.ok(), `Failed GET /api/sales/orders: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<SalesOrderListResponse>(response)
  return body?.items?.find((item) => item.id === orderId)?.status ?? null
}

async function readHolds(
  request: APIRequestContext,
  token: string,
  warehouseId: string,
  variantId: string,
  orderId: string,
) {
  const reservations = await fetchReservations(request, token, { warehouseId, sourceType: 'order', sourceId: orderId })
  const active = reservations.filter((reservation) => reservation.status === 'active')
  const balance = await fetchBalance(request, token, warehouseId, variantId)
  return {
    rows: reservations.length,
    activeRows: active.length,
    activeQuantity: active.reduce((sum, reservation) => sum + toNumber(reservation.quantity), 0),
    releasedRows: reservations.filter((reservation) => reservation.status === 'released').length,
    quantityReserved: toNumber(balance?.quantity_reserved),
  }
}

/**
 * TC-WMS-045: an order's stock holds follow its status across delete, revival and the
 * undo of a delete (availability spec §4.4 "Order lifecycle inverses", step WS1).
 */
test.describe('TC-WMS-045: order delete releases stock holds, revival and delete-undo hold them again', () => {
  test('releases on delete, holds again on revival and on undo, and never holds for a draft that held nothing', async ({ request }) => {
    skipIfUndoTestsDisabled()
    test.setTimeout(120_000)

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 8)

    const restoreToggle = await ensureBooleanFeatureToggle(
      request,
      superadminToken,
      'wms_integration_sales_order_inventory',
      'Sales Order Inventory Reservation',
      'Allows WMS to reserve and release inventory from sales order lifecycle events.',
      'wms',
    )
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.manage_reservations',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let orderId: string | null = null
    let draftOrderId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, { title: `QA hold lifecycle ${stamp}`, sku: `QA-WMS-045-${stamp}` })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `QA hold lifecycle variant ${stamp}`,
        sku: `QA-WMS-045-V-${stamp}`,
        isDefault: true,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scope,
        name: `QA hold lifecycle warehouse ${stamp}`,
        code: `QA-045-${stamp}`,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scope,
        warehouseId,
        code: `QA-045-BIN-${stamp}`,
        type: 'bin',
        isActive: true,
      })
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        ...scope,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        quantity: 10,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      orderId = await createSalesOrderFixture(request, adminToken)
      await createOrderLineFixture(request, adminToken, orderId, { productId, productVariantId: variantId, quantity: 3 })
      const holds = () => readHolds(request, adminToken, warehouseId!, variantId, orderId!)

      await setOrderStatus(request, adminToken, orderId, 'confirmed')
      expect(await holds()).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 3 })

      await setOrderStatus(request, adminToken, orderId, 'canceled')
      expect(await holds()).toMatchObject({ activeRows: 0, activeQuantity: 0, quantityReserved: 0 })

      await setOrderStatus(request, adminToken, orderId, 'on_hold')
      expect(await holds()).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 3 })

      await setOrderStatus(request, adminToken, orderId, 'confirmed')
      expect(await holds()).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 3 })

      const deleteResponse = await apiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, {
        token: adminToken,
      })
      expect(deleteResponse.ok(), `Failed DELETE /api/sales/orders: ${deleteResponse.status()}`).toBeTruthy()
      const operation = expectOperation(deleteResponse, 'sales order deletion')
      await drainIntegrationQueue('events')
      expect(await holds()).toMatchObject({ activeRows: 0, activeQuantity: 0, quantityReserved: 0 })

      const undo = await undoByToken(request, adminToken, operation.undoToken)
      expect(undo.status(), 'Undo of the sales order deletion should succeed').toBe(200)
      await drainIntegrationQueue('events')
      expect(await readOrderStatus(request, adminToken, orderId)).toBe('confirmed')
      expect(await holds()).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 3 })

      draftOrderId = await createSalesOrderFixture(request, adminToken)
      await createOrderLineFixture(request, adminToken, draftOrderId, { productId, productVariantId: variantId, quantity: 2 })
      await setOrderStatus(request, adminToken, draftOrderId, 'canceled')
      await setOrderStatus(request, adminToken, draftOrderId, 'draft')
      expect(await readHolds(request, adminToken, warehouseId, variantId, draftOrderId)).toMatchObject({
        rows: 0,
        quantityReserved: 3,
      })
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', draftOrderId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await drainIntegrationQueue('events').catch(() => undefined)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
      await restoreToggle()
    }
  })
})
