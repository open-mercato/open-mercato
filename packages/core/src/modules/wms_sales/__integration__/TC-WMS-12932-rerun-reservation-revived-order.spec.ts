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
  fetchReservations,
  postAction,
  toNumber,
} from '../../wms/__integration__/helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'sales', 'wms'],
}

async function setOrderStatus(
  request: APIRequestContext,
  token: string,
  orderId: string,
  value: 'confirmed' | 'canceled' | 'on_hold' | 'fulfilled',
): Promise<void> {
  const statuses = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(statuses.ok(), `Failed GET /api/sales/order-statuses: ${statuses.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; value?: string }> }>(statuses)
  const statusEntryId = expectId(body?.items?.find((item) => item.value === value)?.id, `Missing order status ${value}`)
  const response = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } })
  expect(response.ok(), `Failed to set order status ${value}: ${response.status()}`).toBeTruthy()
  await drainIntegrationQueue('events')
}

/**
 * TC-WMS-12932: re-running the reservation of a revived order that is not confirmed tops its
 * hold up to the line demand (availability spec §4.4 RL-25) instead of answering ok with nothing held.
 */
test.describe('TC-WMS-12932: re-run reservation tops up a revived on_hold order', () => {
  test('holds the stock that arrived after the revive when staff re-run the reservation', async ({ request }) => {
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

    try {
      productId = await createProductFixture(request, adminToken, { title: `QA re-run ${stamp}`, sku: `QA-WMS-12932-${stamp}` })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `QA re-run variant ${stamp}`,
        sku: `QA-WMS-12932-V-${stamp}`,
        isDefault: true,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scope,
        name: `QA re-run warehouse ${stamp}`,
        code: `QA-12932-${stamp}`,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scope,
        warehouseId,
        code: `QA-12932-BIN-${stamp}`,
        type: 'bin',
        isActive: true,
      })
      const receive = (quantity: number) =>
        postAction(request, adminToken, '/api/wms/inventory/receive', {
          ...scope,
          warehouseId,
          locationId,
          catalogVariantId: variantId,
          quantity,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        })
      await receive(1)

      orderId = await createSalesOrderFixture(request, adminToken)
      await createOrderLineFixture(request, adminToken, orderId, { productId, productVariantId: variantId, quantity: 3 })
      const heldQuantity = async () => {
        const rows = await fetchReservations(request, adminToken, { warehouseId: warehouseId!, sourceType: 'order', sourceId: orderId! })
        return rows
          .filter((reservation) => reservation.status === 'active')
          .reduce((sum, reservation) => sum + toNumber(reservation.quantity), 0)
      }

      await setOrderStatus(request, adminToken, orderId, 'confirmed')
      expect(await heldQuantity()).toBe(1)
      await setOrderStatus(request, adminToken, orderId, 'canceled')
      expect(await heldQuantity()).toBe(0)
      await setOrderStatus(request, adminToken, orderId, 'on_hold')
      expect(await heldQuantity()).toBe(1)

      await receive(2)
      await drainIntegrationQueue('events')
      expect(await heldQuantity()).toBe(1)

      const rerun = await apiRequest(
        request,
        'POST',
        `/api/wms/sales-orders/${encodeURIComponent(orderId)}/re-run-reservation`,
        { token: adminToken, data: { organizationId: scope.organizationId, tenantId: scope.tenantId } },
      )
      expect(rerun.status(), 'Re-run reservation should succeed').toBe(200)
      expect(await heldQuantity()).toBe(3)
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await drainIntegrationQueue('events').catch(() => undefined)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
      await restoreToggle()
    }
  })

  test('does not raise the hold of an order revived to fulfilled with an empty fulfillment_status', async ({ request }) => {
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

    try {
      productId = await createProductFixture(request, adminToken, { title: `QA re-run fulfilled ${stamp}`, sku: `QA-WMS-12932-F-${stamp}` })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `QA re-run fulfilled variant ${stamp}`,
        sku: `QA-WMS-12932-FV-${stamp}`,
        isDefault: true,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scope,
        name: `QA re-run fulfilled warehouse ${stamp}`,
        code: `QA-12932-F-${stamp}`,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scope,
        warehouseId,
        code: `QA-12932-F-BIN-${stamp}`,
        type: 'bin',
        isActive: true,
      })
      const receive = (quantity: number) =>
        postAction(request, adminToken, '/api/wms/inventory/receive', {
          ...scope,
          warehouseId,
          locationId,
          catalogVariantId: variantId,
          quantity,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        })
      await receive(1)

      orderId = await createSalesOrderFixture(request, adminToken)
      await createOrderLineFixture(request, adminToken, orderId, { productId, productVariantId: variantId, quantity: 3 })
      const heldQuantity = async () => {
        const rows = await fetchReservations(request, adminToken, { warehouseId: warehouseId!, sourceType: 'order', sourceId: orderId! })
        return rows
          .filter((reservation) => reservation.status === 'active')
          .reduce((sum, reservation) => sum + toNumber(reservation.quantity), 0)
      }

      await setOrderStatus(request, adminToken, orderId, 'confirmed')
      expect(await heldQuantity()).toBe(1)
      await setOrderStatus(request, adminToken, orderId, 'canceled')
      expect(await heldQuantity()).toBe(0)
      // Revives straight to `fulfilled` (main status) while `fulfillment_status` stays empty.
      await setOrderStatus(request, adminToken, orderId, 'fulfilled')

      await receive(2)
      await drainIntegrationQueue('events')
      const heldAfterRevive = await heldQuantity()

      const rerun = await apiRequest(
        request,
        'POST',
        `/api/wms/sales-orders/${encodeURIComponent(orderId)}/re-run-reservation`,
        { token: adminToken, data: { organizationId: scope.organizationId, tenantId: scope.tenantId } },
      )
      expect(rerun.status(), 'A fulfilled order is not eligible for a reservation retry').toBe(409)
      expect(await heldQuantity(), 'A fulfilled order must not have its hold topped up').toBe(heldAfterRevive)
    } finally {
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
