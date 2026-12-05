import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildStockedWarehouse,
  createDraftWave,
  disposeStockedWarehouse,
  postJson,
  readListed,
  type Phase3ReleaseBody,
  type Phase3StockFixture,
} from './helpers/phase3StockFixture'
import { waitForWmsMutationAccess } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales'],
}

test.describe.configure({ timeout: 180_000 })

type FulfillmentSummary = {
  waveStatus: string | null
  pickedQuantity: string
  packedQuantity: string
  shippedQuantity: string
}

type SalesOrderRow = Record<string, unknown> & {
  id?: string
  _wms?: {
    fulfillmentSummary?: FulfillmentSummary
  }
}

type PackingListRow = { id?: string }

const VOLATILE_SALES_COLUMNS = new Set(['updated_at'])

function scopeBody(fixture: Phase3StockFixture) {
  return {
    organizationId: fixture.scope.organizationId,
    tenantId: fixture.scope.tenantId,
  }
}

function salesColumns(order: SalesOrderRow): Record<string, unknown> {
  const columns: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(order)) {
    if (key.startsWith('_') || VOLATILE_SALES_COLUMNS.has(key)) continue
    columns[key] = value
  }
  return columns
}

async function fetchSalesOrder(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
): Promise<SalesOrderRow> {
  const orderId = expectId(fixture.orderIds[0], 'Missing order')
  const response = await apiRequest(
    request,
    'GET',
    `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=5`,
    { token: fixture.adminToken },
  )
  const body = await readJsonSafe<{ items?: SalesOrderRow[] }>(response)
  expect(response.ok(), `Failed GET sales order: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  const order = body?.items?.find((item) => item.id === orderId) ?? null
  expect(order, 'Sales order missing from list').toBeTruthy()
  return order as SalesOrderRow
}

function expectFulfillment(order: SalesOrderRow, expected: FulfillmentSummary) {
  const summary = order._wms?.fulfillmentSummary
  expect(summary, JSON.stringify(order._wms)).toEqual(expected)
  const wmsKeys = Object.keys(order._wms ?? {})
  expect(wmsKeys).toContain('fulfillmentSummary')
  expect(wmsKeys.some((key) => key !== 'fulfillmentSummary')).toBe(true)
}

async function releaseOnePick(
  request: APIRequestContext,
  label: string,
  quantity: number,
): Promise<{ fixture: Phase3StockFixture; waveId: string; pickTaskId: string }> {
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

async function packingTaskIdForWave(
  request: APIRequestContext,
  fixture: Phase3StockFixture,
  waveId: string,
): Promise<string> {
  const rows = await readListed<PackingListRow>(
    request,
    fixture.adminToken,
    `/api/wms/packing-tasks?pickWaveId=${encodeURIComponent(waveId)}&page=1&pageSize=20`,
  )
  expect(rows).toHaveLength(1)
  return expectId(rows[0]?.id, 'Missing packing task')
}

async function clickRowAction(page: Page, row: Locator, name: RegExp): Promise<void> {
  const trigger = row.getByRole('button', { name: /Open actions|Otwórz akcje/i })
  await trigger.click()
  const item = page.getByRole('menuitem', { name })
  await expect(item).toBeVisible()
  await item.click({ force: true, timeout: 5_000 })
}

async function expectShipHidden(page: Page, row: Locator): Promise<void> {
  await row.getByRole('button', { name: /Open actions|Otwórz akcje/i }).click()
  await expect(page.getByRole('menuitem').first()).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /^(Ship|Wydaj)$/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
}

async function postFromRow(
  page: Page,
  row: Locator,
  name: RegExp,
  pathPart: string,
): Promise<void> {
  const pending = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().includes(pathPart),
    { timeout: 15_000 },
  )
  await clickRowAction(page, row, name)
  const response = await pending
  expect(response.ok(), `${pathPart} returned ${response.status()}`).toBeTruthy()
}

test.describe('WMS phase 3 sales enricher and pick-pack-ship UI', () => {
  test('WMS-P3-INT-10 adds fulfillmentSummary without changing sales columns', async ({ request }) => {
    const quantity = 4
    const released = await releaseOnePick(request, 'INT10', quantity)
    try {
      const { fixture, waveId, pickTaskId } = released
      const before = await fetchSalesOrder(request, fixture)
      const baseline = salesColumns(before)
      expectFulfillment(before, {
        waveStatus: 'released',
        pickedQuantity: '0',
        packedQuantity: '0',
        shippedQuantity: '0',
      })

      const confirmed = await postJson<{ ok?: boolean; status?: string; error?: string }>(
        request,
        fixture.adminToken,
        `/api/wms/pick-tasks/${pickTaskId}/confirm`,
        scopeBody(fixture),
      )
      expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
      const packingTaskId = await packingTaskIdForWave(request, fixture, waveId)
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

      const packed = await fetchSalesOrder(request, fixture)
      expect(salesColumns(packed)).toEqual(baseline)
      expectFulfillment(packed, {
        waveStatus: 'in_progress',
        pickedQuantity: String(quantity),
        packedQuantity: String(quantity),
        shippedQuantity: '0',
      })

      let shipmentId: string | null = null
      await expect.poll(async () => {
        const response = await apiRequest(
          request,
          'GET',
          `/api/wms/packing-tasks/${packingTaskId}`,
          { token: fixture.adminToken },
        )
        const body = await readJsonSafe<{ salesShipmentId?: string | null }>(response)
        shipmentId = body?.salesShipmentId ?? null
        return shipmentId
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBeTruthy()

      const shipped = await postJson<{ ok?: boolean; status?: string; error?: string }>(
        request,
        fixture.adminToken,
        `/api/wms/packing-tasks/${packingTaskId}/ship`,
        scopeBody(fixture),
      )
      expect(shipped.status, JSON.stringify(shipped.body)).toBe(200)
      expect(shipped.body?.status).toBe('shipped')

      const after = await fetchSalesOrder(request, fixture)
      expect(salesColumns(after)).toEqual(baseline)
      expectFulfillment(after, {
        waveStatus: 'completed',
        pickedQuantity: String(quantity),
        packedQuantity: String(quantity),
        shippedQuantity: String(quantity),
      })
      expect(shipmentId).toBeTruthy()
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })

  test('WMS-P3-INT-12 moves pick and pack status, warns on short, and hides ship until the link exists', async ({ page, request }) => {
    const requested = 5
    const picked = 2
    const released = await releaseOnePick(request, 'INT12', requested)
    try {
      const { fixture } = released
      const orderId = expectId(fixture.orderIds[0], 'Missing order')
      const orderPrefix = orderId.slice(0, 8)

      await login(page, 'admin')
      await page.goto('/backend/wms/picking')
      await waitForWmsMutationAccess(page)
      await expect(page.getByRole('heading', { name: /Picking queue|Kolejka kompletacji/ })).toBeVisible({
        timeout: 15_000,
      })

      const pickRow = page.getByRole('row').filter({ hasText: orderPrefix }).first()
      await expect(pickRow).toBeVisible({ timeout: 15_000 })
      await expect(pickRow.locator('[data-slot="badge"]').filter({ hasText: /^(Open|Otwarte)$/ })).toBeVisible()
      await expect(page.getByRole('button', { name: /Acme Corp/ })).toBeVisible()

      await postFromRow(page, pickRow, /^(Start|Rozpocznij)$/, '/start')
      await expect(pickRow.locator('[data-slot="badge"]').filter({ hasText: /^(In progress|W toku)$/ })).toBeVisible()

      await clickRowAction(page, pickRow, /^(Short|Brak)$/)
      const shortDialog = page.getByRole('dialog').filter({ hasText: /Short pick|Brak przy kompletacji/ })
      await expect(shortDialog).toBeVisible()
      await shortDialog.getByLabel(/Quantity picked|Ilość pobrana/).fill(String(picked))
      const shortPick = page.waitForResponse(
        (response) => response.request().method() === 'POST' && response.url().includes('/short'),
        { timeout: 15_000 },
      )
      await shortDialog.getByRole('button', { name: /^(Short pick|Zapisz brak)$/ }).click()
      expect((await shortPick).ok()).toBeTruthy()
      await expect(shortDialog).toBeHidden()

      const shortBadge = pickRow.locator('[data-slot="badge"][data-variant="warning"]')
      await expect(shortBadge).toBeVisible()
      await expect(shortBadge).toHaveText(/^(Short|Brak)$/)
      await expect(shortBadge).toHaveClass(/status-warning/)
      await expect(shortBadge.locator('.bg-status-warning-icon')).toBeVisible()
      const packingTaskId = await packingTaskIdForWave(request, fixture, released.waveId)

      await page.goto('/backend/wms/packing')
      await waitForWmsMutationAccess(page)
      await expect(page.getByRole('heading', { name: /Packing queue|Kolejka pakowania/ })).toBeVisible({
        timeout: 15_000,
      })
      const packRow = page.getByRole('row').filter({ hasText: orderPrefix }).first()
      await expect(packRow).toBeVisible({ timeout: 15_000 })
      await expect(packRow).toContainText(/Missing|Brak/)
      await expect(packRow.locator('[data-slot="badge"]').filter({ hasText: /^(Open|Otwarte)$/ })).toBeVisible()
      await expectShipHidden(page, packRow)

      await postFromRow(page, packRow, /^(Start|Rozpocznij)$/, '/start')
      await expect(packRow.locator('[data-slot="badge"]').filter({ hasText: /^(In progress|W toku)$/ })).toBeVisible()
      await expectShipHidden(page, packRow)

      await postFromRow(page, packRow, /^(Complete|Zakończ)$/, '/complete')
      await expect(packRow.locator('[data-slot="badge"]').filter({ hasText: /^(Packed|Spakowane)$/ })).toBeVisible()

      await expect.poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/wms/packing-tasks/${packingTaskId}`, {
          token: fixture.adminToken,
        })
        const body = await readJsonSafe<{ salesShipmentId?: string | null }>(response)
        return body?.salesShipmentId ?? null
      }, { timeout: 12_000, intervals: [250, 500, 1_000] }).toBeTruthy()

      await expect.poll(async () => {
        await page.reload()
        await expect(page.getByRole('heading', { name: /Packing queue|Kolejka pakowania/ })).toBeVisible()
        const current = page.getByRole('row').filter({ hasText: orderPrefix })
        await expect(current).toBeVisible({ timeout: 10_000 })
        const text = await current.first().innerText()
        return /Linked|Powiązana/.test(text) ? 'linked' : 'unlinked'
      }, { timeout: 15_000, intervals: [500, 1_000] }).toBe('linked')

      const linkedRow = page.getByRole('row').filter({ hasText: orderPrefix }).first()
      await postFromRow(page, linkedRow, /^(Ship|Wydaj)$/, '/ship')

      await page.getByRole('combobox').click()
      await page.getByRole('option', { name: /^(Shipped|Wydane)$/ }).click()
      const shippedRow = page.getByRole('row').filter({ hasText: orderPrefix }).first()
      await expect(shippedRow.locator('[data-slot="badge"]').filter({ hasText: /^(Shipped|Wydane)$/ })).toBeVisible({
        timeout: 15_000,
      })
    } finally {
      await disposeStockedWarehouse(request, released.fixture)
    }
  })
})
