import { readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { Client } from 'pg'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createVariantFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { extractOperation } from '@open-mercato/core/helpers/integration/undoHarness'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createOrderLineFixture } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  createCrudFixture,
  fetchMovements,
  fetchReservations,
  postAction,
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
  type Phase3ConfirmBody,
  type Phase3PickTaskRow,
  type Phase3ReleaseBody,
  type Phase3StockFixture,
} from './helpers/phase3StockFixture'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales', 'audit_logs', 'shipping_carriers'],
}

test.describe.configure({ timeout: 180_000 })

const UNDO_PATH = '/api/audit_logs/audit-logs/actions/undo'

type PickRow = Phase3PickTaskRow

type PackingDetail = {
  id?: string
  status?: string
  salesShipmentId?: string | null
  labelStatus?: string | null
  labelRequestId?: string | null
  lines?: Array<{ quantityPicked?: string }>
}

type CommandBody = {
  ok?: boolean
  error?: string
  status?: string
  movementId?: string | null
  labelStatus?: string
  labelRequestId?: string
  shortQuantity?: string
}

type ReservationRow = {
  status: string
  quantity: number
  cancelled: boolean
}

type LabelAttempt = {
  labelRequestId: string
  outcome: string
  shipmentId: string | null
}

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

function databaseUrl(): string {
  try {
    const statePath = path.resolve(process.cwd(), '.ai/qa/ephemeral-env.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { databaseUrl?: string }
    if (state.databaseUrl) return state.databaseUrl
  } catch {
    // The ephemeral runner also injects DATABASE_URL for the Playwright process.
  }
  const fromEnv = process.env.DATABASE_URL?.trim()
  if (fromEnv) return fromEnv
  throw new Error('[internal] No databaseUrl for the ephemeral database')
}

async function withDatabase<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl() })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function postCommand<T>(
  request: APIRequestContext,
  token: string,
  commandPath: string,
  data: Record<string, unknown>,
): Promise<{ status: number; body: T | null; undoToken: string | null }> {
  const response = await apiRequest(request, 'POST', commandPath, {
    token,
    data,
    retryTransport: false,
  })
  const body = await readJsonSafe<T>(response)
  return { status: response.status(), body, undoToken: extractOperation(response)?.undoToken ?? null }
}

function balanceSnapshot(rows: Phase3BalanceRow[], fixture: Phase3StockFixture) {
  const source = balancesAt(rows, fixture.binId)
  const pack = balancesAt(rows, fixture.packLocationId)
  return {
    onHand: sumQuantity(rows, 'quantity_on_hand'),
    sourceOnHand: sumQuantity(source, 'quantity_on_hand'),
    sourceReserved: sumQuantity(source, 'quantity_reserved'),
    sourceAllocated: sumQuantity(source, 'quantity_allocated'),
    sourceAvailable:
      sumQuantity(source, 'quantity_on_hand')
      - sumQuantity(source, 'quantity_reserved')
      - sumQuantity(source, 'quantity_allocated'),
    packOnHand: sumQuantity(pack, 'quantity_on_hand'),
    packAllocated: sumQuantity(pack, 'quantity_allocated'),
  }
}

async function variantBalances(request: APIRequestContext, fixture: Phase3StockFixture, variantId: string) {
  return fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, variantId)
}

async function listedPicks(request: APIRequestContext, fixture: Phase3StockFixture, waveId: string): Promise<PickRow[]> {
  return readListed<PickRow>(
    request,
    fixture.adminToken,
    `/api/wms/pick-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=50&cacheBust=${Date.now()}`,
  )
}

async function fetchPackingTasks(request: APIRequestContext, fixture: Phase3StockFixture, waveId: string) {
  return readListed<{ id?: string; status?: string | null; label_status?: string | null }>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=20&cacheBust=${Date.now()}`,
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

async function reservationRow(orderId: string, variantId: string): Promise<ReservationRow | null> {
  return withDatabase(async (client) => {
    const result = await client.query<{ status: string; quantity: string; cancelled: boolean }>(
      `SELECT status, quantity::text AS quantity, order_cancelled_at IS NOT NULL AS cancelled
       FROM wms_inventory_reservations
       WHERE source_id = $1 AND catalog_variant_id = $2 AND deleted_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
      [orderId, variantId],
    )
    const row = result.rows[0]
    if (!row) return null
    return { status: row.status, quantity: toNumber(row.quantity), cancelled: row.cancelled }
  })
}

async function labelAttempts(packingTaskId: string): Promise<LabelAttempt[]> {
  return withDatabase(async (client) => {
    const result = await client.query<{ label_request_id: string; outcome: string; shipment_id: string | null }>(
      `SELECT label_request_id, outcome, shipment_id
       FROM carrier_label_purchase_attempts
       WHERE packing_task_id = $1
       ORDER BY created_at ASC`,
      [packingTaskId],
    )
    return result.rows.map((row) => ({
      labelRequestId: row.label_request_id,
      outcome: row.outcome,
      shipmentId: row.shipment_id,
    }))
  })
}

async function carrierShipmentCount(orderId: string): Promise<number> {
  return withDatabase(async (client) => {
    const result = await client.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM carrier_shipments WHERE order_id = $1 AND deleted_at IS NULL',
      [orderId],
    )
    return toNumber(result.rows[0]?.count)
  })
}

async function orderStatusId(
  request: APIRequestContext,
  value: 'confirmed' | 'canceled',
): Promise<string> {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', {
    token: superadminToken,
  })
  const body = await readJsonSafe<{ items?: Array<{ id?: string; value?: string | null }> }>(response)
  expect(response.ok(), `Failed GET order statuses: ${response.status()}`).toBeTruthy()
  return expectId(body?.items?.find((item) => item.value === value)?.id, `Missing order status "${value}"`)
}

async function setOrderStatus(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  orderId: string,
  statusEntryId: string,
): Promise<void> {
  const updated = await apiRequest(request, 'PUT', '/api/sales/orders', {
    token: fixture.adminToken,
    data: { id: orderId, statusEntryId },
  })
  const body = await readJsonSafe(updated)
  expect(updated.ok(), `Failed to set order status: ${updated.status()} ${JSON.stringify(body)}`).toBeTruthy()
}

async function releaseWave(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  label: string,
  orderIds: string[],
): Promise<{ waveId: string; pickTaskIds: string[] }> {
  const waveId = await createDraftWave(request, fixture, `${label} ${randomUUID().slice(0, 8)}`)
  const released = await postJson<Phase3ReleaseBody>(
    request,
    fixture.adminToken,
    `/api/wms/pick-waves/${waveId}/release`,
    {
      ...scopeBody(fixture),
      orderIds,
      idempotencyKey: `p3-${label}-${randomUUID()}`,
    },
  )
  expect(released.status, JSON.stringify(released.body)).toBe(200)
  return {
    waveId,
    pickTaskIds: (released.body?.pickTaskIds ?? []).filter((id): id is string => typeof id === 'string'),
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
    const released = await releaseWave(request, fixture, label, fixture.orderIds)
    return {
      fixture,
      waveId: released.waveId,
      pickTaskId: expectId(released.pickTaskIds[0], 'Release returned no pick task'),
    }
  } catch (error) {
    await disposeStockedWarehouse(request, fixture)
    throw error
  }
}

async function startPick(request: APIRequestContext, fixture: Phase3StockFixture, pickTaskId: string): Promise<void> {
  const started = await postCommand<CommandBody>(
    request,
    fixture.adminToken,
    `/api/wms/pick-tasks/${pickTaskId}/start`,
    scopeBody(fixture),
  )
  expect(started.status, JSON.stringify(started.body)).toBe(200)
}

async function confirmPick(request: APIRequestContext, fixture: Phase3StockFixture, pickTaskId: string): Promise<string> {
  const confirmed = await postCommand<Phase3ConfirmBody>(
    request,
    fixture.adminToken,
    `/api/wms/pick-tasks/${pickTaskId}/confirm`,
    scopeBody(fixture),
  )
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
  return expectId(confirmed.undoToken, 'Confirm did not issue an undo token')
}

async function waitForPacking(request: APIRequestContext, fixture: Phase3StockFixture, waveId: string): Promise<string> {
  let packingId = ''
  await expect.poll(async () => {
    const rows = await fetchPackingTasks(request, fixture, waveId)
    packingId = rows[0]?.id ?? ''
    return rows.length
  }, { timeout: 8_000, intervals: [250, 500, 1_000] }).toBe(1)
  return expectId(packingId, 'Missing packing task')
}

async function startAndComplete(request: APIRequestContext, fixture: Phase3StockFixture, packingTaskId: string): Promise<void> {
  const started = await postCommand<CommandBody>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks/${packingTaskId}/start`,
    scopeBody(fixture),
  )
  expect(started.status, JSON.stringify(started.body)).toBe(200)
  const completed = await postCommand<CommandBody>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks/${packingTaskId}/complete`,
    scopeBody(fixture),
  )
  expect(completed.status, JSON.stringify(completed.body)).toBe(200)
  expect(completed.body?.status).toBe('done')
}

async function waitForShipment(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<string> {
  let shipmentId = ''
  await expect.poll(async () => {
    const detail = await fetchPackingDetail(request, fixture, packingTaskId)
    shipmentId = detail.salesShipmentId ?? ''
    return shipmentId
  }, { timeout: 12_000, intervals: [250, 500, 1_000] }).not.toBe('')
  return shipmentId
}

async function prepareLabelPurchase(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  orderId: string,
  serviceCode: string,
): Promise<void> {
  const warehouse = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
    token: fixture.adminToken,
    data: {
      id: fixture.warehouseId,
      ...scopeBody(fixture),
      addressLine1: '1 Dock',
      city: 'Warsaw',
      postalCode: '00-001',
      country: 'PL',
    },
  })
  const warehouseBody = await readJsonSafe(warehouse)
  expect(warehouse.ok(), `Failed warehouse address: ${warehouse.status()} ${JSON.stringify(warehouseBody)}`).toBeTruthy()
  const order = await apiRequest(request, 'PUT', '/api/sales/orders', {
    token: fixture.adminToken,
    data: {
      id: orderId,
      shippingAddressSnapshot: {
        countryCode: 'PL',
        postalCode: '30-001',
        city: 'Krakow',
        line1: '2 Street',
      },
      shippingMethodSnapshot: {
        providerKey: 'mock_carrier',
        serviceCode,
        packages: [{ weightKg: 1, lengthCm: 10, widthCm: 10, heightCm: 10 }],
      },
    },
  })
  const orderBody = await readJsonSafe(order)
  expect(order.ok(), `Failed shipping snapshot: ${order.status()} ${JSON.stringify(orderBody)}`).toBeTruthy()
}

async function requestLabel(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<{ status: number; body: CommandBody | null }> {
  return postCommand<CommandBody>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks/${packingTaskId}/request-label`,
    scopeBody(fixture),
  )
}

async function waitForLabel(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
  labelStatus: string,
): Promise<PackingDetail> {
  let detail: PackingDetail = {}
  await expect.poll(async () => {
    detail = await fetchPackingDetail(request, fixture, packingTaskId)
    return detail.labelStatus ?? null
  }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe(labelStatus)
  return detail
}

test.describe('WMS phase 3 order cancellation and label races', () => {
  test('WMS-P3-INT-09 keeps packing done when a label request fails and the retry emits again', async ({ request }) => {
    const quantity = 3
    const released = await releaseOnePick(request, 'INT09', quantity)
    try {
      const { fixture, pickTaskId, waveId } = released
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      await confirmPick(request, fixture, pickTaskId)
      const packingTaskId = await waitForPacking(request, fixture, waveId)
      await startAndComplete(request, fixture, packingTaskId)
      await waitForShipment(request, fixture, packingTaskId)
      await prepareLabelPurchase(request, fixture, orderId, 'decline')
      const before = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)

      const first = await requestLabel(request, fixture, packingTaskId)
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      const firstRequestId = expectId(first.body?.labelRequestId, 'Missing label request')
      const failed = await waitForLabel(request, fixture, packingTaskId, 'failed')
      expect(failed.status).toBe('done')
      expect(failed.labelRequestId).toBe(firstRequestId)
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(before)

      const retry = await requestLabel(request, fixture, packingTaskId)
      expect(retry.status, JSON.stringify(retry.body)).toBe(200)
      const retryRequestId = expectId(retry.body?.labelRequestId, 'Retry returned no label request')
      expect(retryRequestId).not.toBe(firstRequestId)
      await waitForLabel(request, fixture, packingTaskId, 'failed')
      let attempts: LabelAttempt[] = []
      await expect.poll(async () => {
        attempts = await labelAttempts(packingTaskId)
        return attempts.filter((attempt) => attempt.outcome === 'declined').length
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe(2)
      expect(attempts.map((attempt) => attempt.labelRequestId)).toEqual([firstRequestId, retryRequestId])
      expect(await carrierShipmentCount(orderId)).toBe(0)
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(before)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-27 cancels open picks and releases the reservation', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT27', quantity)
    try {
      const { fixture, waveId, pickTaskId } = released
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const before = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(before.sourceOnHand).toBe(quantity)
      expect(await fetchPackingTasks(request, fixture, waveId)).toHaveLength(0)

      await setOrderStatus(request, fixture, orderId, await orderStatusId(request, 'canceled'))

      await expect.poll(async () => {
        const tasks = await listedPicks(request, fixture, waveId)
        return tasks.find((task) => task.id === pickTaskId)?.status ?? null
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe('cancelled')
      await expect.poll(async () => {
        return (await reservationRow(orderId, fixture.variantId))?.status ?? null
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe('released')
      const reservation = await reservationRow(orderId, fixture.variantId)
      expect(reservation?.quantity).toBe(0)
      expect(reservation?.cancelled).toBe(true)
      const after = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(after.onHand).toBe(before.onHand)
      expect(after.sourceReserved).toBe(0)
      expect(after.sourceAllocated).toBe(0)
      expect(await fetchPackingTasks(request, fixture, waveId)).toHaveLength(0)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-28 packs the picked quantity when a sibling pick is still open', async ({ request }) => {
    const lineQuantity = 3
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT28',
      quantity: lineQuantity,
      orderCount: 1,
      confirmOrders: false,
    })
    let secondProfileId: string | null = null
    try {
      const suffix = randomUUID().slice(0, 8)
      const secondVariantId = await createVariantFixture(request, fixture.adminToken, {
        productId: fixture.productId,
        name: `INT28 Variant B ${suffix}`,
        sku: `P3B-INT28-${suffix}`,
        isDefault: false,
      })
      secondProfileId = await createCrudFixture(request, fixture.adminToken, '/api/wms/inventory-profiles', {
        ...scopeBody(fixture),
        catalogProductId: fixture.productId,
        catalogVariantId: secondVariantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })
      await postAction(request, fixture.adminToken, '/api/wms/inventory/adjust', {
        ...scopeBody(fixture),
        warehouseId: fixture.warehouseId,
        locationId: fixture.binId,
        catalogVariantId: secondVariantId,
        delta: lineQuantity,
        reason: 'INT28 second variant',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: fixture.scope.userId,
      })
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      await createOrderLineFixture(request, fixture.adminToken, orderId, {
        productId: fixture.productId,
        productVariantId: secondVariantId,
        quantity: lineQuantity,
        name: `INT28 Line B ${suffix}`,
      })
      await setOrderStatus(request, fixture, orderId, await orderStatusId(request, 'confirmed'))
      await expect.poll(async () => {
        const reservations = await fetchReservations(request, fixture.adminToken, {
          sourceType: 'order',
          sourceId: orderId,
          status: 'active',
        })
        return reservations.length
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe(2)

      const released = await releaseWave(request, fixture, 'INT28', fixture.orderIds)
      const tasks = await listedPicks(request, fixture, released.waveId)
      const primary = tasks.find((task) => task.catalog_variant_id === fixture.variantId)
      const secondary = tasks.find((task) => task.catalog_variant_id === secondVariantId)
      const primaryId = expectId(primary?.id, 'Missing primary pick')
      const secondaryId = expectId(secondary?.id, 'Missing secondary pick')
      await confirmPick(request, fixture, primaryId)
      const packed = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)

      await setOrderStatus(request, fixture, orderId, await orderStatusId(request, 'canceled'))
      await expect.poll(async () => {
        const rows = await listedPicks(request, fixture, released.waveId)
        return rows.find((task) => task.id === secondaryId)?.status ?? null
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe('cancelled')
      const packingTaskId = await waitForPacking(request, fixture, released.waveId)
      const detail = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(detail.lines ?? []).toHaveLength(1)
      expect(toNumber(detail.lines?.[0]?.quantityPicked)).toBe(lineQuantity)
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(packed)
      const primaryReservation = await reservationRow(orderId, fixture.variantId)
      expect(primaryReservation?.status).toBe('active')
      expect(primaryReservation?.quantity).toBe(lineQuantity)
      const secondaryReservation = await reservationRow(orderId, secondVariantId)
      expect(secondaryReservation?.status).toBe('released')

      await setOrderStatus(request, fixture, orderId, await orderStatusId(request, 'canceled'))
      expect(await fetchPackingTasks(request, fixture, released.waveId)).toHaveLength(1)

      await startAndComplete(request, fixture, packingTaskId)
      await waitForShipment(request, fixture, packingTaskId)
      const shipped = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/packing-tasks/${packingTaskId}/ship`,
        scopeBody(fixture),
      )
      expect(shipped.status, JSON.stringify(shipped.body)).toBe(200)
      const afterShip = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(afterShip.packOnHand).toBe(0)
      const shipMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'ship',
      })
      expect(shipMovements).toHaveLength(1)
    } finally {
      if (secondProfileId) {
        await deleteGeneralEntityIfExists(request, fixture.adminToken, '/api/wms/inventory-profiles', secondProfileId)
      }
      await disposeStockedWarehouse(request, fixture)
    }
  })

  test('WMS-P3-INT-29 lets one label callback win and ignores a stale failure after retry', async ({ request }) => {
    const quantity = 2
    const released = await releaseOnePick(request, 'INT29', quantity)
    try {
      const { fixture, pickTaskId, waveId } = released
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      await confirmPick(request, fixture, pickTaskId)
      const packingTaskId = await waitForPacking(request, fixture, waveId)
      await startAndComplete(request, fixture, packingTaskId)
      await waitForShipment(request, fixture, packingTaskId)
      await prepareLabelPurchase(request, fixture, orderId, 'decline')
      const before = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)

      const [first, second] = await Promise.all([
        requestLabel(request, fixture, packingTaskId),
        requestLabel(request, fixture, packingTaskId),
      ])
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      const currentId = expectId(first.body?.labelRequestId, 'Missing label request')
      expect(second.body?.labelRequestId).toBe(currentId)
      const failed = await waitForLabel(request, fixture, packingTaskId, 'failed')
      expect(failed.status).toBe('done')
      expect(failed.labelRequestId).toBe(currentId)

      await prepareLabelPurchase(request, fixture, orderId, 'standard')
      const retry = await requestLabel(request, fixture, packingTaskId)
      expect(retry.status, JSON.stringify(retry.body)).toBe(200)
      const nextId = expectId(retry.body?.labelRequestId, 'Retry returned no label request')
      expect(nextId).not.toBe(currentId)
      const printed = await waitForLabel(request, fixture, packingTaskId, 'printed')
      expect(printed.status).toBe('done')
      expect(printed.labelRequestId).toBe(nextId)
      let attempts: LabelAttempt[] = []
      await expect.poll(async () => {
        attempts = await labelAttempts(packingTaskId)
        return attempts.find((attempt) => attempt.labelRequestId === nextId)?.outcome ?? null
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe('completed')
      expect(attempts.find((attempt) => attempt.labelRequestId === currentId)?.outcome).toBe('declined')
      expect(attempts.filter((attempt) => attempt.outcome === 'completed')).toHaveLength(1)
      expect(await carrierShipmentCount(orderId)).toBe(1)

      const stale = await requestLabel(request, fixture, packingTaskId)
      expect(stale.status, JSON.stringify(stale.body)).toBe(200)
      expect(stale.body?.labelRequestId).toBe(nextId)
      const stillPrinted = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(stillPrinted.labelStatus).toBe('printed')
      expect(stillPrinted.labelRequestId).toBe(nextId)
      expect(stillPrinted.status).toBe('done')
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(before)
      expect(await carrierShipmentCount(orderId)).toBe(1)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-30 releases an allocated reservation until a pick task exists', async ({ request }) => {
    const lineQuantity = 4
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT30',
      quantity: lineQuantity * 2,
      orderCount: 2,
      confirmOrders: true,
    })
    try {
      const firstOrderId = expectId(fixture.orderIds[0], 'Missing first order')
      const secondOrderId = expectId(fixture.orderIds[1], 'Missing second order')
      const firstReservations = await fetchReservations(request, fixture.adminToken, {
        sourceId: firstOrderId,
        status: 'active',
      })
      const secondReservations = await fetchReservations(request, fixture.adminToken, {
        sourceId: secondOrderId,
        status: 'active',
      })
      const firstReservationId = expectId(firstReservations[0]?.id, 'Missing first reservation')
      const secondReservationId = expectId(secondReservations[0]?.id, 'Missing second reservation')

      const allocated = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        '/api/wms/inventory/allocate',
        { ...scopeBody(fixture), reservationId: firstReservationId },
      )
      expect(allocated.status, JSON.stringify(allocated.body)).toBe(200)
      const released = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        '/api/wms/inventory/release',
        { ...scopeBody(fixture), reservationId: firstReservationId, reason: 'manual_release' },
      )
      expect(released.status, JSON.stringify(released.body)).toBe(200)
      const freed = await reservationRow(firstOrderId, fixture.variantId)
      expect(freed?.status).toBe('released')
      const restored = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(restored.sourceAllocated).toBe(0)
      expect(restored.sourceReserved).toBe(lineQuantity)
      expect(restored.sourceAvailable).toBe(lineQuantity)

      const wave = await releaseWave(request, fixture, 'INT30', [secondOrderId])
      expect(wave.pickTaskIds).toHaveLength(1)
      const held = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      const blocked = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        '/api/wms/inventory/release',
        { ...scopeBody(fixture), reservationId: secondReservationId, reason: 'manual_release' },
      )
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(409)
      expect(blocked.body?.error).toBe('release_blocked_by_wave')
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(held)
      const stillActive = await reservationRow(secondOrderId, fixture.variantId)
      expect(stillActive?.status).toBe('active')
      expect(stillActive?.quantity).toBe(lineQuantity)
    } finally {
      await disposeStockedWarehouse(request, fixture)
    }
  })

  test('WMS-P3-INT-31 shorts before and after cancellation and then blocks undo', async ({ request }) => {
    const requested = 5
    const picked = 2
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT31',
      quantity: requested * 2,
      orderCount: 2,
      confirmOrders: true,
    })
    try {
      const canceledStatusId = await orderStatusId(request, 'canceled')
      const wave = await releaseWave(request, fixture, 'INT31', fixture.orderIds)
      const tasks = await listedPicks(request, fixture, wave.waveId)
      expect(tasks).toHaveLength(2)
      const [first, second] = tasks
      const firstId = expectId(first?.id, 'Missing first pick')
      const secondId = expectId(second?.id, 'Missing second pick')
      const firstOrderId = expectId(first?.sales_order_id, 'Missing first order')
      const secondOrderId = expectId(second?.sales_order_id, 'Missing second order')

      await startPick(request, fixture, firstId)
      const shortedFirst = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${firstId}/short`,
        { ...scopeBody(fixture), quantityPicked: picked },
      )
      expect(shortedFirst.status, JSON.stringify(shortedFirst.body)).toBe(200)
      const firstUndo = expectId(shortedFirst.undoToken, 'Short did not issue an undo token')
      await setOrderStatus(request, fixture, firstOrderId, canceledStatusId)

      await startPick(request, fixture, secondId)
      await setOrderStatus(request, fixture, secondOrderId, canceledStatusId)
      await expect.poll(async () => (await reservationRow(secondOrderId, fixture.variantId))?.cancelled ?? false, {
        timeout: 12_000,
        intervals: [250, 500, 1_000],
      }).toBe(true)
      const shortedSecond = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${secondId}/short`,
        { ...scopeBody(fixture), quantityPicked: picked },
      )
      expect(shortedSecond.status, JSON.stringify(shortedSecond.body)).toBe(200)
      const secondUndo = expectId(shortedSecond.undoToken, 'Short did not issue an undo token')

      for (const orderId of [firstOrderId, secondOrderId]) {
        await expect.poll(async () => {
          const current = await reservationRow(orderId, fixture.variantId)
          return current?.cancelled === true && current.quantity === picked
        }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe(true)
        const reservation = await reservationRow(orderId, fixture.variantId)
        expect(reservation?.status).toBe('active')
      }
      const balances = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(balances.packOnHand).toBe(picked * 2)
      expect(balances.packAllocated).toBe(picked * 2)
      expect(balances.sourceAvailable).toBe((requested - picked) * 2)
      const packing = await fetchPackingTasks(request, fixture, wave.waveId)
      expect(packing).toHaveLength(2)

      for (const undoToken of [firstUndo, secondUndo]) {
        const undone = await postCommand<CommandBody>(request, fixture.adminToken, UNDO_PATH, { undoToken })
        expect(undone.status, JSON.stringify(undone.body)).toBe(409)
        expect(undone.body?.error).toBe('pick_undo_blocked')
      }
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(balances)
    } finally {
      await disposeStockedWarehouse(request, fixture)
    }
  })

  test('WMS-P3-INT-32 releases the reservation on a zero short after cancellation', async ({ request }) => {
    const quantity = 5
    const released = await releaseOnePick(request, 'INT32', quantity)
    try {
      const { fixture, waveId, pickTaskId } = released
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      await startPick(request, fixture, pickTaskId)
      await setOrderStatus(request, fixture, orderId, await orderStatusId(request, 'canceled'))
      await expect.poll(async () => (await reservationRow(orderId, fixture.variantId))?.cancelled ?? false, {
        timeout: 12_000,
        intervals: [250, 500, 1_000],
      }).toBe(true)
      const before = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(before.onHand).toBe(quantity)

      const idempotencyKey = `p3-int32-${randomUUID()}`
      const shorted = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${pickTaskId}/short`,
        { ...scopeBody(fixture), quantityPicked: 0, idempotencyKey },
      )
      expect(shorted.status, JSON.stringify(shorted.body)).toBe(200)
      expect(shorted.body?.movementId ?? null).toBeNull()
      expect(await fetchPackingTasks(request, fixture, waveId)).toHaveLength(0)
      const reservation = await reservationRow(orderId, fixture.variantId)
      expect(reservation?.status).toBe('released')
      const after = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(after.onHand).toBe(quantity)
      expect(after.sourceAvailable).toBe(quantity)
      expect(after.sourceReserved).toBe(0)
      expect(after.sourceAllocated).toBe(0)

      const replay = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${pickTaskId}/short`,
        { ...scopeBody(fixture), quantityPicked: 0, idempotencyKey },
      )
      expect(replay.status, JSON.stringify(replay.body)).toBe(200)
      expect(replay.body?.movementId ?? null).toBeNull()
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(after)
      expect(await fetchPackingTasks(request, fixture, waveId)).toHaveLength(0)
      const movements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'pick',
      })
      expect(movements).toHaveLength(0)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-33 leaves no live pick when cancellation races wave release', async ({ request }) => {
    const quantity = 4
    const fixture = await buildStockedWarehouse(request, {
      label: 'INT33',
      quantity,
      orderCount: 1,
      confirmOrders: true,
    })
    try {
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const waveId = await createDraftWave(request, fixture, `INT33 ${randomUUID().slice(0, 8)}`)
      const canceledStatusId = await orderStatusId(request, 'canceled')
      const [releaseResult, cancelResult] = await Promise.all([
        postCommand<Phase3ReleaseBody>(
          request,
          fixture.adminToken,
          `/api/wms/pick-waves/${waveId}/release`,
          {
            ...scopeBody(fixture),
            orderIds: [orderId],
            idempotencyKey: `p3-int33-${randomUUID()}`,
          },
        ),
        apiRequest(request, 'PUT', '/api/sales/orders', {
          token: fixture.adminToken,
          data: { id: orderId, statusEntryId: canceledStatusId },
        }),
      ])
      const cancelBody = await readJsonSafe(cancelResult)
      expect(cancelResult.ok(), `Failed cancel: ${cancelResult.status()} ${JSON.stringify(cancelBody)}`).toBeTruthy()
      expect([200, 422]).toContain(releaseResult.status)
      if (releaseResult.status === 422) expect(releaseResult.body?.error).toBe('order_not_reserved')

      await expect.poll(async () => {
        const tasks = await listedPicks(request, fixture, waveId)
        const live = tasks.some((task) => task.status === 'open' || task.status === 'in_progress' || task.status === 'done')
        const balances = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
        return !live && balances.sourceReserved === 0 && balances.sourceAllocated === 0 && balances.onHand === quantity
      }, { timeout: 15_000, intervals: [250, 500, 1_000] }).toBe(true)
    } finally {
      await disposeStockedWarehouse(request, fixture)
    }
  })

  test('WMS-P3-INT-34 purchases one label and keeps an ambiguous request from buying another', async ({ request }) => {
    const quantity = 2
    const released = await releaseOnePick(request, 'INT34', quantity)
    try {
      const { fixture, pickTaskId, waveId } = released
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      await confirmPick(request, fixture, pickTaskId)
      const packingTaskId = await waitForPacking(request, fixture, waveId)
      await startAndComplete(request, fixture, packingTaskId)
      await waitForShipment(request, fixture, packingTaskId)
      await prepareLabelPurchase(request, fixture, orderId, 'standard')

      const [first, second] = await Promise.all([
        requestLabel(request, fixture, packingTaskId),
        requestLabel(request, fixture, packingTaskId),
      ])
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      const labelRequestId = expectId(first.body?.labelRequestId, 'Missing label request')
      expect(second.body?.labelRequestId).toBe(labelRequestId)
      const printed = await waitForLabel(request, fixture, packingTaskId, 'printed')
      expect(printed.labelRequestId).toBe(labelRequestId)
      let attempts: LabelAttempt[] = []
      await expect.poll(async () => {
        attempts = await labelAttempts(packingTaskId)
        return attempts.length === 1 && attempts[0]?.outcome === 'completed'
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe(true)
      expect(await carrierShipmentCount(orderId)).toBe(1)

      const replay = await requestLabel(request, fixture, packingTaskId)
      expect(replay.body?.labelRequestId).toBe(labelRequestId)
      expect(await carrierShipmentCount(orderId)).toBe(1)
      expect((await labelAttempts(packingTaskId))).toHaveLength(1)

      const ambiguousOrder = await buildStockedWarehouse(request, {
        label: 'INT34B',
        quantity,
        orderCount: 1,
        confirmOrders: true,
      })
      try {
        const ambiguousReleased = await releaseWave(request, ambiguousOrder, 'INT34B', ambiguousOrder.orderIds)
        const ambiguousPick = expectId(ambiguousReleased.pickTaskIds[0], 'Missing ambiguous pick')
        await confirmPick(request, ambiguousOrder, ambiguousPick)
        const ambiguousPacking = await waitForPacking(request, ambiguousOrder, ambiguousReleased.waveId)
        await startAndComplete(request, ambiguousOrder, ambiguousPacking)
        await waitForShipment(request, ambiguousOrder, ambiguousPacking)
        const ambiguousOrderId = expectId(ambiguousOrder.orderIds[0], 'Missing ambiguous order')

        const requested = await requestLabel(request, ambiguousOrder, ambiguousPacking)
        expect(requested.status, JSON.stringify(requested.body)).toBe(200)
        const pendingId = expectId(requested.body?.labelRequestId, 'Missing pending label request')
        await expect.poll(async () => {
          const rows = await labelAttempts(ambiguousPacking)
          return rows.find((attempt) => attempt.labelRequestId === pendingId)?.outcome ?? null
        }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe('ambiguous')
        const again = await requestLabel(request, ambiguousOrder, ambiguousPacking)
        expect(again.body?.labelRequestId).toBe(pendingId)
        const detail = await fetchPackingDetail(request, ambiguousOrder, ambiguousPacking)
        expect(detail.labelStatus).toBe('requested')
        expect(await carrierShipmentCount(ambiguousOrderId)).toBe(0)
        expect(await labelAttempts(ambiguousPacking)).toHaveLength(1)
      } finally {
        await disposeStockedWarehouse(request, ambiguousOrder)
      }
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-35 blocks confirm undo after cancellation while packing is still open', async ({ request }) => {
    const quantity = 3
    const released = await releaseOnePick(request, 'INT35', quantity)
    try {
      const { fixture, waveId, pickTaskId } = released
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const undoToken = await confirmPick(request, fixture, pickTaskId)
      const packingTaskId = await waitForPacking(request, fixture, waveId)
      const packed = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(packed.packAllocated).toBe(quantity)

      await setOrderStatus(request, fixture, orderId, await orderStatusId(request, 'canceled'))
      await expect.poll(async () => (await reservationRow(orderId, fixture.variantId))?.cancelled ?? false, {
        timeout: 12_000,
        intervals: [250, 500, 1_000],
      }).toBe(true)

      const undone = await postCommand<CommandBody>(request, fixture.adminToken, UNDO_PATH, { undoToken })
      expect(undone.status, JSON.stringify(undone.body)).toBe(409)
      expect(undone.body?.error).toBe('pick_undo_blocked')
      const packing = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(packing.status).toBe('open')
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(packed)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })
})
