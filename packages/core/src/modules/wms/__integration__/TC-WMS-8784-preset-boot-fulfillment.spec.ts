import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createOrderLineFixture, createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { ensureBooleanFeatureToggle } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'sales', 'wms_sales', 'feature_toggles'],
  requiredEnvVars: ['OM_PRESET_BOOT'],
}

test('the WMS preset assigns an order for a catalog product to a warehouse', async ({ request }) => {
  test.skip(process.env.OM_PRESET_BOOT !== 'wms', 'Covers the WMS starter preset')
  const token = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const scope = getTokenContext(token)
  const stamp = randomUUID().slice(0, 8)
  const productTitle = `QA WMS Product ${stamp}`
  const restoreToggle = await ensureBooleanFeatureToggle(
    request, superadminToken, 'wms_integration_sales_order_inventory', 'Sales Order Inventory Reservation',
    'Allows WMS to reserve and release inventory from sales order lifecycle events.', 'wms',
  )
  let warehouseId: string | null = null
  let orderId: string | null = null
  let productId: string | null = null

  try {
    productId = await createProductFixture(request, token, { title: productTitle, sku: `QA-${stamp}` })
    orderId = await createSalesOrderFixture(request, token)
    await createOrderLineFixture(request, token, orderId, { productId, name: productTitle })

    const warehouse = await apiRequest(request, 'POST', '/api/wms/warehouses', {
      token,
      data: { ...scope, name: `QA WMS Warehouse ${stamp}`, code: `QA-WH-${stamp}`, isActive: true },
    })
    expect(warehouse.ok()).toBe(true)
    warehouseId = expectId((await readJsonSafe<{ id?: string }>(warehouse))?.id, 'Warehouse creation requires an id')
    const path = `/api/wms/sales-orders/${orderId}/warehouse-assignment`
    const assignment = await apiRequest(request, 'PUT', path, { token, data: { ...scope, warehouseId } })
    expect(assignment.ok()).toBe(true)
    const detail = await apiRequest(request, 'GET', path, { token })
    expect(detail.status()).toBe(200)
    expect(await detail.json()).toMatchObject({ assignment: { salesOrderId: orderId, warehouseId } })
  } finally {
    if (orderId && warehouseId) {
      await apiRequest(request, 'DELETE', `/api/wms/sales-orders/${orderId}/warehouse-assignment`, { token, data: scope }).catch(() => undefined)
    }
    await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', warehouseId)
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    await deleteCatalogProductIfExists(request, token, productId)
    await restoreToggle()
  }
})
