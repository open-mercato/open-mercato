import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createProductFixture, createVariantFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteGeneralEntityIfExists, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'
import { ensureEnglishLocale, WMS_INVENTORY_MUTATION_FEATURES } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const TRACKED_STOCK_MESSAGE = 'This product still holds lot- or serial-tracked stock. Release its reservations and allocations, then move or adjust that stock to zero before turning off lot or serial tracking or deleting this inventory profile.'

type ProfileRow = { id?: string; track_lot?: boolean | null }

test.describe('TC-WMS-PROFILE-STOCK-001: an inventory profile keeps its lot tracking while lot-tracked stock remains', () => {
  test('refuses to turn off lot tracking or archive the profile from the API and the configuration page until the lot is empty', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(token)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const suffix = randomUUID().slice(0, 8)
    const productTitle = `TC-WMS-PROFILE-STOCK-001 Product ${suffix}`
    const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [...WMS_INVENTORY_MUTATION_FEATURES])

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let lotId: string | null = null
    let stockedAdjust: Record<string, unknown> | null = null

    try {
      productId = await createProductFixture(request, token, { title: productTitle, sku: `TCWPS-P-${suffix}` })
      variantId = await createVariantFixture(request, token, { productId, name: `TC-WMS-PROFILE-STOCK-001 Variant ${suffix}`, sku: `TCWPS-V-${suffix}` })
      warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', { ...scopeIds, name: `TC-WMS-PROFILE-STOCK-001 ${suffix}`, code: `TCWPS${suffix}`, isActive: true })
      locationId = await createCrudFixture(request, token, '/api/wms/locations', { ...scopeIds, warehouseId, code: `TCWPS-B-${suffix}`, type: 'bin', isActive: true })
      profileId = await createCrudFixture(request, token, '/api/wms/inventory-profiles', {
        ...scopeIds,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        trackLot: true,
      })
      lotId = await createCrudFixture(request, token, '/api/wms/lots', { ...scopeIds, catalogVariantId: variantId, sku: `TCWPS-V-${suffix}`, lotNumber: `LOT-${suffix}` })
      const adjustBody = { ...scopeIds, warehouseId, locationId, catalogVariantId: variantId, lotId, performedBy: scope.userId, reason: 'TC-WMS-PROFILE-STOCK-001', referenceType: 'manual' }
      await postAction(request, token, '/api/wms/inventory/adjust', { ...adjustBody, delta: 5, referenceId: randomUUID() })
      stockedAdjust = { ...adjustBody, delta: -5 }

      const trackingOff = await apiRequest(request, 'PUT', '/api/wms/inventory-profiles', { token, data: { id: profileId, trackLot: false } })
      expect(trackingOff.status()).toBe(409)
      await expect(readJsonSafe(trackingOff)).resolves.toMatchObject({ code: 'inventory_profile_has_tracked_stock', error: TRACKED_STOCK_MESSAGE })

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/config/wms')
      const row = page.getByRole('row').filter({ hasText: productTitle })
      await expect(row).toHaveCount(1, { timeout: 15_000 })
      const actionsButton = row.getByRole('button', { name: 'Open actions' })
      await actionsButton.focus()
      await actionsButton.press('Enter')
      await page.getByRole('menuitem', { name: /^Delete$/i }).click()
      const confirmDialog = page.getByRole('alertdialog').first()
      await expect(confirmDialog).toContainText(/Archive inventory profile/i)
      const archive = await waitForApiMutation(page, '/api/wms/inventory-profiles', async () => {
        await confirmDialog.getByRole('button', { name: /^Confirm$/i }).click()
      }, 'DELETE', 20_000)
      expect(archive.status()).toBe(409)
      await expect(page.getByText(TRACKED_STOCK_MESSAGE)).toBeVisible({ timeout: 10_000 })

      const profiles = await apiRequest(request, 'GET', `/api/wms/inventory-profiles?catalogVariantId=${encodeURIComponent(variantId)}&page=1&pageSize=10`, { token })
      expect(profiles.ok()).toBeTruthy()
      const items = (await readJsonSafe<{ items?: ProfileRow[] }>(profiles))?.items ?? []
      expect(items.map((item) => [item.id, item.track_lot])).toEqual([[profileId, true]])

      await postAction(request, token, '/api/wms/inventory/adjust', { ...stockedAdjust, referenceId: randomUUID() })
      stockedAdjust = null
      const emptyArchive = await apiRequest(request, 'DELETE', `/api/wms/inventory-profiles?id=${encodeURIComponent(profileId)}`, { token })
      expect(emptyArchive.status()).toBe(200)
      profileId = null
    } finally {
      try {
        if (stockedAdjust) {
          await apiRequest(request, 'POST', '/api/wms/inventory/adjust', { token, data: { ...stockedAdjust, referenceId: randomUUID() } })
        }
        await deleteGeneralEntityIfExists(request, token, '/api/wms/inventory-profiles', profileId)
        await deleteGeneralEntityIfExists(request, token, '/api/wms/lots', lotId)
        await deleteGeneralEntityIfExists(request, token, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, token, productId)
      } finally {
        await restoreAcl()
      }
    }
  })
})
