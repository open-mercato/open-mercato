import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteGeneralEntityIfExists } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, fetchBalance, fetchMovements, fetchReservations, postAction, toNumber, withReceivedStock } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog'],
  requiredEnvVars: ['OM_WMS_STANDALONE_SCENARIO'],
}

test('inventory-only WMS receives stock and manages reservations without Sales or Customers', async ({ page, request }) => {
  test.skip(process.env.OM_WMS_STANDALONE_SCENARIO !== 'inventory', 'Covers the inventory-only starter')
  test.setTimeout(60_000)

  await withReceivedStock(request, async ({ token, scope, warehouseId, warehouseName, variantId, receiptId }) => {
    const sourceId = randomUUID()
    let reservationId: string | null = null
    let asnId: string | null = null
    try {
      const movements = await fetchMovements(request, token, { warehouseId, catalogVariantId: variantId, referenceId: receiptId })
      expect(movements).toHaveLength(1)
      expect(toNumber(movements[0]?.quantity)).toBe(7)

      asnId = await createCrudFixture(request, token, '/api/wms/asns', {
        ...scope, warehouseId, vendorId: randomUUID(), expectedAt: new Date().toISOString(),
      })

      const reservation = await postAction<{ reservationId: string }>(request, token, '/api/wms/inventory/reserve', {
        ...scope, warehouseId, catalogVariantId: variantId, quantity: 2, sourceType: 'order', sourceId,
      })
      reservationId = reservation.reservationId
      const items = await fetchReservations(request, token, { warehouseId, catalogVariantId: variantId, sourceId })
      expect(items).toEqual([expect.objectContaining({ id: reservationId, source_id: sourceId, status: 'active' })])
      expect(toNumber((await fetchBalance(request, token, warehouseId, variantId))?.quantity_reserved)).toBe(2)

      await postAction(request, token, '/api/wms/inventory/release', { ...scope, reservationId, reason: 'Standalone QA release' })
      reservationId = null
      expect(toNumber((await fetchBalance(request, token, warehouseId, variantId))?.quantity_reserved)).toBe(0)

      await login(page, 'admin')
      await page.goto('/backend/wms/warehouses')
      await expect(page.getByText(warehouseName, { exact: true })).toBeVisible()
      await expect(page.getByRole('link', { name: 'Sales Orders', exact: true })).toHaveCount(0)
      await expect(page.getByRole('link', { name: 'Companies', exact: true })).toHaveCount(0)
      await test.info().attach('Inventory-only Warehouses', { body: await page.screenshot(), contentType: 'image/png' })
    } finally {
      if (reservationId) {
        await apiRequest(request, 'POST', '/api/wms/inventory/release', {
          token, data: { ...scope, reservationId, reason: 'Standalone QA cleanup' },
        }).catch(() => undefined)
      }
      await deleteGeneralEntityIfExists(request, token, '/api/wms/asns', asnId)
    }
  })
})
