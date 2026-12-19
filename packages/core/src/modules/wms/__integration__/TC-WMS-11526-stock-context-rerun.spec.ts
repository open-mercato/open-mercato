import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createProductFixture, createVariantFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createOrderLineFixture, createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { createCrudFixture, deleteInventoryImportFixtures, fetchReservations, postAction, toNumber } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'sales', 'wms', 'wms_sales'],
}

test('TC-WMS-11526: a reservation rerun refreshes stock on the open sales order', async ({ page, request }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const scope = getTokenScope(token)
  const suffix = randomUUID().slice(0, 8)
  let productId: string | null = null
  let variantId: string | null = null
  let warehouseId: string | null = null
  let locationId: string | null = null
  let orderId: string | null = null
  let assignmentPath: string | null = null

  try {
    productId = await createProductFixture(request, token, { title: `Reservation item ${suffix}`, sku: `SKU-${suffix}` })
    variantId = await createVariantFixture(request, token, {
      productId,
      name: `Reservation variant ${suffix}`,
      sku: `VAR-${suffix}`,
      isDefault: true,
    })
    warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', {
      ...scope,
      name: `Reservation warehouse ${suffix}`,
      code: `WH-${suffix}`,
      isActive: true,
    })
    locationId = await createCrudFixture(request, token, '/api/wms/locations', {
      ...scope, warehouseId, code: `BIN-${suffix}`, type: 'bin', isActive: true,
    })
    await postAction(request, token, '/api/wms/inventory/receive', {
      ...scope,
      warehouseId,
      locationId,
      catalogVariantId: variantId,
      quantity: 7,
      referenceType: 'manual',
      referenceId: randomUUID(),
      performedBy: scope.userId,
    })

    orderId = await createSalesOrderFixture(request, token)
    await createOrderLineFixture(request, token, orderId, { productId, productVariantId: variantId, quantity: 3 })
    assignmentPath = `/api/wms/sales-orders/${orderId}/warehouse-assignment`
    const assignment = await apiRequest(request, 'PUT', assignmentPath, { token, data: { ...scope, warehouseId } })
    expect(assignment.ok(), 'Assign the stocked warehouse to the order').toBe(true)

    const statuses = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
    expect(statuses.ok(), 'Read order status definitions').toBe(true)
    const statusBody = await readJsonSafe<{ items?: { id?: string; value?: string }[] }>(statuses)
    const statusEntryId = expectId(statusBody?.items?.find((status) => status.value === 'confirmed')?.id, 'Confirmed order status')
    const confirm = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } })
    expect(confirm.ok(), 'Confirm the sales order').toBe(true)
    await drainIntegrationQueue('events')

    const reservationQuery = { sourceType: 'order', sourceId: orderId, warehouseId, status: 'active' }
    const initialReservations = await fetchReservations(request, token, reservationQuery)
    expect(initialReservations).toHaveLength(1)
    expect(toNumber(initialReservations[0]?.quantity)).toBe(3)
    const reservationId = expectId(initialReservations[0]?.id, 'Initial order reservation')
    await postAction(request, token, '/api/wms/inventory/release', { ...scope, reservationId, reason: 'Release for rerun' })

    await login(page, 'admin')
    await page.goto(`/backend/sales/orders/${orderId}`)
    await expect(page.getByText('WMS stock context', { exact: true })).toBeVisible()
    const releasedQuantity = page.getByText('Reserved: 0', { exact: true })
    await expect(releasedQuantity).toBeVisible()
    const documentStart = await page.evaluate(() => performance.timeOrigin)
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await releasedQuantity.scrollIntoViewIfNeeded()
      await testInfo.attach('before-reservation-rerun', { body: await page.screenshot(), contentType: 'image/png' })
    }

    const rerunPath = `/api/wms/sales-orders/${orderId}/re-run-reservation`
    const rerunResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === rerunPath && response.request().method() === 'POST',
    )
    await page.getByRole('button', { name: 'Re-run reservation', exact: true }).click()
    expect((await rerunResponse).ok(), 'Re-run the reservation from the stock panel').toBe(true)
    const restoredQuantity = page.getByText('Reserved: 3', { exact: true })
    await expect(restoredQuantity).toBeVisible()
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart)
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await restoredQuantity.scrollIntoViewIfNeeded()
      await testInfo.attach('after-reservation-rerun', { body: await page.screenshot(), contentType: 'image/png' })
    }
  } finally {
    try {
      if (orderId && warehouseId) {
        const reservations = await fetchReservations(request, token, { sourceId: orderId, warehouseId, status: 'active' })
        for (const reservation of reservations) {
          await postAction(request, token, '/api/wms/inventory/release', {
            ...scope, reservationId: reservation.id, reason: 'Clean up rerun reservation test',
          })
        }
      }
    } finally {
      if (assignmentPath) await apiRequest(request, 'DELETE', assignmentPath, { token, data: scope }).catch(() => undefined)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteInventoryImportFixtures(request, token, { productId, variantId, warehouseId, locationId })
    }
  }
})
