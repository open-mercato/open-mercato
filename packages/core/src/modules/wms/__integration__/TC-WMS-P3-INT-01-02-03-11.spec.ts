import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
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
  fetchMovements,
  fetchReservations,
  postAction,
  toNumber,
  type InventoryBalanceListResponse,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales'],
}

const ADMIN_FEATURES = [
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
]

type Scope = { organizationId: string; tenantId: string; userId: string }

type BalanceRow = NonNullable<InventoryBalanceListResponse['items']>[number]

type PickTaskRow = {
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

type ReleaseBody = { ok?: boolean; pickTaskIds?: string[]; error?: string; orderIds?: string[] }

type ConfirmBody = { ok?: boolean; movementId?: string; status?: string; error?: string }

type DisposableFixture = {
  adminToken: string
  scope: Scope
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

type StockFixture = DisposableFixture & {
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

async function readListed<T>(
  request: APIRequestContext,
  token: string,
  path: string,
): Promise<T[]> {
  const response = await apiRequest(request, 'GET', path, { token })
  expect(response.ok(), `Failed GET ${path}: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<Listed<T>>(response)
  return body?.items ?? []
}

async function fetchVariantBalances(
  request: APIRequestContext,
  token: string,
  warehouseId: string,
  variantId: string,
): Promise<BalanceRow[]> {
  const params = new URLSearchParams({
    warehouseId,
    catalogVariantId: variantId,
    page: '1',
    pageSize: '50',
  })
  return readListed<BalanceRow>(request, token, `/api/wms/inventory/balances?${params.toString()}`)
}

function sumQuantity(rows: BalanceRow[], field: 'quantity_on_hand' | 'quantity_reserved' | 'quantity_allocated'): number {
  return rows.reduce((total, row) => total + toNumber(row[field]), 0)
}

function balancesAt(rows: BalanceRow[], locationId: string): BalanceRow[] {
  return rows.filter((row) => row.location_id === locationId)
}

async function fetchWaveStatus(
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

async function fetchPickTasks(
  request: APIRequestContext,
  token: string,
  waveId: string,
): Promise<PickTaskRow[]> {
  return readListed<PickTaskRow>(
    request,
    token,
    `/api/wms/pick-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=50`,
  )
}

async function postJson<T>(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<{ status: number; body: T | null }> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  const body = await readJsonSafe<T>(response)
  return { status: response.status(), body }
}

async function buildStockedWarehouse(
  request: APIRequestContext,
  options: {
    label: string
    quantity: number
    orderCount: number
    confirmOrders: boolean
  },
): Promise<StockFixture> {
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
    ADMIN_FEATURES,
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

async function disposeStockedWarehouse(request: APIRequestContext, fixture: DisposableFixture | null): Promise<void> {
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

async function createDraftWave(
  request: APIRequestContext,
  fixture: StockFixture,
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

test.describe('WMS phase 3 release and confirm idempotency', () => {
  test('WMS-P3-INT-01 releases one task per reserved bucket and replays the same key', async ({ request }) => {
    const lineQuantity = 3
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT01',
      quantity: lineQuantity * 2,
      orderCount: 2,
      confirmOrders: true,
    })
    try {
      const waveId = await createDraftWave(request, fixture, `INT-01 ${randomUUID().slice(0, 8)}`)
      const idempotencyKey = `p3-release-${randomUUID()}`
      const releasePath = `/api/wms/pick-waves/${waveId}/release`
      const payload = {
        organizationId: fixture.scope.organizationId,
        tenantId: fixture.scope.tenantId,
        orderIds: fixture.orderIds,
        idempotencyKey,
      }
      const released = await postJson<ReleaseBody>(request, fixture.adminToken, releasePath, payload)
      expect(released.status, JSON.stringify(released.body)).toBe(200)
      const pickTaskIds = released.body?.pickTaskIds ?? []
      expect(pickTaskIds).toHaveLength(fixture.orderIds.length)

      const tasks = await fetchPickTasks(request, fixture.adminToken, waveId)
      expect(tasks).toHaveLength(fixture.orderIds.length)
      expect(tasks.map((task) => task.id).sort()).toEqual([...pickTaskIds].sort())
      for (const orderId of fixture.orderIds) {
        const task = tasks.find((row) => row.sales_order_id === orderId)
        expect(task?.status).toBe('open')
        expect(task?.catalog_variant_id).toBe(fixture.variantId)
        expect(task?.source_location_id).toBe(fixture.binId)
        expect(task?.pack_location_id).toBe(fixture.packLocationId)
        expect(toNumber(task?.quantity_requested)).toBe(lineQuantity)
      }
      expect(await fetchWaveStatus(request, fixture.adminToken, waveId)).toBe('released')

      const afterRelease = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      expect(sumQuantity(balancesAt(afterRelease, fixture.binId), 'quantity_allocated')).toBe(lineQuantity * 2)
      expect(sumQuantity(balancesAt(afterRelease, fixture.binId), 'quantity_reserved')).toBe(0)
      expect(sumQuantity(balancesAt(afterRelease, fixture.binId), 'quantity_on_hand')).toBe(lineQuantity * 2)
      expect(sumQuantity(balancesAt(afterRelease, fixture.packLocationId), 'quantity_allocated')).toBe(0)
      expect(sumQuantity(balancesAt(afterRelease, fixture.packLocationId), 'quantity_on_hand')).toBe(0)

      const replay = await postJson<ReleaseBody>(request, fixture.adminToken, releasePath, payload)
      expect(replay.status, JSON.stringify(replay.body)).toBe(200)
      expect(replay.body?.pickTaskIds).toEqual(pickTaskIds)

      const secondRelease = await postJson<ReleaseBody>(request, fixture.adminToken, releasePath, {
        organizationId: fixture.scope.organizationId,
        tenantId: fixture.scope.tenantId,
        orderIds: fixture.orderIds,
      })
      expect(secondRelease.status).toBe(409)
      expect(secondRelease.body?.error).toBe('wave_already_released')

      const tasksAfterReplay = await fetchPickTasks(request, fixture.adminToken, waveId)
      expect(tasksAfterReplay).toHaveLength(fixture.orderIds.length)
      const balancesAfterReplay = await fetchVariantBalances(
        request,
        fixture.adminToken,
        fixture.warehouseId,
        fixture.variantId,
      )
      expect(sumQuantity(balancesAt(balancesAfterReplay, fixture.binId), 'quantity_allocated')).toBe(lineQuantity * 2)
      expect(sumQuantity(balancesAt(balancesAfterReplay, fixture.binId), 'quantity_on_hand')).toBe(lineQuantity * 2)
    } finally {
      await disposeStockedWarehouse(request, fixture)
    }
  })

  test('WMS-P3-INT-02 rejects a release when the order has no reservation', async ({ request }) => {
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT02',
      quantity: 5,
      orderCount: 1,
      confirmOrders: false,
    })
    try {
      const before = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      expect(sumQuantity(before, 'quantity_allocated')).toBe(0)
      expect(sumQuantity(before, 'quantity_on_hand')).toBe(5)
      const waveId = await createDraftWave(request, fixture, `INT-02 ${randomUUID().slice(0, 8)}`)
      const orderId = fixture.orderIds[0]
      expect(orderId).toBeTruthy()
      const rejected = await postJson<ReleaseBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-waves/${waveId}/release`,
        {
          organizationId: fixture.scope.organizationId,
          tenantId: fixture.scope.tenantId,
          orderIds: [orderId!],
        },
      )
      expect(rejected.status).toBe(422)
      expect(rejected.body?.error).toBe('order_not_reserved')
      expect(rejected.body?.orderIds).toEqual([orderId])
      expect(await fetchWaveStatus(request, fixture.adminToken, waveId)).toBe('draft')
      expect(await fetchPickTasks(request, fixture.adminToken, waveId)).toHaveLength(0)
      const after = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      expect(sumQuantity(after, 'quantity_allocated')).toBe(0)
      expect(sumQuantity(after, 'quantity_reserved')).toBe(0)
      expect(sumQuantity(after, 'quantity_on_hand')).toBe(5)
    } finally {
      await disposeStockedWarehouse(request, fixture)
    }
  })

  test('WMS-P3-INT-03 moves on-hand to the pack location and replays the movement id', async ({ request }) => {
    const quantity = 4
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT03',
      quantity,
      orderCount: 1,
      confirmOrders: true,
    })
    try {
      const waveId = await createDraftWave(request, fixture, `INT-03 ${randomUUID().slice(0, 8)}`)
      const released = await postJson<ReleaseBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-waves/${waveId}/release`,
        {
          organizationId: fixture.scope.organizationId,
          tenantId: fixture.scope.tenantId,
          orderIds: fixture.orderIds,
          idempotencyKey: `p3-confirm-${randomUUID()}`,
        },
      )
      expect(released.status, JSON.stringify(released.body)).toBe(200)
      const pickTaskId = released.body?.pickTaskIds?.[0]
      expect(pickTaskId).toBeTruthy()

      const before = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      const onHandBefore = sumQuantity(before, 'quantity_on_hand')
      expect(onHandBefore).toBe(quantity)
      expect(sumQuantity(balancesAt(before, fixture.binId), 'quantity_allocated')).toBe(quantity)

      const confirmPath = `/api/wms/pick-tasks/${pickTaskId}/confirm`
      const confirmPayload = {
        organizationId: fixture.scope.organizationId,
        tenantId: fixture.scope.tenantId,
      }
      const confirmed = await postJson<ConfirmBody>(request, fixture.adminToken, confirmPath, confirmPayload)
      expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
      expect(confirmed.body?.status).toBe('done')
      const movementId = confirmed.body?.movementId
      expect(movementId).toBeTruthy()

      const after = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      expect(sumQuantity(after, 'quantity_on_hand')).toBe(onHandBefore)
      expect(sumQuantity(balancesAt(after, fixture.binId), 'quantity_on_hand')).toBe(0)
      expect(sumQuantity(balancesAt(after, fixture.binId), 'quantity_allocated')).toBe(0)
      expect(sumQuantity(balancesAt(after, fixture.packLocationId), 'quantity_on_hand')).toBe(quantity)
      expect(sumQuantity(balancesAt(after, fixture.packLocationId), 'quantity_allocated')).toBe(quantity)

      const tasks = await fetchPickTasks(request, fixture.adminToken, waveId)
      expect(tasks).toHaveLength(1)
      expect(tasks[0]?.status).toBe('done')
      expect(toNumber(tasks[0]?.quantity_picked)).toBe(quantity)

      const replay = await postJson<ConfirmBody>(request, fixture.adminToken, confirmPath, confirmPayload)
      expect(replay.status, JSON.stringify(replay.body)).toBe(200)
      expect(replay.body?.movementId).toBe(movementId)
      expect(replay.body?.status).toBe('done')

      const afterReplay = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      expect(sumQuantity(afterReplay, 'quantity_on_hand')).toBe(onHandBefore)
      expect(sumQuantity(balancesAt(afterReplay, fixture.packLocationId), 'quantity_on_hand')).toBe(quantity)
      expect(sumQuantity(balancesAt(afterReplay, fixture.packLocationId), 'quantity_allocated')).toBe(quantity)
      expect(sumQuantity(balancesAt(afterReplay, fixture.binId), 'quantity_on_hand')).toBe(0)

      const pickMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'pick',
      })
      expect(pickMovements).toHaveLength(1)
      expect(pickMovements[0]?.id).toBe(movementId)
    } finally {
      await disposeStockedWarehouse(request, fixture)
    }
  })

  test('WMS-P3-INT-11 rejects release, confirm, ship, and request-label without the feature', async ({ request }) => {
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT11',
      quantity: 2,
      orderCount: 1,
      confirmOrders: true,
    })
    const superadminToken = await getAuthToken(request, 'superadmin')
    const suffix = randomUUID().slice(0, 8)
    let roleId: string | null = null
    let userId: string | null = null
    try {
      const waveId = await createDraftWave(request, fixture, `INT-11 ${suffix}`)
      const beforeBalances = await fetchVariantBalances(
        request,
        fixture.adminToken,
        fixture.warehouseId,
        fixture.variantId,
      )
      const reservedBefore = sumQuantity(beforeBalances, 'quantity_reserved')
      const allocatedBefore = sumQuantity(beforeBalances, 'quantity_allocated')
      const onHandBefore = sumQuantity(beforeBalances, 'quantity_on_hand')
      expect(reservedBefore).toBe(2)
      expect(allocatedBefore).toBe(0)
      expect(await fetchPickTasks(request, fixture.adminToken, waveId)).toHaveLength(0)
      const packingBefore = await readListed<{ id?: string }>(
        request,
        fixture.adminToken,
        `/api/wms/packing-tasks?warehouseId=${encodeURIComponent(fixture.warehouseId)}&page=1&pageSize=20`,
      )

      roleId = await createRoleFixture(request, superadminToken, {
        name: `TC-WMS-P3 Viewer ${suffix}`,
        tenantId: fixture.scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['wms.view'],
        organizations: [fixture.scope.organizationId],
      })
      const email = `tc-wms-p3-${suffix}@example.invalid`
      const password = `WmsP3View1!${suffix}`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: fixture.scope.organizationId,
        roles: [roleId],
      })
      const viewerToken = await getAuthToken(request, email, password)
      const scopeBody = {
        organizationId: fixture.scope.organizationId,
        tenantId: fixture.scope.tenantId,
      }
      const missingTaskId = randomUUID()
      const release = await postJson<ReleaseBody>(
        request,
        viewerToken,
        `/api/wms/pick-waves/${waveId}/release`,
        { ...scopeBody, orderIds: fixture.orderIds },
      )
      const confirm = await postJson<ConfirmBody>(
        request,
        viewerToken,
        `/api/wms/pick-tasks/${missingTaskId}/confirm`,
        scopeBody,
      )
      const ship = await postJson<{ error?: string }>(
        request,
        viewerToken,
        `/api/wms/packing-tasks/${missingTaskId}/ship`,
        scopeBody,
      )
      const requestLabel = await postJson<{ error?: string }>(
        request,
        viewerToken,
        `/api/wms/packing-tasks/${missingTaskId}/request-label`,
        scopeBody,
      )
      expect(release.status).toBe(403)
      expect(confirm.status).toBe(403)
      expect(ship.status).toBe(403)
      expect(requestLabel.status).toBe(403)

      expect(await fetchWaveStatus(request, fixture.adminToken, waveId)).toBe('draft')
      expect(await fetchPickTasks(request, fixture.adminToken, waveId)).toHaveLength(0)
      const packingAfter = await readListed<{ id?: string }>(
        request,
        fixture.adminToken,
        `/api/wms/packing-tasks?warehouseId=${encodeURIComponent(fixture.warehouseId)}&page=1&pageSize=20`,
      )
      expect(packingAfter).toHaveLength(packingBefore.length)
      const afterBalances = await fetchVariantBalances(
        request,
        fixture.adminToken,
        fixture.warehouseId,
        fixture.variantId,
      )
      expect(sumQuantity(afterBalances, 'quantity_reserved')).toBe(reservedBefore)
      expect(sumQuantity(afterBalances, 'quantity_allocated')).toBe(allocatedBefore)
      expect(sumQuantity(afterBalances, 'quantity_on_hand')).toBe(onHandBefore)
      const pickMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'pick',
      })
      expect(pickMovements).toHaveLength(0)
    } finally {
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await disposeStockedWarehouse(request, fixture)
    }
  })
})
