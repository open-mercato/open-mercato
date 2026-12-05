import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { Client } from 'pg'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { fetchMovements, toNumber } from './helpers/wmsFixtures'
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
  type Phase3ReleaseBody,
  type Phase3StockFixture,
} from './helpers/phase3StockFixture'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales'],
}

test.describe.configure({ timeout: 120_000 })

type JsonBody = { error?: string; code?: string; ok?: boolean; id?: string; status?: string }

type PackingLine = {
  catalogVariantId?: string
  quantityPacked?: string
  quantityPicked?: string
}

type PackingDetail = {
  id?: string
  status?: string
  salesShipmentId?: string | null
  lines?: PackingLine[]
}

type OrderLineRow = {
  id?: string
  product_variant_id?: string | null
  productVariantId?: string | null
  quantity?: number | string | null
  fulfilled_quantity?: number | string | null
  fulfilledQuantity?: number | string | null
  currency_code?: string | null
}

type ReleasedPick = {
  fixture: Phase3StockFixture
  waveId: string
  pickTaskId: string
}

type OpenPack = ReleasedPick & { packingTaskId: string }

const PAUSE_TRIGGER = 'wms_p3_int22_pause_link'
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function scopeBody(fixture: Phase3StockFixture) {
  return {
    organizationId: fixture.scope.organizationId,
    tenantId: fixture.scope.tenantId,
  }
}

function failureCode(body: JsonBody | null): string | undefined {
  return body?.error ?? body?.code
}

type StoredShipment = {
  id: string
  wmsPackingTaskId: string | null
  notes: string | null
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

async function fetchPackingTasks(request: APIRequestContext, fixture: Phase3StockFixture, waveId: string) {
  return readListed<{ id?: string }>(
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

async function confirmReleasedPick(request: APIRequestContext, released: ReleasedPick): Promise<string> {
  const confirmed = await postJson<Phase3ConfirmBody>(
    request,
    released.fixture.adminToken,
    `/api/wms/pick-tasks/${released.pickTaskId}/confirm`,
    scopeBody(released.fixture),
  )
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
  const packing = await fetchPackingTasks(request, released.fixture, released.waveId)
  expect(packing).toHaveLength(1)
  return expectId(packing[0]?.id, 'Confirm did not create a packing task')
}

async function startAndComplete(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
  timeout = 30_000,
): Promise<void> {
  const started = await postJson<{ error?: string }>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks/${packingTaskId}/start`,
    scopeBody(fixture),
  )
  expect(started.status, JSON.stringify(started.body)).toBe(200)
  const response = await apiRequest(request, 'POST', `/api/wms/packing-tasks/${packingTaskId}/complete`, {
    token: fixture.adminToken,
    data: scopeBody(fixture),
    timeout,
    retryTransport: false,
  })
  const body = await readJsonSafe<{ status?: string; error?: string }>(response)
  expect(response.status(), JSON.stringify(body)).toBe(200)
  expect(body?.status).toBe('done')
}

async function listOrderLines(request: APIRequestContext, fixture: Phase3StockFixture): Promise<OrderLineRow[]> {
  const orderId = expectId(fixture.orderIds[0], 'Missing order')
  return readListed<OrderLineRow>(
    request,
    fixture.adminToken,
    `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=20&cacheBust=${Date.now()}`,
  )
}

async function productLine(request: APIRequestContext, fixture: Phase3StockFixture): Promise<OrderLineRow> {
  const line = (await listOrderLines(request, fixture)).find(
    (row) => (row.product_variant_id ?? row.productVariantId) === fixture.variantId,
  )
  expect(line?.id, 'Order has no product line').toBeTruthy()
  return line as OrderLineRow
}

async function shipmentsForOrder(orderId: string): Promise<StoredShipment[]> {
  return withDatabase(async (client) => {
    const result = await client.query<{
      id: string
      wms_packing_task_id: string | null
      notes: string | null
    }>(
      `SELECT id, wms_packing_task_id, notes
       FROM sales_shipments
       WHERE order_id = $1 AND deleted_at IS NULL
       ORDER BY created_at`,
      [orderId],
    )
    return result.rows.map((row) => ({
      id: row.id,
      wmsPackingTaskId: row.wms_packing_task_id,
      notes: row.notes,
    }))
  })
}

async function fulfilledQuantity(request: APIRequestContext, fixture: Phase3StockFixture): Promise<number> {
  const line = await productLine(request, fixture)
  const lineId = expectId(line.id, 'Order has no product line')
  return withDatabase(async (client) => {
    const result = await client.query<{ fulfilled_quantity: string }>(
      'SELECT fulfilled_quantity FROM sales_order_lines WHERE id = $1',
      [lineId],
    )
    return toNumber(result.rows[0]?.fulfilled_quantity)
  })
}

async function createMatchingShipment(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  quantity: number,
): Promise<string> {
  const orderId = expectId(fixture.orderIds[0], 'Missing order')
  const line = await productLine(request, fixture)
  const response = await apiRequest(request, 'POST', '/api/sales/shipments', {
    token: fixture.adminToken,
    data: {
      ...scopeBody(fixture),
      orderId,
      shipmentNumber: `P3-${randomUUID().slice(0, 8)}`,
      items: [{ orderLineId: line.id, quantity }],
    },
  })
  const body = await readJsonSafe<JsonBody>(response)
  expect(response.ok(), `Failed POST shipment: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return expectId(body?.id, 'Shipment create returned no id')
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
  }, { timeout: 15_000, intervals: [250, 500, 1_000] }).toBeTruthy()
  return expectId(shipmentId, 'Packing task did not link a shipment')
}

async function writeShipment(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  method: 'PUT' | 'DELETE',
  data: Record<string, unknown>,
): Promise<{ status: number; body: JsonBody | null }> {
  const response = await apiRequest(request, method, '/api/sales/shipments', {
    token: fixture.adminToken,
    data: { ...scopeBody(fixture), ...data },
  })
  const body = await readJsonSafe<JsonBody>(response)
  return { status: response.status(), body }
}

function balanceSnapshot(rows: Phase3BalanceRow[], fixture: Phase3StockFixture) {
  return {
    onHand: sumQuantity(rows, 'quantity_on_hand'),
    packOnHand: sumQuantity(balancesAt(rows, fixture.packLocationId), 'quantity_on_hand'),
    packAllocated: sumQuantity(balancesAt(rows, fixture.packLocationId), 'quantity_allocated'),
  }
}

async function snapshotBalances(request: APIRequestContext, fixture: Phase3StockFixture) {
  return balanceSnapshot(
    await fetchVariantBalances(request, fixture.adminToken, fixture.warehouseId, fixture.variantId),
    fixture,
  )
}

async function shipPacking(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  packingTaskId: string,
): Promise<{ status: number; body: JsonBody | null }> {
  return postJson<JsonBody>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks/${packingTaskId}/ship`,
    scopeBody(fixture),
  )
}

async function shortToOpenPack(
  request: APIRequestContext,
  released: ReleasedPick,
  picked: number,
): Promise<OpenPack> {
  const shorted = await postJson<JsonBody>(
    request,
    released.fixture.adminToken,
    `/api/wms/pick-tasks/${released.pickTaskId}/short`,
    { ...scopeBody(released.fixture), quantityPicked: picked },
  )
  expect(shorted.status, JSON.stringify(shorted.body)).toBe(200)
  const packing = await fetchPackingTasks(request, released.fixture, released.waveId)
  expect(packing).toHaveLength(1)
  return {
    ...released,
    packingTaskId: expectId(packing[0]?.id, 'Short did not create a packing task'),
  }
}

async function releaseRemainderPack(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  label: string,
): Promise<OpenPack> {
  const waveId = await createDraftWave(request, fixture, `${label} remainder ${randomUUID().slice(0, 8)}`)
  const released = await postJson<Phase3ReleaseBody>(
    request,
    fixture.adminToken,
    `/api/wms/pick-waves/${waveId}/release`,
    {
      ...scopeBody(fixture),
      orderIds: fixture.orderIds,
      idempotencyKey: `p3-${label}-remainder-${randomUUID()}`,
    },
  )
  expect(released.status, JSON.stringify(released.body)).toBe(200)
  const pickTaskId = expectId(released.body?.pickTaskIds?.[0], 'Remainder release returned no pick task')
  const confirmed = await postJson<Phase3ConfirmBody>(
    request,
    fixture.adminToken,
    `/api/wms/pick-tasks/${pickTaskId}/confirm`,
    scopeBody(fixture),
  )
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
  const packing = await fetchPackingTasks(request, fixture, waveId)
  expect(packing).toHaveLength(1)
  return {
    fixture,
    waveId,
    pickTaskId,
    packingTaskId: expectId(packing[0]?.id, 'Remainder confirm did not create a packing task'),
  }
}

async function deliverCompletedPackingAgain(
  fixture: Phase3StockFixture,
  packingTaskId: string,
  shipmentId: string,
  orderLineId: string,
  quantity: number,
): Promise<void> {
  const appRoot = path.resolve(process.env.OM_TEST_APP_ROOT?.trim() || 'apps/mercato')
  const { importFromAppRuntime } = await import('@open-mercato/core/helpers/integration/appRuntime')
  const { bootstrapFromAppRoot } = await importFromAppRuntime<
    typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
  >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
  const runtime = await importFromAppRuntime<
    typeof import('@open-mercato/shared/lib/di/container')
  >('@open-mercato/shared/lib/di/container')
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands/registry')
  await bootstrapFromAppRoot(appRoot)
  await import(pathToFileURL(path.resolve('packages/core/dist/modules/wms/commands/packing-tasks.js')).href)
  await import(pathToFileURL(path.resolve('packages/core/dist/modules/sales/commands/shipments.js')).href)
  const container = await runtime.createRequestContainer()
  const orderId = expectId(fixture.orderIds[0], 'Missing order')
  const updatedAt = await withDatabase(async (client) => {
    const result = await client.query<{ updated_at: Date }>('SELECT updated_at FROM sales_orders WHERE id = $1', [orderId])
    const value = result.rows[0]?.updated_at
    if (!value) throw new Error('[internal] Order has no updated_at')
    return value.toISOString()
  })
  const ctx = {
    container,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: fixture.scope.organizationId,
    organizationIds: [fixture.scope.organizationId],
  }
  const scope = {
    tenantId: fixture.scope.tenantId,
    organizationId: fixture.scope.organizationId,
  }
  try {
    const link = commandRegistry.get('wms.packing-tasks.link-shipment')
    const create = commandRegistry.get('sales.shipments.create-for-packing')
    if (!link?.execute || !create?.execute) {
      throw new Error('[internal] Packing shipment commands are not registered')
    }
    await link.execute({ id: packingTaskId, salesShipmentId: shipmentId, ...scope }, ctx)
    const created = await create.execute({
      orderId,
      packingTaskId,
      expectedUpdatedAt: updatedAt,
      items: [{ orderLineId, quantity: String(quantity) }],
      ...scope,
    }, ctx) as { shipmentId?: string }
    expect(created.shipmentId).toBe(shipmentId)
  } finally {
    const disposable = container as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') await disposable.dispose()
  }
}

async function installLinkPause(packingTaskId: string, sleepSeconds: number): Promise<void> {
  if (!TASK_ID.test(packingTaskId)) throw new Error('[internal] Refusing to pause an invalid packing task id')
  await withDatabase(async (client) => {
    await client.query(`DROP TRIGGER IF EXISTS ${PAUSE_TRIGGER} ON wms_packing_tasks`)
    await client.query(`DROP FUNCTION IF EXISTS ${PAUSE_TRIGGER}()`)
    await client.query(`
      CREATE FUNCTION ${PAUSE_TRIGGER}() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF OLD.sales_shipment_id IS NULL
          AND NEW.sales_shipment_id IS NOT NULL
          AND NEW.id = '${packingTaskId}'::uuid THEN
          PERFORM pg_sleep(${sleepSeconds});
        END IF;
        RETURN NEW;
      END;
      $fn$
    `)
    await client.query(`
      CREATE TRIGGER ${PAUSE_TRIGGER}
      BEFORE UPDATE ON wms_packing_tasks
      FOR EACH ROW
      EXECUTE FUNCTION ${PAUSE_TRIGGER}()
    `)
  })
}

async function dropLinkPause(): Promise<void> {
  await withDatabase(async (client) => {
    await client.query(`DROP TRIGGER IF EXISTS ${PAUSE_TRIGGER} ON wms_packing_tasks`)
    await client.query(`DROP FUNCTION IF EXISTS ${PAUSE_TRIGGER}()`)
  }).catch(() => undefined)
}

async function statementTimeoutMs(): Promise<number | null> {
  return withDatabase(async (client) => {
    const result = await client.query<{ statement_timeout: string }>('SHOW statement_timeout')
    const raw = result.rows[0]?.statement_timeout?.trim() ?? '0'
    if (raw === '0') return null
    const match = /^(\d+)\s*(ms|s|min)?$/.exec(raw)
    if (!match) return null
    const amount = Number(match[1])
    if (match[2] === 'min') return amount * 60_000
    if (match[2] === 's') return amount * 1_000
    return amount
  })
}

test.describe('WMS phase 3 shipment link and claim races', () => {
  test('WMS-P3-INT-06 links one sales shipment and a second delivery does not create another', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT06', quantity)
    try {
      const { fixture } = released
      const packingTaskId = await confirmReleasedPick(request, released)
      await startAndComplete(request, fixture, packingTaskId)
      const shipmentId = await waitForLinkedShipment(request, fixture, packingTaskId)
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const first = await shipmentsForOrder(orderId)
      expect(first.map((row) => row.id)).toEqual([shipmentId])
      expect(first[0]?.wmsPackingTaskId).toBe(packingTaskId)
      expect(await fulfilledQuantity(request, fixture)).toBe(quantity)

      const line = await productLine(request, fixture)
      await deliverCompletedPackingAgain(
        fixture,
        packingTaskId,
        shipmentId,
        expectId(line.id, 'Order has no product line'),
        quantity,
      )

      const second = await shipmentsForOrder(orderId)
      expect(second.map((row) => row.id)).toEqual([shipmentId])
      expect(second[0]?.wmsPackingTaskId).toBe(packingTaskId)
      const linked = await fetchPackingDetail(request, fixture, packingTaskId)
      expect(linked.salesShipmentId).toBe(shipmentId)
      expect(await fulfilledQuantity(request, fixture)).toBe(quantity)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-16 claims the matching shipment and a second packing task gets its own', async ({ request }) => {
    const quantity = 4
    const half = 2
    const released = await releaseOnePick(request, 'INT16', quantity)
    try {
      const { fixture } = released
      const first = await shortToOpenPack(request, released, half)
      const handShipmentId = await createMatchingShipment(request, fixture, half)
      expect(await fulfilledQuantity(request, fixture)).toBe(half)

      await startAndComplete(request, fixture, first.packingTaskId)
      const linked = await waitForLinkedShipment(request, fixture, first.packingTaskId)
      expect(linked).toBe(handShipmentId)
      expect(await fulfilledQuantity(request, fixture)).toBe(half)
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const claimed = (await shipmentsForOrder(orderId)).find((row) => row.id === handShipmentId)
      expect(claimed?.wmsPackingTaskId).toBe(first.packingTaskId)
      expect(await shipmentsForOrder(orderId)).toHaveLength(1)

      const second = await releaseRemainderPack(request, fixture, 'INT16')
      await startAndComplete(request, fixture, second.packingTaskId)
      const secondShipmentId = await waitForLinkedShipment(request, fixture, second.packingTaskId)
      expect(secondShipmentId).not.toBe(handShipmentId)
      const shipments = await shipmentsForOrder(orderId)
      expect(shipments).toHaveLength(2)
      expect(shipments.find((row) => row.id === handShipmentId)?.wmsPackingTaskId).toBe(first.packingTaskId)
      expect(shipments.find((row) => row.id === secondShipmentId)?.wmsPackingTaskId).toBe(second.packingTaskId)
      const owners = shipments.map((row) => row.wmsPackingTaskId)
      expect(new Set(owners).size).toBe(owners.length)
      expect(await fulfilledQuantity(request, fixture)).toBe(quantity)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-22 replays the first link after a metadata update and gives the second task its own shipment', async ({ request }) => {
    const quantity = 4
    const half = 2
    const released = await releaseOnePick(request, 'INT22', quantity)
    const timeout = await statementTimeoutMs()
    const sleepSeconds = timeout == null ? 12 : Math.max(4, Math.floor(timeout / 1000) - 2)
    let paused = false
    try {
      const { fixture } = released
      const first = await shortToOpenPack(request, released, half)
      const second = await releaseRemainderPack(request, fixture, 'INT22')
      const startedFirst = await postJson(request, fixture.adminToken, `/api/wms/packing-tasks/${first.packingTaskId}/start`, scopeBody(fixture))
      const startedSecond = await postJson(request, fixture.adminToken, `/api/wms/packing-tasks/${second.packingTaskId}/start`, scopeBody(fixture))
      expect(startedFirst.status, JSON.stringify(startedFirst.body)).toBe(200)
      expect(startedSecond.status, JSON.stringify(startedSecond.body)).toBe(200)
      await installLinkPause(first.packingTaskId, sleepSeconds)
      paused = true

      const completing = apiRequest(request, 'POST', `/api/wms/packing-tasks/${first.packingTaskId}/complete`, {
        token: fixture.adminToken,
        data: scopeBody(fixture),
        timeout: 60_000,
        retryTransport: false,
      })
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      let ownedId: string | null = null
      await expect.poll(async () => {
        const rows = await shipmentsForOrder(orderId)
        ownedId = rows.find((row) => row.wmsPackingTaskId === first.packingTaskId)?.id ?? null
        return ownedId
      }, { timeout: 30_000, intervals: [200, 400, 800] }).toBeTruthy()
      const duringPause = await fetchPackingDetail(request, fixture, first.packingTaskId)
      expect(duringPause.salesShipmentId ?? null).toBeNull()
      expect(await fulfilledQuantity(request, fixture)).toBe(half)

      const note = `pack-note-${randomUUID().slice(0, 8)}`
      const edited = await writeShipment(request, fixture, 'PUT', {
        id: ownedId,
        notes: note,
        metadata: { packNote: note },
      })
      expect(edited.status, JSON.stringify(edited.body)).toBe(200)
      expect(await fulfilledQuantity(request, fixture)).toBe(half)
      const afterNote = (await shipmentsForOrder(orderId)).find((row) => row.id === ownedId)
      expect(afterNote?.notes).toBe(note)
      expect(afterNote?.wmsPackingTaskId).toBe(first.packingTaskId)

      const completingSecond = apiRequest(request, 'POST', `/api/wms/packing-tasks/${second.packingTaskId}/complete`, {
        token: fixture.adminToken,
        data: scopeBody(fixture),
        timeout: 60_000,
        retryTransport: false,
      })
      const completedSecond = await completingSecond
      const secondBody = await readJsonSafe<JsonBody>(completedSecond)
      expect(completedSecond.status(), JSON.stringify(secondBody)).toBe(200)
      const secondShipmentId = await waitForLinkedShipment(request, fixture, second.packingTaskId)

      const completedFirst = await completing
      const firstBody = await readJsonSafe<JsonBody>(completedFirst)
      expect(completedFirst.status(), JSON.stringify(firstBody)).toBe(200)
      const firstShipmentId = await waitForLinkedShipment(request, fixture, first.packingTaskId)
      expect(firstShipmentId).toBe(ownedId)
      expect(secondShipmentId).not.toBe(ownedId)
      const shipments = await shipmentsForOrder(orderId)
      expect(shipments).toHaveLength(2)
      expect(shipments.find((row) => row.id === ownedId)?.wmsPackingTaskId).toBe(first.packingTaskId)
      expect(shipments.find((row) => row.id === secondShipmentId)?.wmsPackingTaskId).toBe(second.packingTaskId)
      expect(await fulfilledQuantity(request, fixture)).toBe(quantity)
    } finally {
      if (paused) await dropLinkPause()
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-23 rejects delete and item changes for created and claimed shipments', async ({ request }) => {
    const quantity = 3
    for (const mode of ['created', 'claimed'] as const) {
      const released = await releaseOnePick(request, `INT23${mode}`, quantity)
      try {
        const { fixture } = released
        const packingTaskId = await confirmReleasedPick(request, released)
        const handShipmentId = mode === 'claimed' ? await createMatchingShipment(request, fixture, quantity) : null
        await startAndComplete(request, fixture, packingTaskId)
        const shipmentId = await waitForLinkedShipment(request, fixture, packingTaskId)
        if (handShipmentId) expect(shipmentId).toBe(handShipmentId)
        expect(await fulfilledQuantity(request, fixture)).toBe(quantity)
        const before = await snapshotBalances(request, fixture)
        const orderId = expectId(fixture.orderIds[0], 'Missing order')
        const line = await productLine(request, fixture)

        const deleted = await writeShipment(request, fixture, 'DELETE', { id: shipmentId, orderId })
        expect(deleted.status, JSON.stringify(deleted.body)).toBe(409)
        expect(failureCode(deleted.body)).toBe('shipment_claimed')

        const replaced = await writeShipment(request, fixture, 'PUT', {
          id: shipmentId,
          orderId,
          items: [{ orderLineId: line.id, quantity: quantity - 1 }],
        })
        expect(replaced.status, JSON.stringify(replaced.body)).toBe(409)
        expect(failureCode(replaced.body)).toBe('shipment_claimed')
        expect(await fulfilledQuantity(request, fixture)).toBe(quantity)

        const note = `claimed-${mode}-${randomUUID().slice(0, 8)}`
        const saved = await writeShipment(request, fixture, 'PUT', {
          id: shipmentId,
          notes: note,
          metadata: { packNote: note },
        })
        expect(saved.status, JSON.stringify(saved.body)).toBe(200)
        const stored = (await shipmentsForOrder(orderId)).find((row) => row.id === shipmentId)
        expect(stored?.notes).toBe(note)
        expect(stored?.wmsPackingTaskId).toBe(packingTaskId)
        expect(await fulfilledQuantity(request, fixture)).toBe(quantity)

        const shipped = await shipPacking(request, fixture, packingTaskId)
        expect(shipped.status, JSON.stringify(shipped.body)).toBe(200)
        expect(shipped.body?.status).toBe('shipped')
        const after = await snapshotBalances(request, fixture)
        expect(after.packOnHand).toBe(0)
        expect(after.packAllocated).toBe(0)
        expect(after.onHand).toBe(before.onHand - quantity)
        expect(await fulfilledQuantity(request, fixture)).toBe(quantity)
        const shipMovements = await fetchMovements(request, fixture.adminToken, {
          warehouseId: fixture.warehouseId,
          catalogVariantId: fixture.variantId,
          type: 'ship',
        })
        expect(shipMovements).toHaveLength(1)
      } finally {
        await disposeStockedWarehouse(request, released.fixture)
      }
    }
  })

  test('WMS-P3-INT-24 delete racing ship keeps the shipment and decrements pack on-hand once', async ({ request }) => {
    const quantity = 3
    const released = await releaseOnePick(request, 'INT24', quantity)
    try {
      const { fixture } = released
      const packingTaskId = await confirmReleasedPick(request, released)
      await startAndComplete(request, fixture, packingTaskId)
      const shipmentId = await waitForLinkedShipment(request, fixture, packingTaskId)
      const fulfilled = await fulfilledQuantity(request, fixture)
      expect(fulfilled).toBe(quantity)
      const before = await snapshotBalances(request, fixture)
      const orderId = expectId(fixture.orderIds[0], 'Missing order')

      const [deleted, shipped] = await Promise.all([
        writeShipment(request, fixture, 'DELETE', { id: shipmentId, orderId }),
        shipPacking(request, fixture, packingTaskId),
      ])
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(409)
      expect(failureCode(deleted.body)).toBe('shipment_claimed')
      expect(shipped.status, JSON.stringify(shipped.body)).toBe(200)
      expect(shipped.body?.status).toBe('shipped')

      const after = await snapshotBalances(request, fixture)
      expect(after.packOnHand).toBe(0)
      expect(after.packAllocated).toBe(0)
      expect(after.onHand).toBe(before.onHand - quantity)
      expect(await fulfilledQuantity(request, fixture)).toBe(fulfilled)
      const stillThere = (await shipmentsForOrder(orderId)).find((row) => row.id === shipmentId)
      expect(stillThere?.wmsPackingTaskId).toBe(packingTaskId)
      const shipMovements = await fetchMovements(request, fixture.adminToken, {
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.variantId,
        type: 'ship',
      })
      expect(shipMovements).toHaveLength(1)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-25 does not link a matching shipment whose items change before claim', async ({ request }) => {
    const quantity = 4
    const editedQuantity = 3
    const released = await releaseOnePick(request, 'INT25', quantity)
    try {
      const { fixture } = released
      const packingTaskId = await confirmReleasedPick(request, released)
      const shipmentId = await createMatchingShipment(request, fixture, quantity)
      const line = await productLine(request, fixture)
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      expect(await fulfilledQuantity(request, fixture)).toBe(quantity)
      const before = await snapshotBalances(request, fixture)
      const edited = await writeShipment(request, fixture, 'PUT', {
        id: shipmentId,
        orderId,
        items: [{ orderLineId: line.id, quantity: editedQuantity }],
      })
      expect(edited.status, JSON.stringify(edited.body)).toBe(200)
      expect(await fulfilledQuantity(request, fixture)).toBe(editedQuantity)

      await startAndComplete(request, fixture, packingTaskId)
      const settleUntil = Date.now() + 8_000
      while (Date.now() < settleUntil) {
        const detail = await fetchPackingDetail(request, fixture, packingTaskId)
        expect(detail.status).toBe('done')
        expect(detail.salesShipmentId ?? null).toBeNull()
        const shipment = (await shipmentsForOrder(orderId)).find((row) => row.id === shipmentId)
        expect(shipment?.wmsPackingTaskId ?? null).toBeNull()
        await new Promise((resolve) => setTimeout(resolve, 400))
      }

      expect(await shipmentsForOrder(orderId)).toHaveLength(1)
      expect(await fulfilledQuantity(request, fixture)).toBe(editedQuantity)
      const shipped = await shipPacking(request, fixture, packingTaskId)
      expect(shipped.status, JSON.stringify(shipped.body)).toBe(409)
      expect(failureCode(shipped.body)).toBe('shipment_link_missing')
      expect(await snapshotBalances(request, fixture)).toEqual(before)
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })
})
