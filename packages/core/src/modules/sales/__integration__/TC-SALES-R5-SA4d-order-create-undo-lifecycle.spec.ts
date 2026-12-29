/**
 * TC-SALES-R5-SA4d: the audit-log undo of an order's create or quote conversion releases the
 * order's wms holds like a delete, and the redo holds them again (roadmap ADR-6, availability
 * contract §4.4 and §12, step SA4d; #13306).
 *
 * - POST /api/sales/orders confirmed with one line (qty 3) holds 3; undo removes the order and
 *   its holds; redo restores the same order id and holds 3 again, in one row
 * - a draft created with a line holds nothing on create, undo or redo
 * - a quote converted into a confirmed order holds 3; undoing the conversion releases it and
 *   the redo holds it again
 *
 * Fixtures (product, variant, warehouse, location, stock, orders, quote) are created through the
 * API and removed in `finally`; the wms toggle and admin ACL are restored.
 */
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
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  expectOperation,
  redoByLogId,
  skipIfUndoTestsDisabled,
  undoByToken,
} from '@open-mercato/core/helpers/integration/undoHarness'
import {
  createCrudFixture,
  ensureBooleanFeatureToggle,
  ensureRoleFeatures,
  fetchBalance,
  fetchReservations,
  postAction,
  toNumber,
} from '../../wms/__integration__/helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'sales', 'wms'],
}

type JsonRecord = Record<string, unknown>
type Statuses = { draft: string; confirmed: string }

async function resolveStatuses(request: APIRequestContext, token: string): Promise<Statuses> {
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(response.ok(), `Failed GET /api/sales/order-statuses: ${response.status()}`).toBeTruthy()
  const items = (await readJsonSafe<{ items?: Array<{ id?: string; value?: string }> }>(response))?.items ?? []
  const find = (value: string) => expectId(items.find((item) => item.value === value)?.id, `Missing order status ${value}`)
  return { draft: find('draft'), confirmed: find('confirmed') }
}

async function orderListed(request: APIRequestContext, token: string, orderId: string): Promise<boolean> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })
  expect(response.ok(), `Failed GET /api/sales/orders: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
  return Boolean(body?.items?.some((item) => item.id === orderId))
}

async function readHolds(request: APIRequestContext, token: string, warehouseId: string, variantId: string, orderId: string) {
  const reservations = await fetchReservations(request, token, { warehouseId, sourceType: 'order', sourceId: orderId })
  const active = reservations.filter((reservation) => reservation.status === 'active')
  const balance = await fetchBalance(request, token, warehouseId, variantId)
  return {
    rows: reservations.length,
    activeRows: active.length,
    activeQuantity: active.reduce((sum, reservation) => sum + toNumber(reservation.quantity), 0),
    quantityReserved: toNumber(balance?.quantity_reserved),
  }
}

async function createdId(response: Awaited<ReturnType<typeof apiRequest>>, ...keys: string[]): Promise<string> {
  const body = (await readJsonSafe<JsonRecord>(response)) ?? {}
  const value = keys.map((key) => body[key]).find((entry) => typeof entry === 'string')
  return expectId(value as string | undefined, `created id (${keys.join(' or ')})`)
}

function documentBody(productId: string, variantId: string, quantity: number, statusEntryId: string): JsonRecord {
  return {
    currencyCode: 'USD',
    statusEntryId,
    lines: [{
      currencyCode: 'USD',
      quantity,
      name: `qa-sa4d-${randomUUID()}`,
      productId,
      productVariantId: variantId,
      unitPriceNet: 10,
      unitPriceGross: 12,
    }],
  }
}

test.describe('TC-SALES-R5-SA4d: undo of an order create or conversion releases holds, redo holds them again', () => {
  test('create, conversion and draft through audit-log undo and redo', async ({ request }) => {
    skipIfUndoTestsDisabled()
    test.setTimeout(180_000)

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 8)

    const restoreToggle = await ensureBooleanFeatureToggle(
      request,
      superadminToken,
      'wms_integration_sales_order_inventory',
      'Sales Order Inventory Reservation',
      'Allows WMS to reserve and release inventory from sales order lifecycle events.',
      'wms',
    )
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.manage_reservations',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    const orderIds: string[] = []
    let quoteId: string | null = null

    try {
      const statuses = await resolveStatuses(request, adminToken)
      productId = await createProductFixture(request, adminToken, { title: `QA SA4d ${stamp}`, sku: `QA-SA4D-${stamp}` })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `QA SA4d variant ${stamp}`,
        sku: `QA-SA4D-V-${stamp}`,
        isDefault: true,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scope,
        name: `QA SA4d warehouse ${stamp}`,
        code: `QA-SA4D-${stamp}`,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scope,
        warehouseId,
        code: `QA-SA4D-BIN-${stamp}`,
        type: 'bin',
        isActive: true,
      })
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        ...scope,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        quantity: 10,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      const holdsOf = (orderId: string) => readHolds(request, adminToken, warehouseId!, variantId, orderId)

      const created = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: documentBody(productId, variantId, 3, statuses.confirmed),
      })
      expect(created.status(), 'POST /api/sales/orders (confirmed)').toBe(201)
      const createOperation = expectOperation(created, 'sales order create')
      const orderId = await createdId(created, 'id', 'orderId')
      orderIds.push(orderId)
      await drainIntegrationQueue('events')
      expect(await holdsOf(orderId)).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 3 })

      const undoCreate = await undoByToken(request, adminToken, createOperation.undoToken)
      expect(undoCreate.status(), 'Undo of the order create').toBe(200)
      await drainIntegrationQueue('events')
      expect(await orderListed(request, adminToken, orderId)).toBe(false)
      expect(await holdsOf(orderId)).toMatchObject({ activeRows: 0, activeQuantity: 0, quantityReserved: 0 })

      const redoCreate = await redoByLogId(request, adminToken, createOperation.logId)
      expect(redoCreate.status(), 'Redo of the order create').toBe(200)
      await drainIntegrationQueue('events')
      expect(await orderListed(request, adminToken, orderId)).toBe(true)
      expect(await holdsOf(orderId)).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 3 })

      const draft = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: documentBody(productId, variantId, 2, statuses.draft),
      })
      expect(draft.status(), 'POST /api/sales/orders (draft)').toBe(201)
      const draftOperation = expectOperation(draft, 'draft order create')
      const draftId = await createdId(draft, 'id', 'orderId')
      orderIds.push(draftId)
      await drainIntegrationQueue('events')
      expect(await holdsOf(draftId)).toMatchObject({ rows: 0, quantityReserved: 3 })
      expect((await undoByToken(request, adminToken, draftOperation.undoToken)).status()).toBe(200)
      await drainIntegrationQueue('events')
      expect(await holdsOf(draftId)).toMatchObject({ rows: 0, quantityReserved: 3 })
      expect((await redoByLogId(request, adminToken, draftOperation.logId)).status()).toBe(200)
      await drainIntegrationQueue('events')
      expect(await holdsOf(draftId)).toMatchObject({ rows: 0, quantityReserved: 3 })

      const quote = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token: adminToken,
        data: documentBody(productId, variantId, 3, statuses.confirmed),
      })
      expect(quote.status(), 'POST /api/sales/quotes (confirmed)').toBe(201)
      quoteId = await createdId(quote, 'id', 'quoteId')
      const converted = await apiRequest(request, 'POST', '/api/sales/quotes/convert', { token: adminToken, data: { quoteId } })
      expect(converted.status(), 'POST /api/sales/quotes/convert').toBe(200)
      const convertOperation = expectOperation(converted, 'quote conversion')
      const convertedId = await createdId(converted, 'orderId')
      orderIds.push(convertedId)
      await drainIntegrationQueue('events')
      expect(await holdsOf(convertedId)).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 6 })

      expect((await undoByToken(request, adminToken, convertOperation.undoToken)).status(), 'Undo of the conversion').toBe(200)
      await drainIntegrationQueue('events')
      expect(await orderListed(request, adminToken, convertedId)).toBe(false)
      expect(await holdsOf(convertedId)).toMatchObject({ activeRows: 0, quantityReserved: 3 })

      expect((await redoByLogId(request, adminToken, convertOperation.logId)).status(), 'Redo of the conversion').toBe(200)
      await drainIntegrationQueue('events')
      expect(await holdsOf(convertedId)).toMatchObject({ activeRows: 1, activeQuantity: 3, quantityReserved: 6 })
      quoteId = null
    } finally {
      for (const orderId of orderIds) {
        await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      }
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/quotes', quoteId)
      await drainIntegrationQueue('events').catch(() => undefined)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
      await restoreToggle()
    }
  })
})
