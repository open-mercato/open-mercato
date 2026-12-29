import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalance,
  fetchReservations,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'
import {
  ensureEnglishLocale,
  inventoryConsoleSection,
  waitForInventoryMutationScope,
  WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES,
  WMS_INVENTORY_ROW_ACTION_LABELS,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const SYSTEM_ONLY_ERROR = 'checkout_reservation_is_system_only'

async function setReservationSourceType(reservationId: string, sourceType: 'checkout' | 'manual'): Promise<void> {
  await withClient(async (client) => {
    await client.query('update wms_inventory_reservations set source_type = $1 where id = $2', [
      sourceType,
      reservationId,
    ])
  })
}

async function expectSystemOnlyRefusal(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<void> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.status(), `POST ${path}`).toBe(400)
  await expect(readJsonSafe(response)).resolves.toMatchObject({ error: SYSTEM_ONLY_ERROR })
}

test.describe('TC-WMS-CHECKOUT-SOURCE-001: the checkout reservation source is system-only', () => {
  test('refuses checkout reserve, release and allocate and hides the console actions', async ({ page, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const variantSku = `TCWCO-V-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      ...WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES,
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let reservationId: string | null = null
    let flippedToCheckout = false

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-CHECKOUT ${suffix}`,
        sku: `TCWCO-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-CHECKOUT Variant ${suffix}`,
        sku: variantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-CHECKOUT WH ${suffix}`,
        code: `TCWCO${suffix}`,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `CO-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        quantity: 8,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      await expectSystemOnlyRefusal(request, adminToken, '/api/wms/inventory/reserve', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        catalogVariantId: variantId,
        quantity: 2,
        sourceType: 'checkout',
        sourceId: randomUUID(),
      })
      const balanceAfterRefusedReserve = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(balanceAfterRefusedReserve?.quantity_reserved)).toBe(0)
      expect(await fetchReservations(request, adminToken, { warehouseId, catalogVariantId: variantId })).toHaveLength(0)

      const reserveBody = await postAction<{ reservationId: string }>(
        request,
        adminToken,
        '/api/wms/inventory/reserve',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          catalogVariantId: variantId,
          quantity: 3,
          sourceType: 'manual',
          sourceId: randomUUID(),
        },
      )
      reservationId = reserveBody.reservationId
      expect(reservationId).toBeTruthy()

      await setReservationSourceType(reservationId, 'checkout')
      flippedToCheckout = true

      await expectSystemOnlyRefusal(request, adminToken, '/api/wms/inventory/release', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        reservationId,
        reason: 'TC-WMS-CHECKOUT-SOURCE-001 release attempt',
      })
      await expectSystemOnlyRefusal(request, adminToken, '/api/wms/inventory/allocate', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        reservationId,
      })

      const reservationsAfterRefusals = await fetchReservations(request, adminToken, {
        warehouseId,
        catalogVariantId: variantId,
      })
      const checkoutRow = reservationsAfterRefusals.find((item) => item.id === reservationId)
      expect(checkoutRow?.status).toBe('active')
      expect(checkoutRow?.source_type).toBe('checkout')
      const balanceAfterRefusals = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(balanceAfterRefusals?.quantity_reserved)).toBe(3)
      expect(toNumber(balanceAfterRefusals?.quantity_allocated)).toBe(0)

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)
      const reservationRow = inventoryConsoleSection(page, 'reservations')
        .getByRole('row')
        .filter({ hasText: variantSku })
        .first()
      await expect(reservationRow).toBeVisible({ timeout: 15_000 })
      await expect(reservationRow).toContainText('Checkout')
      await expect(
        reservationRow.getByRole('button', { name: WMS_INVENTORY_ROW_ACTION_LABELS.openActions }),
      ).toHaveCount(0)
    } finally {
      if (reservationId) {
        if (flippedToCheckout) {
          await setReservationSourceType(reservationId, 'manual').catch(() => undefined)
        }
        await apiRequest(request, 'POST', '/api/wms/inventory/release', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            reservationId,
            reason: 'TC-WMS-CHECKOUT-SOURCE-001 cleanup',
          },
        }).catch(() => undefined)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
