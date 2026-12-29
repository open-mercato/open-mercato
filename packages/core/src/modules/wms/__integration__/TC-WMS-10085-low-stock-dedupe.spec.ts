import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  dismissNotificationIfExists,
  listNotifications,
} from '@open-mercato/core/helpers/integration/notificationsFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchReservations,
  postAction,
} from './helpers/wmsFixtures'
import { WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'notifications', 'directory'],
}

const LOW_STOCK_TYPE = 'wms.inventory.low_stock'
const POLL_OPTIONS = { timeout: 30_000, intervals: [250, 500, 1_000] }

type LowStockNotice = {
  id: string
  state: string
  availableQuantity: string
}

async function listActiveLowStock(
  request: APIRequestContext,
  token: string,
  catalogVariantId: string,
): Promise<LowStockNotice[]> {
  const { items } = await listNotifications(request, token, {
    type: LOW_STOCK_TYPE,
    sourceEntityId: catalogVariantId,
    pageSize: 100,
  })
  return items
    .map((item) => {
      const variables = (item.bodyVariables ?? {}) as Record<string, unknown>
      return {
        id: String(item.id),
        state: String(variables.state ?? ''),
        availableQuantity: String(variables.availableQuantity ?? ''),
      }
    })
    .sort((left, right) => left.state.localeCompare(right.state))
}

test.describe('TC-WMS-10085: Low-stock notifications are deduplicated and exclude dock stock', () => {
  test('refreshes one notification per variant state, ignores dock stock, re-notifies after dismissal and stays organization-scoped', async ({ request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [...WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES, 'notifications.view'],
    )

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let binLocationId: string | null = null
    let dockLocationId: string | null = null
    let profileId: string | null = null
    let otherOrganizationId: string | null = null
    let otherRoleId: string | null = null
    let otherUserId: string | null = null

    const adjust = async (locationId: string, delta: number) =>
      postAction(request, adminToken, '/api/wms/inventory/adjust', {
        ...scopeIds,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta,
        reason: 'TC-WMS-10085 seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
    const reserve = async (quantity: number) =>
      postAction(request, adminToken, '/api/wms/inventory/reserve', {
        ...scopeIds,
        warehouseId,
        catalogVariantId: variantId,
        quantity,
        sourceType: 'manual',
        sourceId: randomUUID(),
      })
    const expectAdminNotices = async (expected: Array<Pick<LowStockNotice, 'state' | 'availableQuantity'>>) => {
      await expect
        .poll(
          async () =>
            (await listActiveLowStock(request, adminToken, variantId!)).map(({ state, availableQuantity }) => ({
              state,
              availableQuantity,
            })),
          POLL_OPTIONS,
        )
        .toEqual(expected)
      return listActiveLowStock(request, adminToken, variantId!)
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-10085 Product ${suffix}`,
        sku: `TCW10085-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-10085 Variant ${suffix}`,
        sku: `TCW10085-V-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scopeIds,
        name: `TC-WMS-10085 Warehouse ${suffix}`,
        code: `TCW85${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      binLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scopeIds,
        warehouseId,
        code: `BIN-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      dockLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scopeIds,
        warehouseId,
        code: `DOCK-${suffix}`,
        type: 'dock',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        ...scopeIds,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        reorderPoint: 20,
        safetyStock: 5,
      })

      otherOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-WMS-10085 Other Org ${suffix}`,
        tenantId: scope.tenantId,
      })
      otherRoleId = await createRoleFixture(request, superadminToken, {
        name: `TC-WMS-10085 Other Org Viewer ${suffix}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: otherRoleId,
        features: ['wms.view', 'notifications.view'],
        organizations: [otherOrganizationId],
      })
      const otherEmail = `tc-wms-10085-${suffix}@example.com`
      const otherPassword = `Low-stock-7-${randomUUID()}!`
      otherUserId = await createUserFixture(request, superadminToken, {
        email: otherEmail,
        password: otherPassword,
        organizationId: otherOrganizationId,
        roles: [otherRoleId],
      })
      const otherToken = await getAuthToken(request, otherEmail, otherPassword)
      expect(getTokenScope(otherToken).organizationId).toBe(otherOrganizationId)

      await adjust(binLocationId, 10)
      const [initial] = await expectAdminNotices([{ state: 'below_reorder_point', availableQuantity: '10' }])

      await adjust(dockLocationId, 15)
      await reserve(1)
      await expectAdminNotices([{ state: 'below_reorder_point', availableQuantity: '9' }])
      await reserve(1)
      await expectAdminNotices([{ state: 'below_reorder_point', availableQuantity: '8' }])
      await reserve(1)
      const [refreshed] = await expectAdminNotices([{ state: 'below_reorder_point', availableQuantity: '7' }])
      expect(refreshed.id).toBe(initial.id)

      await reserve(3)
      const [reorderNotice, safetyNotice] = await expectAdminNotices([
        { state: 'below_reorder_point', availableQuantity: '7' },
        { state: 'below_safety_stock', availableQuantity: '4' },
      ])
      expect(reorderNotice.id).toBe(initial.id)
      expect(safetyNotice.id).not.toBe(initial.id)

      const otherVisible = await listNotifications(request, otherToken, {
        type: LOW_STOCK_TYPE,
        sourceEntityId: variantId,
        pageSize: 100,
      })
      expect(otherVisible.total).toBe(0)
      expect(otherVisible.items).toEqual([])
      const crossOrgDismiss = await apiRequest(
        request,
        'PUT',
        `/api/notifications/${encodeURIComponent(safetyNotice.id)}/dismiss`,
        { token: otherToken },
      )
      expect(crossOrgDismiss.ok()).toBe(false)
      await expectAdminNotices([
        { state: 'below_reorder_point', availableQuantity: '7' },
        { state: 'below_safety_stock', availableQuantity: '4' },
      ])

      const dismissResponse = await apiRequest(
        request,
        'PUT',
        `/api/notifications/${encodeURIComponent(safetyNotice.id)}/dismiss`,
        { token: adminToken },
      )
      expect(dismissResponse.ok()).toBe(true)
      await expectAdminNotices([{ state: 'below_reorder_point', availableQuantity: '7' }])

      await reserve(1)
      const [stillReorder, renotified] = await expectAdminNotices([
        { state: 'below_reorder_point', availableQuantity: '7' },
        { state: 'below_safety_stock', availableQuantity: '3' },
      ])
      expect(stillReorder.id).toBe(initial.id)
      expect(renotified.id).not.toBe(safetyNotice.id)

      expect(
        (await listNotifications(request, otherToken, { type: LOW_STOCK_TYPE, sourceEntityId: variantId })).total,
      ).toBe(0)
    } finally {
      try {
        if (warehouseId) {
          const reservations = await fetchReservations(request, adminToken, { warehouseId, status: 'active' })
          for (const reservation of reservations) {
            await postAction(request, adminToken, '/api/wms/inventory/release', {
              ...scopeIds,
              reservationId: reservation.id,
              reason: 'TC-WMS-10085 cleanup',
            })
          }
        }
        if (variantId) {
          const notices = await listActiveLowStock(request, adminToken, variantId).catch(() => [])
          for (const notice of notices) {
            await dismissNotificationIfExists(request, adminToken, notice.id)
          }
        }
      } finally {
        try {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', dockLocationId)
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binLocationId)
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
          await deleteCatalogProductIfExists(request, adminToken, productId)
          await deleteUserIfExists(request, superadminToken, otherUserId)
          await deleteRoleIfExists(request, superadminToken, otherRoleId)
          await deleteOrganizationIfExists(request, superadminToken, otherOrganizationId)
        } finally {
          await restoreAdminAcl()
        }
      }
    }
  })
})
