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
  dependsOnModules: ['wms', 'catalog', 'sales', 'wms_sales', 'feature_toggles'],
}

type SalesStatusListResponse = {
  items?: Array<{
    id?: string
    value?: string | null
  }>
}

async function fetchConfirmedStatusId(request: APIRequestContext, token: string): Promise<string> {
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(response.ok(), `Failed GET /api/sales/order-statuses: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<SalesStatusListResponse>(response)
  const status = body?.items?.find((item) => item.value === 'confirmed') ?? null
  return expectId(status?.id, 'Missing order status "confirmed"')
}

test.describe('TC-WMS-RESERVE-LOT-001: Sales order reservation automation skips held lots', () => {
  test('confirming an order reserves the eligible lot stock even when a held lot shares the warehouse', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const suffix = randomUUID().slice(0, 8)

    const restoreSalesOrderToggle = await ensureBooleanFeatureToggle(
      request,
      superadminToken,
      'wms_integration_sales_order_inventory',
      'Sales Order Inventory Reservation',
      'Allows WMS to reserve and release inventory from sales order lifecycle events.',
      'wms',
    )
    let restoreAdminAcl: (() => Promise<void>) | null = null

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let orderId: string | null = null
    const seededLots: Array<{ id: string; quantity: number }> = []

    try {
      restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.adjust_inventory',
        'wms.manage_reservations',
      ])

      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-RESERVE-LOT Product ${suffix}`,
        sku: `TCWRL-P-${suffix}`,
      })
      const variantSku = `TCWRL-V-${suffix}`
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-RESERVE-LOT Variant ${suffix}`,
        sku: variantSku,
        isDefault: true,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scopeIds,
        name: `TC-WMS-RESERVE-LOT Warehouse ${suffix}`,
        code: `TCWRL${suffix}`,
        timezone: 'UTC',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scopeIds,
        warehouseId,
        code: `TCWRL-BIN-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        ...scopeIds,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        trackLot: true,
      })

      const lotFixtures = [
        { number: `TCWRL-OK-${suffix}`, status: 'available', quantity: 3 },
        { number: `TCWRL-HOLD-${suffix}`, status: 'hold', quantity: 10 },
      ]
      for (const lot of lotFixtures) {
        const lotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
          ...scopeIds,
          catalogVariantId: variantId,
          sku: variantSku,
          lotNumber: lot.number,
          status: lot.status,
        })
        seededLots.push({ id: lotId, quantity: lot.quantity })
        await postAction(request, adminToken, '/api/wms/inventory/adjust', {
          ...scopeIds,
          warehouseId,
          locationId,
          catalogVariantId: variantId,
          lotId,
          delta: lot.quantity,
          reason: 'TC-WMS-RESERVE-LOT seed',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        })
      }

      const createdOrderId = await createSalesOrderFixture(request, adminToken)
      orderId = createdOrderId
      await createOrderLineFixture(request, adminToken, createdOrderId, {
        productId,
        productVariantId: variantId,
        quantity: 5,
        name: `TC-WMS-RESERVE-LOT Line ${suffix}`,
      })

      const confirmedStatusId = await fetchConfirmedStatusId(request, superadminToken)
      const confirmResponse = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token: adminToken,
        data: { id: createdOrderId, statusEntryId: confirmedStatusId },
      })
      expect(confirmResponse.ok(), `Failed PUT /api/sales/orders confirm: ${confirmResponse.status()}`).toBeTruthy()

      await expect
        .poll(
          async () => {
            const reservations = await fetchReservations(request, adminToken, {
              sourceType: 'order',
              sourceId: createdOrderId,
              status: 'active',
            })
            return reservations.reduce((sum, item) => sum + toNumber(item.quantity), 0)
          },
          { timeout: 10_000, intervals: [250, 500, 1_000] },
        )
        .toBe(3)
    } finally {
      if (orderId) {
        const reservations = await fetchReservations(request, adminToken, {
          sourceType: 'order',
          sourceId: orderId,
          status: 'active',
        }).catch(() => [])
        for (const reservation of reservations) {
          if (!reservation.id) continue
          await apiRequest(request, 'POST', '/api/wms/inventory/release', {
            token: adminToken,
            data: { ...scopeIds, reservationId: reservation.id, reason: 'TC-WMS-RESERVE-LOT cleanup' },
          }).catch(() => undefined)
        }
        await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      }
      for (const lot of seededLots) {
        if (warehouseId && locationId && variantId) {
          await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
            token: adminToken,
            data: {
              ...scopeIds,
              warehouseId,
              locationId,
              catalogVariantId: variantId,
              lotId: lot.id,
              delta: -lot.quantity,
              reason: 'TC-WMS-RESERVE-LOT cleanup',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: scope.userId,
            },
          }).catch(() => undefined)
        }
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      for (const lot of seededLots) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lot.id)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      if (restoreAdminAcl) await restoreAdminAcl()
      await restoreSalesOrderToggle()
    }
  })
})
