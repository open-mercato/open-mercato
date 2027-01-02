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

type Scope = ReturnType<typeof getTokenScope>

async function confirmOrder(request: APIRequestContext, token: string, orderId: string): Promise<void> {
  const statuses = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(statuses.ok(), `Failed GET /api/sales/order-statuses: ${statuses.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; value?: string }> }>(statuses)
  const statusEntryId = expectId(body?.items?.find((item) => item.value === 'confirmed')?.id, 'Missing order status confirmed')
  const response = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } })
  expect(response.ok(), `Failed to confirm order: ${response.status()}`).toBeTruthy()
  await drainIntegrationQueue('events')
}

async function assignWarehouse(
  request: APIRequestContext,
  token: string,
  scope: Scope,
  orderId: string,
  warehouseId: string,
): Promise<void> {
  const response = await apiRequest(request, 'PUT', `/api/wms/sales-orders/${orderId}/warehouse-assignment`, {
    token,
    data: { ...scope, warehouseId },
  })
  expect(response.ok(), `Failed PUT warehouse-assignment: ${response.status()}`).toBeTruthy()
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
    activeQuantity: active.reduce((sum, reservation) => sum + toNumber(reservation.quantity), 0),
    quantityReserved: toNumber(balance?.quantity_reserved),
  }
}

/**
 * TC-WMS-046: re-running the reservation for an order moved to another warehouse holds the
 * stock in the new warehouse and releases the hold left in the old one.
 */
test.describe('TC-WMS-046: order holds follow a warehouse reassignment', () => {
  test('re-run reservation moves the hold to the newly assigned warehouse', async ({ request }) => {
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
    let orderId: string | null = null
    let variantId: string | null = null
    const warehouseIds: string[] = []
    const locationIds: string[] = []
    const stockedBins: Array<{ warehouseId: string; locationId: string }> = []

    try {
      productId = await createProductFixture(request, adminToken, { title: `QA reassign ${stamp}`, sku: `QA-WMS-046-${stamp}` })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `QA reassign variant ${stamp}`,
        sku: `QA-WMS-046-V-${stamp}`,
        isDefault: true,
      })
      for (const suffix of ['OLD', 'NEW']) {
        const warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
          ...scope,
          name: `QA reassign ${suffix} ${stamp}`,
          code: `QA-046-${suffix}-${stamp}`,
          isActive: true,
          timezone: 'UTC',
        })
        warehouseIds.push(warehouseId)
        const locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
          ...scope,
          warehouseId,
          code: `QA-046-${suffix}-BIN-${stamp}`,
          type: 'bin',
          isActive: true,
        })
        locationIds.push(locationId)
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
        stockedBins.push({ warehouseId, locationId })
      }
      const [oldWarehouseId, newWarehouseId] = warehouseIds

      orderId = await createSalesOrderFixture(request, adminToken)
      await createOrderLineFixture(request, adminToken, orderId, { productId, productVariantId: variantId, quantity: 2 })
      await assignWarehouse(request, adminToken, scope, orderId, oldWarehouseId)
      await confirmOrder(request, adminToken, orderId)
      expect(await readHolds(request, adminToken, oldWarehouseId, variantId, orderId)).toEqual({
        activeQuantity: 2,
        quantityReserved: 2,
      })

      await assignWarehouse(request, adminToken, scope, orderId, newWarehouseId)
      const rerun = await apiRequest(request, 'POST', `/api/wms/sales-orders/${orderId}/re-run-reservation`, {
        token: adminToken,
        data: scope,
      })
      expect(rerun.ok(), `Failed POST re-run-reservation: ${rerun.status()}`).toBeTruthy()
      await drainIntegrationQueue('events')

      expect(await readHolds(request, adminToken, newWarehouseId, variantId, orderId)).toEqual({
        activeQuantity: 2,
        quantityReserved: 2,
      })
      expect(await readHolds(request, adminToken, oldWarehouseId, variantId, orderId)).toEqual({
        activeQuantity: 0,
        quantityReserved: 0,
      })
    } finally {
      if (orderId) {
        await apiRequest(request, 'DELETE', `/api/wms/sales-orders/${orderId}/warehouse-assignment`, {
          token: adminToken,
          data: scope,
        }).catch(() => undefined)
      }
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await drainIntegrationQueue('events').catch(() => undefined)
      for (const bin of stockedBins) {
        await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
          token: adminToken,
          data: {
            ...scope,
            ...bin,
            catalogVariantId: variantId,
            delta: -10,
            reason: 'TC-WMS-046 cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          },
        }).catch(() => undefined)
      }
      for (const locationId of locationIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      }
      for (const warehouseId of warehouseIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      }
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
      await restoreToggle()
    }
  })
})
