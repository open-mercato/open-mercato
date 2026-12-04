import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  fetchMovements,
  fetchReservations,
  toNumber,
} from './helpers/wmsFixtures'
import {
  balancesAt,
  buildStockedWarehouse,
  createDraftWave,
  disposeStockedWarehouse,
  fetchVariantBalances,
  postJson,
  readListed,
  sumQuantity,
  type Phase3BalanceRow,
  type Phase3PickTaskRow,
  type Phase3ConfirmBody,
  type Phase3ReleaseBody,
  type Phase3StockFixture,
} from './helpers/phase3StockFixture'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales'],
}

type ShortBody = {
  ok?: boolean
  status?: string
  shortQuantity?: string
  movementId?: string | null
  error?: string
}

type PackingListRow = {
  id?: string
  status?: string | null
  sales_shipment_id?: string | null
}

type PackingLine = {
  id?: string
  pickTaskId?: string
  catalogVariantId?: string
  quantityPicked?: string
  quantityPacked?: string
}

type PackingDetail = {
  id?: string
  status?: string
  salesShipmentId?: string | null
  lines?: PackingLine[]
}

type ShipBody = { ok?: boolean; status?: string; movementIds?: string[]; error?: string }

type ReleasedPick = {
  fixture: Phase3StockFixture
  waveId: string
  pickTaskId: string
}

function scopeBody(fixture: Phase3StockFixture) {
  return {
    organizationId: fixture.scope.organizationId,
    tenantId: fixture.scope.tenantId,
  }
}

async function releaseOnePick(
  request: APIRequestContext,
  label: string,
  quantity: number,
): Promise<ReleasedPick> {
  const fixture = await buildStockedWarehouse(request, {
    label,
    quantity,
    orderCount: 1,
    confirmOrders: true,
  })
  try {
    const waveId = await createDraftWave(request, fixture, `${label} ${randomUUID().slice(0, 8)}`)
    const released = await postJson<Phase3ReleaseBody>(
      request,
      fixture.adminToken,
      `/api/wms/pick-waves/${waveId}/release`,
      {
        ...scopeBody(fixture),
        orderIds: fixture.orderIds,
        idempotencyKey: `p3-${label}-${randomUUID()}`,
      },
    )
    expect(released.status, JSON.stringify(released.body)).toBe(200)
    const pickTaskId = expectId(released.body?.pickTaskIds?.[0], 'Release returned no pick task')
    return { fixture, waveId, pickTaskId }
  } catch (error) {
    await disposeStockedWarehouse(request, fixture)
    throw error
  }
}

async function fetchPackingTasks(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  waveId: string,
): Promise<PackingListRow[]> {
  return readListed<PackingListRow>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=20`,
  )
}

async function fetchPackingDetail(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<PackingDetail> {
  const response = await apiRequest(request, 'GET', `/api/wms/packing-tasks/${packingTaskId}`, {
    token: fixture.adminToken,
  })
  const body = await readJsonSafe<PackingDetail>(response)
  expect(response.ok(), `Failed GET packing task: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return body ?? {}
}

async function confirmReleasedPick(
  request: APIRequestContext,
  released: ReleasedPick,
): Promise<string> {
  const confirmed = await postJson<Phase3ConfirmBody>(
    request,
    released.fixture.adminToken,
    `/api/wms/pick-tasks/${released.pickTaskId}/confirm`,
    scopeBody(released.fixture),
  )
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
  expect(confirmed.body?.status).toBe('done')
  const packing = await fetchPackingTasks(request, released.fixture, released.waveId)
  expect(packing).toHaveLength(1)
  return expectId(packing[0]?.id, 'Confirm did not create a packing task')
}

function balanceSnapshot(rows: Phase3BalanceRow[], fixture: Phase3StockFixture) {
  return {
    onHand: sumQuantity(rows, 'quantity_on_hand'),
    sourceOnHand: sumQuantity(balancesAt(rows, fixture.binId), 'quantity_on_hand'),
    sourceReserved: sumQuantity(balancesAt(rows, fixture.binId), 'quantity_reserved'),
    sourceAllocated: sumQuantity(balancesAt(rows, fixture.binId), 'quantity_allocated'),
    packOnHand: sumQuantity(balancesAt(rows, fixture.packLocationId), 'quantity_on_hand'),
    packAllocated: sumQuantity(balancesAt(rows, fixture.packLocationId), 'quantity_allocated'),
  }
}

async function startAndComplete(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<void> {
  const started = await postJson<{ ok?: boolean; error?: string }>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks/${packingTaskId}/start`,
    scopeBody(fixture),
  )
  expect(started.status, JSON.stringify(started.body)).toBe(200)
  const completed = await postJson<{ ok?: boolean; status?: string; error?: string }>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks/${packingTaskId}/complete`,
    scopeBody(fixture),
  )
  expect(completed.status, JSON.stringify(completed.body)).toBe(200)
  expect(completed.body?.status).toBe('done')
}

type OrderLineRow = {
  id?: string
  product_variant_id?: string | null
  quantity?: number | string | null
  currency_code?: string | null
}

async function listOrderLines(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
): Promise<OrderLineRow[]> {
  const orderId = expectId(fixture.orderIds[0], 'Missing order')
  const response = await apiRequest(
    request,
    'GET',
    `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=20`,
    { token: fixture.adminToken },
  )
  const body = await readJsonSafe<{ items?: OrderLineRow[] }>(response)
  expect(response.ok(), `Failed GET order lines: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return body?.items ?? []
}

async function shrinkProductLine(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  quantity: number,
): Promise<void> {
  const orderId = expectId(fixture.orderIds[0], 'Missing order')
  const line = (await listOrderLines(request, fixture)).find((row) => row.product_variant_id === fixture.variantId)
  const lineId = expectId(line?.id, 'Order has no product line')
  const response = await apiRequest(request, 'PUT', '/api/sales/order-lines', {
    token: fixture.adminToken,
    data: {
      id: lineId,
      orderId,
      quantity,
      currencyCode: line?.currency_code ?? 'USD',
      productVariantId: fixture.variantId,
    },
  })
  const body = await readJsonSafe(response)
  expect(response.ok(), `Failed PUT order line: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  const stored = (await listOrderLines(request, fixture)).find((row) => row.id === lineId)
  expect(toNumber(stored?.quantity), JSON.stringify(stored)).toBe(quantity)
}

async function waitForUnlinkedPacking(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<PackingDetail> {
  const deadline = Date.now() + 3_000
  let latest: PackingDetail = {}
  while (Date.now() < deadline) {
    latest = await fetchPackingDetail(request, fixture, packingTaskId)
    if (latest.salesShipmentId) {
      throw new Error(`Packing linked shipment ${latest.salesShipmentId} before ship`)
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return latest
}

test.describe('WMS phase 3 short, pack, and ship', () => {
  test('WMS-P3-INT-04 relocates the picked quantity and reserves the remainder without a new pick', async ({ request }) => {
    const requested = 5
    const picked = 2
    const released = await releaseOnePick(request, 'INT04', requested)
    try {
      const { fixture, waveId, pickTaskId } = released
      const before = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      expect(sumQuantity(balancesAt(before, fixture.binId), 'quantity_allocated')).toBe(requested)
      expect(sumQuantity(balancesAt(before, fixture.binId), 'quantity_on_hand')).toBe(requested)

      const shorted = await postJson<ShortBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${pickTaskId}/short`,
        { ...scopeBody(fixture), quantityPicked: picked },
      )
      expect(shorted.status, JSON.stringify(shorted.body)).toBe(200)
      expect(shorted.body?.status).toBe('short')
      expect(toNumber(shorted.body?.shortQuantity)).toBe(requested - picked)
      expect(shorted.body?.movementId).toBeTruthy()

      const after = await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId)
      expect(sumQuantity(after, 'quantity_on_hand')).toBe(requested)
      expect(sumQuantity(balancesAt(after, fixture.binId), 'quantity_on_hand')).toBe(requested - picked)
      expect(sumQuantity(balancesAt(after, fixture.binId), 'quantity_allocated')).toBe(0)
      expect(sumQuantity(balancesAt(after, fixture.binId), 'quantity_reserved')).toBe(requested - picked)
      expect(sumQuantity(balancesAt(after, fixture.packLocationId), 'quantity_on_hand')).toBe(picked)
      expect(sumQuantity(balancesAt(after, fixture.packLocationId), 'quantity_allocated')).toBe(picked)

      let tasks: Phase3PickTaskRow[] = []
      await expect.poll(async () => {
        tasks = await readListed<Phase3PickTaskRow>(
          request,
          fixture.adminToken,
          `/api/wms/pick-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=50&cacheBust=${Date.now()}`,
        )
        const match = tasks.find((task) => task.id === pickTaskId)
        return match?.status ?? null
      }, { timeout: 8_000, intervals: [250, 500, 1_000] }).toBe('short')
      expect(tasks).toHaveLength(1)
      const task = tasks.find((row) => row.id === pickTaskId)
      expect(toNumber(task?.quantity_picked)).toBe(picked)
      expect(tasks.filter((task) => task.status === 'open' || task.status === 'in_progress')).toHaveLength(0)

      const pickMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'pick',
      })
      expect(pickMovements).toHaveLength(1)
      expect(toNumber(pickMovements[0]?.quantity)).toBe(picked)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-05 completes packing without moving stock and keeps the packed lines', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT05', quantity)
    try {
      const { fixture } = released
      const packingTaskId = await confirmReleasedPick(request, released)
      const before = balanceSnapshot(
        await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId),
        fixture,
      )
      expect(before.packOnHand).toBe(quantity)
      expect(before.packAllocated).toBe(quantity)

      await startAndComplete(request, fixture, packingTaskId)

      const detail = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(detail.status).toBe('done')
      expect(detail.lines ?? []).toHaveLength(1)
      const line = detail.lines?.[0]
      expect(line?.pickTaskId).toBe(released.pickTaskId)
      expect(line?.catalogVariantId).toBe(fixture.variantId)
      expect(toNumber(line?.quantityPicked)).toBe(quantity)
      expect(toNumber(line?.quantityPacked)).toBe(quantity)

      const after = balanceSnapshot(
        await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId),
        fixture,
      )
      expect(after).toEqual(before)
      const shipMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'ship',
      })
      expect(shipMovements).toHaveLength(0)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-07 ships the packed quantity and fulfills the reservation', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT07', quantity)
    try {
      const { fixture } = released
      const packingTaskId = await confirmReleasedPick(request, released)
      await startAndComplete(request, fixture, packingTaskId)

      let shipmentId: string | null = null
      await expect.poll(async () => {
        const detail = await fetchPackingDetail(request, fixture, packingTaskId)
        shipmentId = detail.salesShipmentId ?? null
        return shipmentId
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBeTruthy()

      const before = balanceSnapshot(
        await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId),
        fixture,
      )
      expect(before.packOnHand).toBe(quantity)
      expect(before.packAllocated).toBe(quantity)
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const reserved = await fetchReservations(request, fixture.adminToken, { sourceId: orderId, status: 'active' })
      expect(reserved).toHaveLength(1)
      expect(toNumber(reserved[0]?.quantity)).toBe(quantity)

      const shipped = await postJson<ShipBody>(
        request,
        fixture.adminToken,
        `/api/wms/packing-tasks/${packingTaskId}/ship`,
        scopeBody(fixture),
      )
      expect(shipped.status, JSON.stringify(shipped.body)).toBe(200)
      expect(shipped.body?.status).toBe('shipped')
      expect(shipped.body?.movementIds ?? []).toHaveLength(1)

      const after = balanceSnapshot(
        await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId),
        fixture,
      )
      expect(after.packOnHand).toBe(0)
      expect(after.packAllocated).toBe(0)
      expect(after.onHand).toBe(before.onHand - quantity)
      const fulfilled = await fetchReservations(request, fixture.adminToken, { sourceId: orderId, status: 'fulfilled' })
      expect(fulfilled).toHaveLength(1)
      expect(toNumber(fulfilled[0]?.quantity)).toBe(0)
      const shipMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'ship',
      })
      expect(shipMovements).toHaveLength(1)
      expect(shipMovements[0]?.id).toBe(shipped.body?.movementIds?.[0])
      expect(toNumber(shipMovements[0]?.quantity)).toBe(quantity)
      expect(shipMovements[0]?.location_from_id).toBe(fixture.packLocationId)
      expect(shipmentId).toBeTruthy()
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-08 refuses to ship when no shipment is linked and leaves balances unchanged', async ({ request }) => {
    const quantity = 3
    const released = await releaseOnePick(request, 'INT08', quantity)
    try {
      const { fixture } = released
      const packingTaskId = await confirmReleasedPick(request, released)
      await shrinkProductLine(request, fixture, 1)
      const before = balanceSnapshot(
        await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId),
        fixture,
      )

      await startAndComplete(request, fixture, packingTaskId)
      const detail = await waitForUnlinkedPacking(request, fixture, packingTaskId)
      expect(detail.status).toBe('done')
      expect(detail.salesShipmentId ?? null).toBeNull()

      const shipped = await postJson<ShipBody>(
        request,
        fixture.adminToken,
        `/api/wms/packing-tasks/${packingTaskId}/ship`,
        scopeBody(fixture),
      )
      expect(shipped.status, JSON.stringify(shipped.body)).toBe(409)
      expect(shipped.body?.error).toBe('shipment_link_missing')

      const after = balanceSnapshot(
        await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId),
        fixture,
      )
      expect(after).toEqual(before)
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const reserved = await fetchReservations(request, fixture.adminToken, { sourceId: orderId, status: 'active' })
      expect(reserved).toHaveLength(1)
      expect(toNumber(reserved[0]?.quantity)).toBe(quantity)
      const shipMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'ship',
      })
      expect(shipMovements).toHaveLength(0)
      const stillDone = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(stillDone.status).toBe('done')
      expect(stillDone.salesShipmentId ?? null).toBeNull()
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })
})
