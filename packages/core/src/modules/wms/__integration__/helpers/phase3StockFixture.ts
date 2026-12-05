import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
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
  type InventoryBalanceListResponse,
} from './wmsFixtures'

export const PHASE3_ADMIN_FEATURES = [
  'wms.view',
  'wms.manage_warehouses',
  'wms.manage_locations',
  'wms.manage_inventory',
  'wms.manage_reservations',
  'wms.adjust_inventory',
  'wms.manage_pick_waves',
  'wms.execute_picks',
  'wms.manage_packing',
  'wms.print_labels',
  'audit_logs.view_self',
  'audit_logs.undo_self',
]

export type Phase3Scope = { organizationId: string; tenantId: string; userId: string }

export type Phase3BalanceRow = NonNullable<InventoryBalanceListResponse['items']>[number]

export type Phase3PickTaskRow = {
  id?: string
  sales_order_id?: string | null
  catalog_variant_id?: string | null
  source_location_id?: string | null
  pack_location_id?: string | null
  quantity_requested?: string | number | null
  quantity_picked?: string | number | null
  status?: string | null
}

type Listed<T> = { items?: T[] }

export type Phase3ReleaseBody = { ok?: boolean; pickTaskIds?: string[]; error?: string; orderIds?: string[] }

export type Phase3ConfirmBody = { ok?: boolean; movementId?: string; status?: string; error?: string }

type DisposableFixture = {
  adminToken: string
  scope: Phase3Scope
  productId: string | null
  variantId: string | null
  warehouseId: string | null
  binId: string | null
  packLocationId: string | null
  profileId: string | null
  orderIds: string[]
  waveId: string | null
  restoreAdminAcl: () => Promise<void>
  restoreToggle: () => Promise<void>
}

export type Phase3StockFixture = DisposableFixture & {
  productId: string
  variantId: string
  warehouseId: string
  binId: string
  packLocationId: string
  profileId: string
}

async function fetchOrderStatusId(
  request: APIRequestContext,
  token: string,
  value: 'confirmed',
): Promise<string> {
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(response.ok(), `Failed GET /api/sales/order-statuses: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; value?: string | null }> }>(response)
  const status = body?.items?.find((item) => item.value === value) ?? null
  return expectId(status?.id, `Missing order status "${value}"`)
}

export async function readListed<T>(
  request: APIRequestContext,
  token: string,
  path: string,
): Promise<T[]> {
  const response = await apiRequest(request, 'GET', path, { token })
  expect(response.ok(), `Failed GET ${path}: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<Listed<T>>(response)
  return body?.items ?? []
}

export async function fetchVariantBalances(
  request: APIRequestContext,
  token: string,
  warehouseId: string,
  variantId: string,
): Promise<Phase3BalanceRow[]> {
  const params = new URLSearchParams({
    warehouseId,
    catalogVariantId: variantId,
    page: '1',
    pageSize: '50',
  })
  return readListed<Phase3BalanceRow>(request, token, `/api/wms/inventory/balances?${params.toString()}`)
}

export function sumQuantity(rows: Phase3BalanceRow[], field: 'quantity_on_hand' | 'quantity_reserved' | 'quantity_allocated'): number {
  return rows.reduce((total, row) => total + toNumber(row[field]), 0)
}

export function balancesAt(rows: Phase3BalanceRow[], locationId: string): Phase3BalanceRow[] {
  return rows.filter((row) => row.location_id === locationId)
}

export async function fetchWaveStatus(
  request: APIRequestContext,
  token: string,
  waveId: string,
): Promise<string | null> {
  const rows = await readListed<{ id?: string; status?: string | null }>(
    request,
    token,
    `/api/wms/pick-waves?ids=${encodeURIComponent(waveId)}&page=1&pageSize=5`,
  )
  return rows.find((row) => row.id === waveId)?.status ?? null
}

export async function fetchPickTasks(
  request: APIRequestContext,
  token: string,
  waveId: string,
): Promise<Phase3PickTaskRow[]> {
  return readListed<Phase3PickTaskRow>(
    request,
    token,
    `/api/wms/pick-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=50`,
  )
}

export async function postJson<T>(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<{ status: number; body: T | null }> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  const body = await readJsonSafe<T>(response)
  return { status: response.status(), body }
}

export async function buildStockedWarehouse(
  request: APIRequestContext,
  options: {
    label: string
    quantity: number
    orderCount: number
    confirmOrders: boolean
  },
): Promise<Phase3StockFixture> {
  const adminToken = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const scope = getTokenScope(adminToken)
  const suffix = randomUUID().slice(0, 8)
  const restoreToggle = await ensureBooleanFeatureToggle(
    request,
    superadminToken,
    'wms_integration_sales_order_inventory',
    'Sales Order Inventory Reservation',
    'Allows WMS to reserve and release inventory from sales order lifecycle events.',
    'wms',
  )
  const restoreAdminAcl = await ensureRoleFeatures(
    request,
    superadminToken,
    scope.tenantId,
    'admin',
    PHASE3_ADMIN_FEATURES,
  )

  let productId: string | null = null
  let warehouseId: string | null = null
  let binId: string | null = null
  let packLocationId: string | null = null
  let profileId: string | null = null
  const orderIds: string[] = []

  try {
    productId = await createProductFixture(request, adminToken, {
      title: `${options.label} ${suffix}`,
      sku: `P3-${options.label}-${suffix}`,
    })
    const variantId = await createVariantFixture(request, adminToken, {
      productId,
      name: `${options.label} Variant ${suffix}`,
      sku: `P3V-${options.label}-${suffix}`,
      isDefault: true,
    })
    warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      name: `${options.label} WH ${suffix}`,
      code: `P3${options.label}${suffix}`,
      timezone: 'UTC',
      isActive: true,
    })
    binId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      warehouseId,
      code: `BIN-${options.label}-${suffix}`,
      type: 'bin',
      isActive: true,
    })
    packLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      warehouseId,
      code: `PACK-${options.label}-${suffix}`,
      type: 'staging',
      isActive: true,
    })
    const packUpdate = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
      token: adminToken,
      data: {
        id: warehouseId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        packLocationId,
      },
    })
    const packUpdateBody = await readJsonSafe(packUpdate)
    expect(packUpdate.ok(), `Failed to set pack location: ${packUpdate.status()} ${JSON.stringify(packUpdateBody)}`).toBeTruthy()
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
      delta: options.quantity,
      reason: `${options.label} seed`,
      referenceType: 'manual',
      referenceId: randomUUID(),
      performedBy: scope.userId,
    })

    const confirmedStatusId = options.confirmOrders
      ? await fetchOrderStatusId(request, superadminToken, 'confirmed')
      : null
    for (let index = 0; index < options.orderCount; index += 1) {
      const orderId = await createSalesOrderFixture(request, adminToken)
      orderIds.push(orderId)
      await createOrderLineFixture(request, adminToken, orderId, {
        productId,
        productVariantId: variantId,
        quantity: options.quantity / options.orderCount,
        name: `${options.label} Line ${suffix}-${index}`,
      })
      const assignment = await apiRequest(
        request,
        'PUT',
        `/api/wms/sales-orders/${orderId}/warehouse-assignment`,
        {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
          },
        },
      )
      const assignmentBody = await readJsonSafe(assignment)
      expect(assignment.ok(), `Failed warehouse assignment: ${assignment.status()} ${JSON.stringify(assignmentBody)}`).toBeTruthy()
      if (confirmedStatusId) {
        const confirmResponse = await apiRequest(request, 'PUT', '/api/sales/orders', {
          token: adminToken,
          data: { id: orderId, statusEntryId: confirmedStatusId },
        })
        const confirmBody = await readJsonSafe(confirmResponse)
        expect(confirmResponse.ok(), `Failed confirm order: ${confirmResponse.status()} ${JSON.stringify(confirmBody)}`).toBeTruthy()
      }
    }

    if (options.confirmOrders) {
      const lineQuantity = options.quantity / options.orderCount
      await expect.poll(async () => {
        const quantities = await Promise.all(orderIds.map(async (orderId) => {
          const reservations = await fetchReservations(request, adminToken, {
            sourceType: 'order',
            sourceId: orderId,
            status: 'active',
          })
          const match = reservations.find((row) => row.catalog_variant_id === variantId)
          return toNumber(match?.quantity)
        }))
        return quantities.every((quantity) => quantity === lineQuantity)
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe(true)
    }

    return {
      adminToken,
      scope,
      productId: expectId(productId, 'Missing product'),
      variantId,
      warehouseId: expectId(warehouseId, 'Missing warehouse'),
      binId: expectId(binId, 'Missing bin'),
      packLocationId: expectId(packLocationId, 'Missing pack location'),
      profileId: expectId(profileId, 'Missing inventory profile'),
      orderIds,
      waveId: null,
      restoreAdminAcl,
      restoreToggle,
    }
  } catch (error) {
    await disposeStockedWarehouse(request, {
      adminToken,
      scope,
      productId,
      variantId: null,
      warehouseId,
      binId,
      packLocationId,
      profileId,
      orderIds,
      waveId: null,
      restoreAdminAcl,
      restoreToggle,
    })
    throw error
  }
}

export async function disposeStockedWarehouse(request: APIRequestContext, fixture: DisposableFixture | null): Promise<void> {
  if (!fixture) return
  const { adminToken, scope } = fixture
  if (fixture.waveId) {
    await apiRequest(request, 'POST', `/api/wms/pick-waves/${fixture.waveId}/cancel`, {
      token: adminToken,
      data: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
    }).catch(() => undefined)
  }
  for (const orderId of fixture.orderIds) {
    const reservations = await fetchReservations(request, adminToken, { sourceId: orderId }).catch(() => [])
    for (const reservation of reservations) {
      if (!reservation.id || reservation.status !== 'active') continue
      await apiRequest(request, 'POST', '/api/wms/inventory/release', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          reservationId: reservation.id,
          reason: 'WMS-P3 cleanup',
        },
      }).catch(() => undefined)
    }
    await apiRequest(request, 'DELETE', `/api/wms/sales-orders/${orderId}/warehouse-assignment`, {
      token: adminToken,
      data: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
    }).catch(() => undefined)
    await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
  }
  await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/pick-waves', fixture.waveId)
  await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', fixture.profileId)
  await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', fixture.binId)
  await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', fixture.packLocationId)
  await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', fixture.warehouseId)
  await deleteCatalogProductIfExists(request, adminToken, fixture.productId)
  await fixture.restoreAdminAcl()
  await fixture.restoreToggle()
}

export async function createDraftWave(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  name: string,
): Promise<string> {
  const waveId = await createCrudFixture(request, fixture.adminToken, '/api/wms/pick-waves', {
    organizationId: fixture.scope.organizationId,
    tenantId: fixture.scope.tenantId,
    warehouseId: fixture.warehouseId,
    name,
  })
  fixture.waveId = waveId
  return waveId
}

