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
  fetchPickTasks,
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
  dependsOnModules: ['wms', 'catalog', 'sales', 'audit_logs'],
}

test.describe.configure({ timeout: 180_000 })

const UNDO_PATH = '/api/audit_logs/audit-logs/actions/undo'

type PickRow = Phase3PickTaskRow & {
  movement_attempt?: number | string | null
}

type PackingListRow = {
  id?: string
  status?: string | null
  pick_wave_id?: string | null
  sales_shipment_id?: string | null
}

type PackingLine = {
  pickTaskId?: string
  catalogVariantId?: string
  quantityPicked?: string
}

type PackingDetail = {
  id?: string
  status?: string
  salesShipmentId?: string | null
  lines?: PackingLine[]
}

type CommandBody = {
  ok?: boolean
  error?: string
  status?: string
  movementId?: string | null
  shortQuantity?: string
}

type ReleasedPick = {
  fixture: Phase3StockFixture
  waveId: string
  pickTaskId: string
}

type TwoPickRelease = {
  fixture: Phase3StockFixture
  secondVariantId: string
  secondProfileId: string
  waveId: string
  primary: PickRow
  secondary: PickRow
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

async function undoByToken(
  request: APIRequestContext,
  token: string,
  undoToken: string,
): Promise<{ status: number; body: CommandBody | null }> {
  const undone = await postCommand<CommandBody>(request, token, UNDO_PATH, { undoToken })
  return { status: undone.status, body: undone.body }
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

async function waitForPick(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  waveId: string,
  pickTaskId: string,
  status: string,
): Promise<PickRow> {
  let match: PickRow | undefined
  await expect.poll(async () => {
    match = (await listedPicks(request, fixture, waveId)).find((task) => task.id === pickTaskId)
    return match?.status ?? null
  }, { timeout: 8_000, intervals: [250, 500, 1_000] }).toBe(status)
  return match as PickRow
}

async function fetchPackingTasks(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  waveId: string,
): Promise<PackingListRow[]> {
  return readListed<PackingListRow>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=20&cacheBust=${Date.now()}`,
  )
}

async function waitForPacking(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  waveId: string,
): Promise<PackingListRow> {
  let rows: PackingListRow[] = []
  await expect.poll(async () => {
    rows = await fetchPackingTasks(request, fixture, waveId)
    return rows.length
  }, { timeout: 8_000, intervals: [250, 500, 1_000] }).toBe(1)
  return rows[0] as PackingListRow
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

async function packingDeleted(packingTaskId: string): Promise<boolean> {
  return withDatabase(async (client) => {
    const result = await client.query<{ deleted: boolean; status: string }>(
      'SELECT deleted_at IS NOT NULL AS deleted, status FROM wms_packing_tasks WHERE id = $1',
      [packingTaskId],
    )
    return result.rows[0]?.deleted === true
  })
}

async function waveStatus(waveId: string): Promise<string | null> {
  return withDatabase(async (client) => {
    const result = await client.query<{ status: string }>(
      'SELECT status FROM wms_pick_waves WHERE id = $1',
      [waveId],
    )
    return result.rows[0]?.status ?? null
  })
}

async function shipmentCount(orderId: string): Promise<number> {
  return withDatabase(async (client) => {
    const result = await client.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM sales_shipments WHERE order_id = $1 AND deleted_at IS NULL',
      [orderId],
    )
    return toNumber(result.rows[0]?.count)
  })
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

async function confirmPick(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  pickTaskId: string,
): Promise<{ movementId: string; undoToken: string }> {
  const confirmed = await postCommand<Phase3ConfirmBody>(
    request,
    fixture.adminToken,
    `/api/wms/pick-tasks/${pickTaskId}/confirm`,
    scopeBody(fixture),
  )
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
  expect(confirmed.body?.status).toBe('done')
  return {
    movementId: expectId(confirmed.body?.movementId, 'Confirm returned no movement'),
    undoToken: expectId(confirmed.undoToken, 'Confirm did not issue an undo token'),
  }
}

async function confirmOrder(request: APIRequestContext, fixture: Phase3StockFixture): Promise<void> {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', {
    token: superadminToken,
  })
  const body = await readJsonSafe<{ items?: Array<{ id?: string; value?: string | null }> }>(response)
  expect(response.ok(), `Failed GET order statuses: ${response.status()}`).toBeTruthy()
  const statusId = expectId(
    body?.items?.find((item) => item.value === 'confirmed')?.id,
    'Missing confirmed order status',
  )
  const orderId = expectId(fixture.orderIds[0], 'Missing order')
  const confirmed = await apiRequest(request, 'PUT', '/api/sales/orders', {
    token: fixture.adminToken,
    data: { id: orderId, statusEntryId: statusId },
  })
  const confirmedBody = await readJsonSafe(confirmed)
  expect(confirmed.ok(), `Failed confirm order: ${confirmed.status()} ${JSON.stringify(confirmedBody)}`).toBeTruthy()
}

async function releaseTwoPicks(
  request: APIRequestContext,
  label: string,
  lineQuantity: number,
): Promise<TwoPickRelease> {
  const fixture = await buildStockedWarehouse(request, {
    label,
    quantity: lineQuantity,
    orderCount: 1,
    confirmOrders: false,
  })
  let secondProfileId: string | null = null
  try {
    const suffix = randomUUID().slice(0, 8)
    const secondVariantId = await createVariantFixture(request, fixture.adminToken, {
      productId: fixture.productId,
      name: `${label} Variant B ${suffix}`,
      sku: `P3B-${label}-${suffix}`,
      isDefault: false,
    })
    secondProfileId = await createCrudFixture(request, fixture.adminToken, '/api/wms/inventory-profiles', {
      organizationId: fixture.scope.organizationId,
      tenantId: fixture.scope.tenantId,
      catalogProductId: fixture.productId,
      catalogVariantId: secondVariantId,
      defaultUom: 'pcs',
      defaultStrategy: 'fifo',
    })
    await postAction(request, fixture.adminToken, '/api/wms/inventory/adjust', {
      organizationId: fixture.scope.organizationId,
      tenantId: fixture.scope.tenantId,
      warehouseId: fixture.warehouseId,
      locationId: fixture.binId,
      catalogVariantId: secondVariantId,
      delta: lineQuantity,
      reason: `${label} second variant`,
      referenceType: 'manual',
      referenceId: randomUUID(),
      performedBy: fixture.scope.userId,
    })
    const orderId = expectId(fixture.orderIds[0], 'Missing order')
    await createOrderLineFixture(request, fixture.adminToken, orderId, {
      productId: fixture.productId,
      productVariantId: secondVariantId,
      quantity: lineQuantity,
      name: `${label} Line B ${suffix}`,
    })
    await confirmOrder(request, fixture)
    await expect.poll(async () => {
      const reservations = await fetchReservations(request, fixture.adminToken, {
        sourceType: 'order',
        sourceId: orderId,
        status: 'active',
      })
      const primary = reservations.find((row) => row.catalog_variant_id === fixture.variantId)
      const secondary = reservations.find((row) => row.catalog_variant_id === secondVariantId)
      return toNumber(primary?.quantity) === lineQuantity && toNumber(secondary?.quantity) === lineQuantity
    }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBe(true)

    const waveId = await createDraftWave(request, fixture, `${label} ${suffix}`)
    const released = await postJson<Phase3ReleaseBody>(
      request,
      fixture.adminToken,
      `/api/wms/pick-waves/${waveId}/release`,
      {
        ...scopeBody(fixture),
        orderIds: fixture.orderIds,
        idempotencyKey: `p3-${label}-${suffix}`,
      },
    )
    expect(released.status, JSON.stringify(released.body)).toBe(200)
    expect(released.body?.pickTaskIds ?? []).toHaveLength(2)
    let tasks: PickRow[] = []
    await expect.poll(async () => {
      tasks = await listedPicks(request, fixture, waveId)
      return tasks.length
    }, { timeout: 8_000, intervals: [250, 500, 1_000] }).toBe(2)
    const primary = tasks.find((task) => task.catalog_variant_id === fixture.variantId)
    const secondary = tasks.find((task) => task.catalog_variant_id === secondVariantId)
    return {
      fixture,
      secondVariantId,
      secondProfileId,
      waveId,
      primary: { ...primary, id: expectId(primary?.id, 'Missing primary pick') },
      secondary: { ...secondary, id: expectId(secondary?.id, 'Missing secondary pick') },
    }
  } catch (error) {
    if (secondProfileId) {
      await deleteGeneralEntityIfExists(request, fixture.adminToken, '/api/wms/inventory-profiles', secondProfileId)
    }
    await disposeStockedWarehouse(request, fixture)
    throw error
  }
}

async function disposeTwoPicks(request: APIRequestContext, released: TwoPickRelease | null): Promise<void> {
  if (!released) return
  await deleteGeneralEntityIfExists(
    request,
    released.fixture.adminToken,
    '/api/wms/inventory-profiles',
    released.secondProfileId,
  )
  await disposeStockedWarehouse(request, released.fixture)
}

async function startAndComplete(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<string | null> {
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
  return completed.undoToken
}

async function waitForLinkedShipment(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<string> {
  let shipmentId: string | null = null
  await expect.poll(async () => {
    const detail = await fetchPackingDetail(request, fixture, packingTaskId)
    shipmentId = detail.salesShipmentId ?? null
    return shipmentId
  }, { timeout: 12_000, intervals: [300, 600, 1_000] }).toBeTruthy()
  return expectId(shipmentId, 'Packing never linked a shipment')
}

function linePickIds(detail: PackingDetail): string[] {
  return (detail.lines ?? []).map((line) => expectId(line.pickTaskId, 'Packing line has no pick'))
}

test.describe('WMS phase 3 pick undo and concurrent packing', () => {
  test('WMS-P3-INT-13 undoes the confirm that opened packing and confirms again on a new movement', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT13', quantity)
    try {
      const { fixture, waveId, pickTaskId } = released
      const firstConfirm = await confirmPick(request, fixture, pickTaskId)
      const firstPacking = await waitForPacking(request, fixture, waveId)
      const firstPackingId = expectId(firstPacking.id, 'Confirm did not create packing')
      const packed = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(packed.packOnHand).toBe(quantity)
      expect(packed.packAllocated).toBe(quantity)

      const undone = await undoByToken(request, fixture.adminToken, firstConfirm.undoToken)
      expect(undone.status, JSON.stringify(undone.body)).toBe(200)
      const reopened = await waitForPick(request, fixture, waveId, pickTaskId, 'open')
      expect(Number(reopened.movement_attempt)).toBe(2)
      expect(toNumber(reopened.quantity_picked)).toBe(0)
      await expect.poll(async () => (await fetchPackingTasks(request, fixture, waveId)).length, {
        timeout: 8_000,
        intervals: [250, 500, 1_000],
      }).toBe(0)
      expect(await packingDeleted(firstPackingId)).toBe(true)
      const restored = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      expect(restored.packOnHand).toBe(0)
      expect(restored.sourceAllocated).toBe(quantity)

      const secondConfirm = await confirmPick(request, fixture, pickTaskId)
      expect(secondConfirm.movementId).not.toBe(firstConfirm.movementId)
      const secondPacking = await waitForPacking(request, fixture, waveId)
      expect(secondPacking.id).not.toBe(firstPackingId)
      const movements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'pick',
      })
      const movementIds = movements.map((row) => row.id)
      expect(movementIds).toContain(firstConfirm.movementId)
      expect(movementIds).toContain(secondConfirm.movementId)
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(packed)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-14 keeps the first short movement when the same quantity is shorted again', async ({ request }) => {
    const requested = 5
    const picked = 2
    const released = await releaseOnePick(request, 'INT14', requested)
    try {
      const { fixture, waveId, pickTaskId } = released
      const first = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${pickTaskId}/short`,
        { ...scopeBody(fixture), quantityPicked: picked },
      )
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      const firstMovementId = expectId(first.body?.movementId, 'Short returned no movement')
      const firstUndoToken = expectId(first.undoToken, 'Short did not issue an undo token')

      const undone = await undoByToken(request, fixture.adminToken, firstUndoToken)
      expect(undone.status, JSON.stringify(undone.body)).toBe(200)
      const reopened = await waitForPick(request, fixture, waveId, pickTaskId, 'open')
      expect(Number(reopened.movement_attempt)).toBe(2)

      const second = await postJson<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${pickTaskId}/short`,
        { ...scopeBody(fixture), quantityPicked: picked },
      )
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      const secondMovementId = expectId(second.body?.movementId, 'Second short returned no movement')
      expect(secondMovementId).not.toBe(firstMovementId)
      const movements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'pick',
      })
      const movementIds = movements.map((row) => row.id)
      expect(movementIds).toContain(firstMovementId)
      expect(movementIds).toContain(secondMovementId)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-15 blocks confirm undo after packing is done and leaves the shipment', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT15', quantity)
    try {
      const { fixture, waveId, pickTaskId } = released
      const confirmed = await confirmPick(request, fixture, pickTaskId)
      const packing = await waitForPacking(request, fixture, waveId)
      const packingTaskId = expectId(packing.id, 'Confirm did not create packing')
      const completeUndoToken = await startAndComplete(request, fixture, packingTaskId)
      expect(completeUndoToken).toBeNull()
      const shipmentId = await waitForLinkedShipment(request, fixture, packingTaskId)
      const before = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)

      const undone = await undoByToken(request, fixture.adminToken, confirmed.undoToken)
      expect(undone.status, JSON.stringify(undone.body)).toBe(409)
      expect(undone.body?.error).toBe('pick_undo_blocked')
      const detail = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(detail.status).toBe('done')
      expect(detail.salesShipmentId).toBe(shipmentId)
      expect(await packingDeleted(packingTaskId)).toBe(false)
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(before)
      expect(await shipmentCount(expectId(fixture.orderIds[0], 'Missing order'))).toBe(1)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-17 creates one packing task when the last two picks confirm together', async ({ request }) => {
    const released = await releaseTwoPicks(request, 'INT17', 4)
    try {
      const { fixture, waveId, primary, secondary } = released
      const [first, second] = await Promise.all([
        postCommand<Phase3ConfirmBody>(request, fixture.adminToken, `/api/wms/pick-tasks/${primary.id}/confirm`, scopeBody(fixture)),
        postCommand<Phase3ConfirmBody>(request, fixture.adminToken, `/api/wms/pick-tasks/${secondary.id}/confirm`, scopeBody(fixture)),
      ])
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      await waitForPick(request, fixture, waveId, expectId(primary.id, 'Missing primary pick'), 'done')
      await waitForPick(request, fixture, waveId, expectId(secondary.id, 'Missing secondary pick'), 'done')
      const packing = await waitForPacking(request, fixture, waveId)
      const detail = await fetchPackingDetail(request, fixture, expectId(packing.id, 'Missing packing task'))
      expect(linePickIds(detail).sort()).toEqual([primary.id, secondary.id].sort())
    } finally {
      await disposeTwoPicks(request, released)
    }
  })

  test('WMS-P3-INT-18 lets complete or confirm undo win, and only one of them', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT18', quantity)
    try {
      const { fixture, waveId, pickTaskId } = released
      const confirmed = await confirmPick(request, fixture, pickTaskId)
      const packing = await waitForPacking(request, fixture, waveId)
      const packingTaskId = expectId(packing.id, 'Confirm did not create packing')
      const started = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/packing-tasks/${packingTaskId}/start`,
        scopeBody(fixture),
      )
      expect(started.status, JSON.stringify(started.body)).toBe(200)
      const before = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      const orderId = expectId(fixture.orderIds[0], 'Missing order')

      const [completed, undone] = await Promise.all([
        postCommand<CommandBody>(
          request,
          fixture.adminToken,
          `/api/wms/packing-tasks/${packingTaskId}/complete`,
          scopeBody(fixture),
        ),
        postCommand<CommandBody>(request, fixture.adminToken, UNDO_PATH, { undoToken: confirmed.undoToken }),
      ])
      const deleted = await packingDeleted(packingTaskId)
      if (deleted) {
        expect(undone.status, JSON.stringify(undone.body)).toBe(200)
        expect(completed.status, JSON.stringify(completed.body)).not.toBe(200)
        await new Promise((resolve) => setTimeout(resolve, 2_000))
        expect(await shipmentCount(orderId)).toBe(0)
        expect(await fetchPackingTasks(request, fixture, waveId)).toHaveLength(0)
        const after = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
        expect(after.packOnHand).toBe(0)
        expect(after.sourceAllocated).toBe(quantity)
      } else {
        expect(completed.status, JSON.stringify(completed.body)).toBe(200)
        expect(completed.undoToken).toBeNull()
        expect(undone.status, JSON.stringify(undone.body)).toBe(409)
        expect(undone.body?.error).toBe('pick_undo_blocked')
        const detail = await fetchPackingDetail(request, fixture, packingTaskId)
        expect(detail.status).toBe('done')
        expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(before)
      }
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-19 keeps one packing task per wave and blocks short undo after the remainder is picked', async ({ request }) => {
    const lineQuantity = 4
    const picked = 1
    const released = await releaseTwoPicks(request, 'INT19', lineQuantity)
    let secondWaveId: string | null = null
    try {
      const { fixture, waveId, primary, secondary } = released
      const shorted = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${primary.id}/short`,
        { ...scopeBody(fixture), quantityPicked: picked },
      )
      expect(shorted.status, JSON.stringify(shorted.body)).toBe(200)
      const shortUndoToken = expectId(shorted.undoToken, 'Short did not issue an undo token')
      await waitForPick(request, fixture, waveId, expectId(primary.id, 'Missing primary pick'), 'short')

      secondWaveId = await createDraftWave(request, fixture, `INT19-B ${randomUUID().slice(0, 8)}`)
      const secondRelease = await postJson<Phase3ReleaseBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-waves/${secondWaveId}/release`,
        {
          ...scopeBody(fixture),
          orderIds: fixture.orderIds,
          idempotencyKey: `p3-INT19-b-${randomUUID()}`,
        },
      )
      expect(secondRelease.status, JSON.stringify(secondRelease.body)).toBe(200)
      const secondPickId = expectId(secondRelease.body?.pickTaskIds?.[0], 'Second wave returned no pick')
      expect(secondRelease.body?.pickTaskIds ?? []).toHaveLength(1)
      const openPickId = expectId(secondary.id, 'Missing open pick')

      const [firstConfirm, secondConfirm] = await Promise.all([
        postCommand<Phase3ConfirmBody>(request, fixture.adminToken, `/api/wms/pick-tasks/${openPickId}/confirm`, scopeBody(fixture)),
        postCommand<Phase3ConfirmBody>(request, fixture.adminToken, `/api/wms/pick-tasks/${secondPickId}/confirm`, scopeBody(fixture)),
      ])
      expect(firstConfirm.status, JSON.stringify(firstConfirm.body)).toBe(200)
      expect(secondConfirm.status, JSON.stringify(secondConfirm.body)).toBe(200)
      const firstPacking = await waitForPacking(request, fixture, waveId)
      const secondPacking = await waitForPacking(request, fixture, secondWaveId)
      expect(firstPacking.id).not.toBe(secondPacking.id)
      const firstDetail = await fetchPackingDetail(request, fixture, expectId(firstPacking.id, 'Missing first packing'))
      const secondDetail = await fetchPackingDetail(request, fixture, expectId(secondPacking.id, 'Missing second packing'))
      const firstWavePickIds = (await fetchPickTasks(request, fixture.adminToken, waveId)).map((task) => task.id)
      const secondWavePickIds = (await fetchPickTasks(request, fixture.adminToken, secondWaveId)).map((task) => task.id)
      expect(linePickIds(firstDetail).every((id) => firstWavePickIds.includes(id))).toBe(true)
      expect(linePickIds(secondDetail).every((id) => secondWavePickIds.includes(id))).toBe(true)
      expect(linePickIds(firstDetail).some((id) => secondWavePickIds.includes(id))).toBe(false)
      expect(linePickIds(secondDetail)).toEqual([secondPickId])

      const beforePrimary = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      const beforeSecondary = balanceSnapshot(await variantBalances(request, fixture, released.secondVariantId), fixture)
      const firstWaveBefore = await waveStatus(waveId)
      const secondWaveBefore = await waveStatus(secondWaveId)
      const undone = await undoByToken(request, fixture.adminToken, shortUndoToken)
      expect(undone.status, JSON.stringify(undone.body)).toBe(409)
      expect(undone.body?.error).toBe('pick_undo_blocked')
      expect(await waveStatus(waveId)).toBe(firstWaveBefore)
      expect(await waveStatus(secondWaveId)).toBe(secondWaveBefore)
      expect(await packingDeleted(expectId(firstPacking.id, 'Missing first packing'))).toBe(false)
      expect(await packingDeleted(expectId(secondPacking.id, 'Missing second packing'))).toBe(false)
      expect((await waitForPick(request, fixture, secondWaveId, secondPickId, 'done')).status).toBe('done')
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(beforePrimary)
      expect(balanceSnapshot(await variantBalances(request, fixture, released.secondVariantId), fixture)).toEqual(beforeSecondary)
    } finally {
      await disposeTwoPicks(request, released)
    }
  })

  test('WMS-P3-INT-20 undoes a cancel while packing is open and confirms a new packing task', async ({ request }) => {
    const lineQuantity = 4
    const released = await releaseTwoPicks(request, 'INT20', lineQuantity)
    try {
      const { fixture, waveId, primary, secondary } = released
      await confirmPick(request, fixture, expectId(primary.id, 'Missing confirmed pick'))
      const cancelled = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${secondary.id}/cancel`,
        scopeBody(fixture),
      )
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
      const cancelUndoToken = expectId(cancelled.undoToken, 'Cancel did not issue an undo token')
      const packing = await waitForPacking(request, fixture, waveId)
      const packingTaskId = expectId(packing.id, 'Cancel did not create packing')
      expect(packing.status).toBe('open')

      const undone = await undoByToken(request, fixture.adminToken, cancelUndoToken)
      expect(undone.status, JSON.stringify(undone.body)).toBe(200)
      const reopened = await waitForPick(request, fixture, waveId, expectId(secondary.id, 'Missing cancelled pick'), 'open')
      expect(toNumber(reopened.quantity_picked)).toBe(0)
      const secondaryBalances = balanceSnapshot(
        await variantBalances(request, fixture, released.secondVariantId),
        fixture,
      )
      expect(secondaryBalances.sourceAllocated).toBe(lineQuantity)
      expect(secondaryBalances.sourceReserved).toBe(0)
      await expect.poll(async () => (await fetchPackingTasks(request, fixture, waveId)).length, {
        timeout: 8_000,
        intervals: [250, 500, 1_000],
      }).toBe(0)
      expect(await packingDeleted(packingTaskId)).toBe(true)

      await confirmPick(request, fixture, expectId(secondary.id, 'Missing reopened pick'))
      const nextPacking = await waitForPacking(request, fixture, waveId)
      expect(nextPacking.id).not.toBe(packingTaskId)
      const detail = await fetchPackingDetail(request, fixture, expectId(nextPacking.id, 'Missing replacement packing'))
      expect(linePickIds(detail)).toContain(secondary.id)
    } finally {
      await disposeTwoPicks(request, released)
    }
  })

  test('WMS-P3-INT-21 blocks cancel undo after packing is done', async ({ request }) => {
    const lineQuantity = 4
    const released = await releaseTwoPicks(request, 'INT21', lineQuantity)
    try {
      const { fixture, waveId, primary, secondary } = released
      await confirmPick(request, fixture, expectId(primary.id, 'Missing confirmed pick'))
      const cancelled = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${secondary.id}/cancel`,
        scopeBody(fixture),
      )
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
      const cancelUndoToken = expectId(cancelled.undoToken, 'Cancel did not issue an undo token')
      const packing = await waitForPacking(request, fixture, waveId)
      const packingTaskId = expectId(packing.id, 'Cancel did not create packing')
      const completeUndoToken = await startAndComplete(request, fixture, packingTaskId)
      expect(completeUndoToken).toBeNull()
      const beforePrimary = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)
      const beforeSecondary = balanceSnapshot(await variantBalances(request, fixture, released.secondVariantId), fixture)

      const undone = await undoByToken(request, fixture.adminToken, cancelUndoToken)
      expect(undone.status, JSON.stringify(undone.body)).toBe(409)
      expect(undone.body?.error).toBe('pick_undo_blocked')
      const detail = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(detail.status).toBe('done')
      expect(await packingDeleted(packingTaskId)).toBe(false)
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(beforePrimary)
      expect(balanceSnapshot(await variantBalances(request, fixture, released.secondVariantId), fixture)).toEqual(beforeSecondary)
    } finally {
      await disposeTwoPicks(request, released)
    }
  })

  test('WMS-P3-INT-26 blocks cancel undo after another wave confirms that quantity', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT26', quantity)
    try {
      const { fixture, pickTaskId } = released
      const cancelled = await postCommand<CommandBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${pickTaskId}/cancel`,
        scopeBody(fixture),
      )
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
      const cancelUndoToken = expectId(cancelled.undoToken, 'Cancel did not issue an undo token')
      await waitForPick(request, fixture, released.waveId, pickTaskId, 'cancelled')

      const secondWaveId = await createDraftWave(request, fixture, `INT26-B ${randomUUID().slice(0, 8)}`)
      const secondRelease = await postJson<Phase3ReleaseBody>(
        request,
        fixture.adminToken,
        `/api/wms/pick-waves/${secondWaveId}/release`,
        {
          ...scopeBody(fixture),
          orderIds: fixture.orderIds,
          idempotencyKey: `p3-INT26-b-${randomUUID()}`,
        },
      )
      expect(secondRelease.status, JSON.stringify(secondRelease.body)).toBe(200)
      const secondPickId = expectId(secondRelease.body?.pickTaskIds?.[0], 'Second wave returned no pick')
      await confirmPick(request, fixture, secondPickId)
      await waitForPick(request, fixture, secondWaveId, secondPickId, 'done')
      const before = balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)

      const undone = await undoByToken(request, fixture.adminToken, cancelUndoToken)
      expect(undone.status, JSON.stringify(undone.body)).toBe(409)
      expect(undone.body?.error).toBe('pick_undo_blocked')
      expect((await waitForPick(request, fixture, secondWaveId, secondPickId, 'done')).status).toBe('done')
      expect(balanceSnapshot(await variantBalances(request, fixture, fixture.variantId), fixture)).toEqual(before)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })
})
