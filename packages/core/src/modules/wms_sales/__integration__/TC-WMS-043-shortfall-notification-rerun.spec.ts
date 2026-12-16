import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  dismissNotificationIfExists,
  listNotifications,
} from '@open-mercato/core/helpers/integration/notificationsFixtures'
import {
  createOrderLineFixture,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import { ensureBooleanFeatureToggle, ensureRoleFeatures } from '../../wms/__integration__/helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales', 'wms_sales', 'feature_toggles', 'notifications'],
}

const SHORTFALL_TYPE = 'wms.inventory.reservation_shortfall'

async function fetchConfirmedStatusId(request: APIRequestContext, token: string): Promise<string> {
  const response = await apiRequest(request, 'GET', '/api/sales/order-statuses?page=1&pageSize=100', { token })
  expect(response.ok(), `Failed GET /api/sales/order-statuses: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; value?: string | null }> }>(response)
  const status = body?.items?.find((item) => item.value === 'confirmed') ?? null
  return expectId(status?.id, 'Missing order status "confirmed"')
}

type ShortfallNotification = { id: string; status: string }

async function listOrderShortfallNotifications(
  request: APIRequestContext,
  token: string,
  orderId: string,
): Promise<ShortfallNotification[]> {
  const notifications = await listNotifications(request, token, {
    type: SHORTFALL_TYPE,
    sourceEntityId: orderId,
    pageSize: 100,
  })
  return notifications.items.flatMap((item) =>
    typeof item.id === 'string' ? [{ id: item.id, status: String(item.status ?? '') }] : [],
  )
}

test.describe('TC-WMS-043: Re-running reservation does not pile up shortfall notifications', () => {
  test('keeps one shortfall notification per order across repeated re-runs', async ({ request }) => {
    test.setTimeout(90_000)
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreSalesOrderToggle = await ensureBooleanFeatureToggle(
      request,
      superadminToken,
      'wms_integration_sales_order_inventory',
      'Sales Order Inventory Reservation',
      'Allows WMS to reserve and release inventory from sales order lifecycle events.',
      'wms',
    )
    let restoreAdminAcl: (() => Promise<void>) | null = null
    let productId: string | null = null
    let orderId: string | null = null

    try {
      restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
        'wms.view',
        'wms.manage_reservations',
      ])
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-043 Shortfall ${suffix}`,
        sku: `TCW43-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-043 Variant ${suffix}`,
        sku: `TCW43-V-${suffix}`,
        isDefault: true,
      })
      orderId = await createSalesOrderFixture(request, adminToken)
      await createOrderLineFixture(request, adminToken, orderId, {
        productId,
        productVariantId: variantId,
        quantity: 4,
        name: `TC-WMS-043 line ${suffix}`,
      })

      const confirmedStatusId = await fetchConfirmedStatusId(request, superadminToken)
      const confirmResponse = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token: adminToken,
        data: { id: orderId, statusEntryId: confirmedStatusId },
      })
      expect(confirmResponse.ok(), `Failed PUT /api/sales/orders confirm: ${confirmResponse.status()}`).toBeTruthy()

      const confirmedOrderId = orderId
      await expect
        .poll(async () => (await listOrderShortfallNotifications(request, adminToken, confirmedOrderId)).length, {
          timeout: 30_000,
          intervals: [250, 500, 1_000],
        })
        .toBe(1)
      const [initialNotification] = await listOrderShortfallNotifications(request, adminToken, confirmedOrderId)
      const readResponse = await apiRequest(
        request,
        'PUT',
        `/api/notifications/${encodeURIComponent(initialNotification.id)}/read`,
        { token: adminToken },
      )
      expect(readResponse.ok(), `Failed to mark notification read: ${readResponse.status()}`).toBeTruthy()

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const rerunResponse = await apiRequest(
          request,
          'POST',
          `/api/wms/sales-orders/${encodeURIComponent(confirmedOrderId)}/re-run-reservation`,
          {
            token: adminToken,
            data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
          },
        )
        expect(rerunResponse.ok(), `Failed re-run reservation: ${rerunResponse.status()}`).toBeTruthy()
      }

      await expect
        .poll(
          async () =>
            (await listOrderShortfallNotifications(request, adminToken, confirmedOrderId)).some(
              (item) => item.status === 'unread',
            ),
          { timeout: 30_000, intervals: [250, 500, 1_000] },
        )
        .toBe(true)
      const afterRerun = await listOrderShortfallNotifications(request, adminToken, confirmedOrderId)
      expect(afterRerun).toEqual([{ id: initialNotification.id, status: 'unread' }])
    } finally {
      if (orderId) {
        for (const role of ['admin', 'superadmin', 'employee'] as const) {
          const token = await getAuthToken(request, role).catch(() => null)
          if (!token) continue
          const notifications = await listOrderShortfallNotifications(request, token, orderId).catch(() => [])
          for (const notification of notifications) {
            await dismissNotificationIfExists(request, token, notification.id)
          }
        }
        await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      }
      await deleteCatalogProductIfExists(request, adminToken, productId)
      if (restoreAdminAcl) await restoreAdminAcl()
      await restoreSalesOrderToggle()
    }
  })
})
