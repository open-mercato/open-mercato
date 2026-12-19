import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, createVariantFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createOrderLineFixture, createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { createCrudFixture, deleteInventoryImportFixtures, fetchBalance, fetchReservations, postAction, toNumber } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'sales', 'wms'],
}

test('TC-WMS-030: retries top up order demand once and reconciliation protects allocations', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const scope = getTokenScope(token)
  const suffix = randomUUID().slice(0, 8)
  let productId: string | null = null
  let variantId: string | null = null
  let allocatedVariantId: string | null = null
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
    allocatedVariantId = await createVariantFixture(request, token, {
      productId, name: `Allocated variant ${suffix}`, sku: `ALLOC-${suffix}`, isDefault: false,
    })
    for (const catalogVariantId of [variantId, allocatedVariantId]) {
      await postAction(request, token, '/api/wms/inventory/receive', {
        ...scope, warehouseId, locationId, catalogVariantId, quantity: 8,
        referenceType: 'manual', referenceId: randomUUID(), performedBy: scope.userId,
      })
    }

    orderId = await createSalesOrderFixture(request, token)
    const lineId = await createOrderLineFixture(request, token, orderId, {
      productId, productVariantId: variantId, quantity: 2,
    })
    const allocatedLineId = await createOrderLineFixture(request, token, orderId, {
      productId, productVariantId: allocatedVariantId, quantity: 2,
    })
    assignmentPath = `/api/wms/sales-orders/${orderId}/warehouse-assignment`
    const assignment = await apiRequest(request, 'PUT', assignmentPath, { token, data: { ...scope, warehouseId } })
    expect(assignment.ok(), 'Assign the stocked warehouse to the order').toBe(true)

    const statuses = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
    expect(statuses.ok(), 'Read order status definitions').toBe(true)
    const statusBody = await readJsonSafe<{ items?: { id?: string; value?: string }[] }>(statuses)
    const statusEntryId = expectId(statusBody?.items?.find((status) => status.value === 'confirmed')?.id, 'Confirmed order status')
    const confirm = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } })
    expect(confirm.ok(), 'Confirm the sales order').toBe(true)

    const reservationQuery = { sourceType: 'order', sourceId: orderId, warehouseId, status: 'active' }
    const active = () => fetchReservations(request, token, reservationQuery)
    const quantities = async () => (await active())
      .filter((row) => row.catalog_variant_id === variantId)
      .map((row) => toNumber(row.quantity))
      .sort((left, right) => left - right)
    await expect.poll(async () => (await active()).length).toBe(2)
    expect(await quantities()).toEqual([2])
    const protectedRow = (await active()).find((row) => row.catalog_variant_id === allocatedVariantId)
    const reservationId = expectId(protectedRow?.id, 'Reservation for the allocated line')
    await postAction(request, token, '/api/wms/inventory/allocate', { ...scope, reservationId })

    const changeQuantity = async (id: string, quantity: number) => {
      const updated = await apiRequest(request, 'PUT', '/api/sales/order-lines', {
        token, data: { id, orderId, quantity, currencyCode: 'USD' },
      })
      expect(updated.status()).toBe(200)
    }
    const rerun = () => postAction(request, token, `/api/wms/sales-orders/${orderId}/re-run-reservation`, scope)
    await changeQuantity(lineId, 4)
    await Promise.all([rerun(), rerun()])
    expect(await quantities()).toEqual([2, 2])
    const beforeRetry = (await active()).map((row) => row.id).sort()
    await rerun()
    expect((await active()).map((row) => row.id).sort()).toEqual(beforeRetry)

    await changeQuantity(allocatedLineId, 1)
    await changeQuantity(lineId, 3)
    await expect.poll(quantities).toEqual([1, 2])
    const balance = await fetchBalance(request, token, warehouseId, variantId)
    expect(toNumber(balance?.quantity_reserved)).toBe(3)
    const allocated = await fetchBalance(request, token, warehouseId, allocatedVariantId)
    expect(toNumber(allocated?.quantity_allocated)).toBe(2)
    expect(allocated?.quantity_available).toBe(6)
    expect(toNumber((await active()).find((row) => row.id === reservationId)?.quantity)).toBe(2)
  } finally {
    try {
      if (orderId && warehouseId) {
        const reservations = await fetchReservations(request, token, { sourceId: orderId, warehouseId, status: 'active' })
        for (const reservation of reservations) {
          await postAction(request, token, '/api/wms/inventory/release', {
            ...scope, reservationId: reservation.id, reason: 'Clean up demand test',
          })
        }
      }
      if (warehouseId && locationId && allocatedVariantId) {
        const balance = await fetchBalance(request, token, warehouseId, allocatedVariantId)
        const onHand = toNumber(balance?.quantity_on_hand)
        if (onHand > 0) {
          await postAction(request, token, '/api/wms/inventory/adjust', {
            ...scope, warehouseId, locationId, catalogVariantId: allocatedVariantId,
            delta: -onHand, reason: 'Clean up allocated stock', referenceId: randomUUID(), performedBy: scope.userId,
          })
        }
      }
    } finally {
      try {
        if (assignmentPath) await apiRequest(request, 'DELETE', assignmentPath, { token, data: scope })
      } finally {
        try {
          await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
        } finally {
          await deleteInventoryImportFixtures(request, token, { productId, variantId, warehouseId, locationId })
        }
      }
    }
  }
})
