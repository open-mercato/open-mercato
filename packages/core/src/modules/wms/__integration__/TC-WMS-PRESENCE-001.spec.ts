import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import { createFreshOrgActor, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { ensureBooleanFeatureToggle } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['sales', 'catalog', 'wms', 'wms_sales', 'feature_toggles'],
}

type SalesOrdersResponse = {
  items?: Array<{
    id?: string
    _wms?: {
      assignedWarehouseId?: string | null
      assignedWarehouseName?: string | null
      stockSummary?: unknown[]
    }
  }>
}

/**
 * TC-WMS-PRESENCE-001: wms.sales-order-inventory presenceGuard freshness
 *
 * Primes cached empty presence in an isolated fresh organization, creates the
 * org's first primary warehouse via POST /api/wms/warehouses, and verifies the
 * very next GET /api/sales/orders immediately reflects the warehouse without
 * waiting for the 30s TTL.
 */
test.describe('TC-WMS-PRESENCE-001: wms.sales-order-inventory presence guard freshness', () => {
  test('immediately reflects newly created warehouse after priming cached empty presence in a fresh org', async ({ request }) => {
    let actor: ScopedActor | null = null
    let orderId: string | null = null
    let warehouseId: string | null = null
    let restoreToggle: (() => Promise<void>) | null = null

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      restoreToggle = await ensureBooleanFeatureToggle(
        request,
        superadminToken,
        'wms_integration_sales_order_inventory',
        'Sales Order Inventory Reservation',
        'Allows WMS to reserve and release inventory from sales order lifecycle events.',
        'wms',
      )

      actor = await createFreshOrgActor(request, {
        label: 'wms-presence',
        features: ['sales.*', 'catalog.*', 'wms.*'],
      })
      const token = actor.token

      // 1. Create a host sales order so items.length === 1 and presenceGuard runs.
      orderId = await createSalesOrderFixture(request, token, 'USD')

      // 2. Pre-read to prime cached `false` across all 5 WMS tables in this fresh org.
      const preRes = await apiRequest(
        request,
        'GET',
        `/api/sales/orders?id=${encodeURIComponent(orderId)}&pageSize=10`,
        { token },
      )
      expect(preRes.ok(), `Pre-read sales order failed: ${preRes.status()}`).toBeTruthy()
      const preBody = await readJsonSafe<SalesOrdersResponse>(preRes)
      const preOrder = (preBody?.items ?? []).find((entry) => entry.id === orderId)
      expect(preOrder, 'Order should appear in pre-read').toBeTruthy()
      expect(preOrder?._wms?.assignedWarehouseId).toBeNull()
      expect(preOrder?._wms?.stockSummary).toEqual([])

      // 3. Create the org's first primary warehouse via the app API.
      const suffix = Date.now()
      const warehouseName = `QA Presence Primary WH ${suffix}`
      const createWhRes = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token,
        data: {
          code: `WHP-${suffix}`,
          name: warehouseName,
          isPrimary: true,
          isActive: true,
        },
      })
      expect(createWhRes.ok(), `Create warehouse failed: ${createWhRes.status()}`).toBeTruthy()
      const createdWh = await readJsonSafe<{ id?: string }>(createWhRes)
      warehouseId = expectId(createdWh?.id, 'Expected warehouse id from POST /api/wms/warehouses')

      // 4. Immediately re-read without waiting for the 30s TTL.
      const postRes = await apiRequest(
        request,
        'GET',
        `/api/sales/orders?id=${encodeURIComponent(orderId)}&pageSize=10`,
        { token },
      )
      expect(postRes.ok(), `Post-write sales order failed: ${postRes.status()}`).toBeTruthy()
      const postBody = await readJsonSafe<SalesOrdersResponse>(postRes)
      const postOrder = (postBody?.items ?? []).find((entry) => entry.id === orderId)
      expect(postOrder?._wms?.assignedWarehouseId).toBe(warehouseId)
      expect(postOrder?._wms?.assignedWarehouseName).toBe(warehouseName)
    } finally {
      if (actor) {
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/warehouses', warehouseId)
        await deleteSalesEntityIfExists(request, actor.token, '/api/sales/orders', orderId)
      }
      await actor?.cleanup()
      await restoreToggle?.()
    }
  })
})
