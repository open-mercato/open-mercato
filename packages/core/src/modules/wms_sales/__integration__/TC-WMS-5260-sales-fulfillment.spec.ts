import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequestWithSelectedOrg, createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createOrderLineFixture, createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { fetchBalance, fetchReservations, toNumber, withReceivedStock } from '../../wms/__integration__/helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'sales', 'wms'],
  requiredEnvVars: ['OM_WMS_STANDALONE_SCENARIO'],
}

async function updateOrderStatus(request: APIRequestContext, token: string, orderId: string, value: 'confirmed' | 'canceled') {
  const statuses = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(statuses.ok()).toBeTruthy()
  const body = await readJsonSafe<{ items: Array<{ id: string; value: string }> }>(statuses)
  const statusEntryId = expectId(body?.items.find((item) => item.value === value)?.id, `Missing system order status ${value}`)
  const response = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } })
  expect(response.ok(), `Failed to set Sales order status ${value}: ${response.status()}`).toBeTruthy()
  await drainIntegrationQueue('events')
}

test('Sales fulfillment preserves assignment and stock reservation lifecycle', async ({ page, request }) => {
  const scenario = process.env.OM_WMS_STANDALONE_SCENARIO
  test.skip(scenario !== 'fulfillment' && scenario !== 'legacy', 'Covers explicit and legacy Sales integrations')
  test.setTimeout(60_000)

  await withReceivedStock(request, async ({ token, scope, productId, variantId, warehouseId }) => {
    const employeeToken = await getAuthToken(request, 'employee')
    const superadminToken = await getAuthToken(request, 'superadmin')
    let orderId: string | null = null
    let assignmentPath: string | null = null
    let otherOrganizationId: string | null = null
    try {
      orderId = await createSalesOrderFixture(request, token)
      await createOrderLineFixture(request, token, orderId, { productId, productVariantId: variantId, quantity: 3 })
      assignmentPath = `/api/wms/sales-orders/${orderId}/warehouse-assignment`
      const forbidden = await apiRequest(request, 'PUT', assignmentPath, { token: employeeToken, data: { ...scope, warehouseId } })
      expect(forbidden.status()).toBe(403)
      const assigned = await apiRequest(request, 'PUT', assignmentPath, { token, data: { ...scope, warehouseId } })
      expect(assigned.ok()).toBeTruthy()
      const assignment = await apiRequest(request, 'GET', assignmentPath, { token })
      expect(assignment.ok()).toBeTruthy()
      expect(await assignment.json()).toMatchObject({ assignment: { salesOrderId: orderId, warehouseId } })

      otherOrganizationId = await createOrganizationFixture(request, superadminToken, {
        tenantId: scope.tenantId, name: `Other organization ${orderId.slice(0, 8)}`,
      })
      const otherAssignment = await apiRequestWithSelectedOrg(request, 'GET', assignmentPath, {
        token: superadminToken, selectedOrgId: otherOrganizationId,
      })
      expect(otherAssignment.status()).toBe(200)
      expect(await otherAssignment.json()).toEqual({ assignment: null })

      await updateOrderStatus(request, token, orderId, 'confirmed')
      const active = await fetchReservations(request, token, { warehouseId, sourceId: orderId, status: 'active' })
      expect(active).toEqual([expect.objectContaining({ catalog_variant_id: variantId, status: 'active' })])
      expect(toNumber(active[0]?.quantity)).toBe(3)

      await login(page, 'admin')
      await page.goto(`/backend/sales/orders/${orderId}`)
      await expect(page.getByText('WMS stock context', { exact: true })).toBeVisible()
      await expect(page.getByText('Explicit assignment overrides reservation-derived warehouse context.', { exact: true })).toBeVisible()
      if (scenario === 'fulfillment') {
        await test.info().attach('Sales warehouse assignment without Customers', { body: await page.screenshot(), contentType: 'image/png' })
      }

      await updateOrderStatus(request, token, orderId, 'canceled')
      const released = await fetchReservations(request, token, { warehouseId, sourceId: orderId, status: 'released' })
      expect(released).toEqual([expect.objectContaining({ catalog_variant_id: variantId, status: 'released' })])
      expect(toNumber((await fetchBalance(request, token, warehouseId, variantId))?.quantity_reserved)).toBe(0)
    } finally {
      if (assignmentPath) await apiRequest(request, 'DELETE', assignmentPath, { token, data: scope }).catch(() => undefined)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteOrganizationIfExists(request, superadminToken, otherOrganizationId)
    }
  })
})
