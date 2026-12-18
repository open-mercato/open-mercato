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
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales'],
}

type AsnCreateResponse = {
  id?: string
  lineIds?: string[]
}

type SalesStatusListResponse = {
  items?: Array<{
    id?: string
    value?: string | null
  }>
}

type ReceiveResult = {
  ok?: boolean
  putawayTaskIds?: string[]
}

async function fetchConfirmedStatusId(request: APIRequestContext, token: string): Promise<string> {
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(response.ok(), `Failed GET /api/sales/order-statuses: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<SalesStatusListResponse>(response)
  const status = body?.items?.find((item) => item.value === 'confirmed') ?? null
  return expectId(status?.id, 'Missing order status "confirmed"')
}

async function sumActiveOrderReservations(
  request: APIRequestContext,
  token: string,
  orderId: string,
  variantId: string,
): Promise<number> {
  const reservations = await fetchReservations(request, token, {
    sourceType: 'order',
    sourceId: orderId,
    status: 'active',
  })
  return reservations
    .filter((item) => item.catalog_variant_id === variantId)
    .reduce((total, item) => total + toNumber(item.quantity), 0)
}

test.describe('TC-WMS-11064: Sales order reservation top-up', () => {
  test('tops up a short order with the same quantity in the same warehouse instead of treating it as a replay', async ({
    request,
  }) => {
    test.setTimeout(60_000)
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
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
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let binId: string | null = null
    let profileId: string | null = null
    let asnId: string | null = null
    let orderId: string | null = null

    try {
      restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.manage_asn',
        'wms.manage_putaway',
        'wms.manage_reservations',
        'wms.receive_inventory',
        'wms.adjust_inventory',
      ])

      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-11064 Topup ${suffix}`,
        sku: `T11064-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11064 Variant ${suffix}`,
        sku: `T11064V-${suffix}`,
        isDefault: true,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-11064 WH ${suffix}`,
        code: `T64${suffix}`,
        timezone: 'UTC',
        isActive: true,
        isPrimary: true,
      })
      stagingId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `T64-STG-${suffix}`,
        type: 'staging',
        isActive: true,
      })
      binId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `T64-BIN-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })

      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId: binId,
        catalogVariantId: variantId,
        delta: 2,
        reason: 'TC-WMS-11064 initial stock',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      orderId = await createSalesOrderFixture(request, adminToken)
      await createOrderLineFixture(request, adminToken, orderId, {
        productId,
        productVariantId: variantId,
        quantity: 4,
        name: `TC-WMS-11064 Line ${suffix}`,
      })

      const confirmedStatusId = await fetchConfirmedStatusId(request, superadminToken)
      const confirmResponse = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token: adminToken,
        data: { id: orderId, statusEntryId: confirmedStatusId },
      })
      expect(confirmResponse.ok(), `Failed confirm order: ${confirmResponse.status()}`).toBeTruthy()

      await expect
        .poll(() => sumActiveOrderReservations(request, adminToken, orderId!, variantId), {
          timeout: 15_000,
          intervals: [250, 500, 1_000],
        })
        .toBe(2)

      const createResponse = await apiRequest(request, 'POST', '/api/wms/asns', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN-T64-${suffix}`,
          lines: [{ catalogVariantId: variantId, expectedQty: 2 }],
        },
      })
      expect(createResponse.ok(), `Failed POST /api/wms/asns: ${createResponse.status()}`).toBeTruthy()
      const created = await readJsonSafe<AsnCreateResponse>(createResponse)
      asnId = created?.id ?? null
      const lineId = created?.lineIds?.[0] ?? null
      expect(asnId).toBeTruthy()
      expect(lineId).toBeTruthy()

      const receiveResult = await postAction<ReceiveResult>(request, adminToken, `/api/wms/asns/${asnId}/receive`, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        lineId,
        receivedQty: 2,
        targetReceivedQty: 2,
        targetStagingLocationId: stagingId,
        qcStatus: 'passed',
        performedBy: scope.userId,
      })
      expect(receiveResult.ok).toBe(true)
      const taskId = receiveResult.putawayTaskIds?.[0] ?? null
      expect(taskId).toBeTruthy()

      await postAction(request, adminToken, `/api/wms/putaway-tasks/${taskId}/complete`, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        confirmedQuantity: 2,
        targetLocationId: binId,
        performedBy: scope.userId,
      })

      await expect
        .poll(() => sumActiveOrderReservations(request, adminToken, orderId!, variantId), {
          timeout: 15_000,
          intervals: [250, 500, 1_000],
        })
        .toBe(4)

      const activeReservations = await fetchReservations(request, adminToken, {
        sourceType: 'order',
        sourceId: orderId,
        status: 'active',
      })
      const variantReservations = activeReservations.filter((item) => item.catalog_variant_id === variantId)
      expect(variantReservations).toHaveLength(2)

      const topUp = {
        organizationId: scope.organizationId,
        warehouseId,
        catalogVariantId: variantId,
        quantity: 2,
        requiredQuantity: 4,
        sourceType: 'order',
        sourceId: orderId,
      }
      const replay = await postAction<{ reservationId: string }>(request, adminToken, '/api/wms/inventory/reserve', {
        ...topUp,
        priorReservationCount: 1,
      })
      expect(variantReservations.map((reservation) => reservation.id)).toContain(replay.reservationId)

      const covered = await apiRequest(request, 'POST', '/api/wms/inventory/reserve', {
        token: adminToken,
        data: { ...topUp, priorReservationCount: 2 },
      })
      expect(covered.status()).toBe(409)
      expect(await readJsonSafe(covered)).toMatchObject({ error: 'reservation_demand_already_covered' })
      expect(await sumActiveOrderReservations(request, adminToken, orderId, variantId)).toBe(4)
    } finally {
      if (orderId) {
        const reservations = await fetchReservations(request, adminToken, {
          sourceType: 'order',
          sourceId: orderId,
        }).catch(() => [])
        for (const reservation of reservations) {
          if (reservation.id && reservation.status === 'active') {
            await apiRequest(request, 'POST', '/api/wms/inventory/release', {
              token: adminToken,
              data: {
                organizationId: scope.organizationId,
                tenantId: scope.tenantId,
                reservationId: reservation.id,
                reason: 'TC-WMS-11064 cleanup',
              },
            }).catch(() => undefined)
          }
        }
        await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/asns', asnId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      if (restoreAdminAcl) await restoreAdminAcl()
      await restoreSalesOrderToggle()
    }
  })
})
