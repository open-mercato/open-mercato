import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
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
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalancesAtLocation,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'
import {
  ensureEnglishLocale,
  fillCombobox,
  selectLocationComboboxOption,
  submitInventoryDialog,
  WMS_INVENTORY_ROW_ACTION_LABELS,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test.describe('TC-WMS-MOVE-LOT-001 move dialog opened from a lot row', () => {
  test('moves the newly selected variant without the original lot', async ({ page, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const lotNumber = `MVLOT-${suffix}`
    const otherVariantSku = `TCMVL-B-${suffix}`
    const warehouseName = `TC-WMS-MOVE-LOT Warehouse ${suffix}`
    const fromLocationCode = `MVL-FROM-${suffix}`
    const toLocationCode = `MVL-TO-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let fromLocationId: string | null = null
    let toLocationId: string | null = null
    let lotId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-MOVE-LOT Product ${suffix}`,
        sku: `TCMVL-P-${suffix}`,
      })
      const lotVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-MOVE-LOT Lot Variant ${suffix}`,
        sku: `TCMVL-A-${suffix}`,
      })
      const otherVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-MOVE-LOT Other Variant ${suffix}`,
        sku: otherVariantSku,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: `TCMVLW${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      fromLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: fromLocationCode,
        type: 'bin',
        isActive: true,
      })
      toLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: toLocationCode,
        type: 'bin',
        isActive: true,
      })
      lotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: lotVariantId,
        sku: `TCMVL-A-${suffix}`,
        lotNumber,
        status: 'available',
      })

      for (const seed of [
        { catalogVariantId: lotVariantId, lotId },
        { catalogVariantId: otherVariantId },
      ]) {
        await postAction(request, adminToken, '/api/wms/inventory/adjust', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId: fromLocationId,
          ...seed,
          delta: 5,
          reason: 'TC-WMS-MOVE-LOT seed',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        })
      }

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/wms/lots')
      await page.getByPlaceholder(/search lots/i).fill(lotNumber)
      const lotRow = page.getByRole('row').filter({ hasText: lotNumber }).first()
      await expect(lotRow).toBeVisible({ timeout: 15_000 })
      await lotRow.getByRole('button', { name: WMS_INVENTORY_ROW_ACTION_LABELS.openActions }).click()
      await page.getByRole('menuitem', { name: WMS_INVENTORY_ROW_ACTION_LABELS.move }).click()

      const moveDialog = page.getByRole('dialog').filter({ hasText: /Move inventory/i }).first()
      await expect(moveDialog).toBeVisible()

      await fillCombobox(page, 'Search variant or SKU', otherVariantSku, {
        scope: moveDialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      await fillCombobox(page, 'Select warehouse', warehouseName, {
        scope: moveDialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: 'Select source location',
      })
      await selectLocationComboboxOption(page, moveDialog, 'Select source location', fromLocationCode)
      await selectLocationComboboxOption(page, moveDialog, 'Select destination location', toLocationCode)
      const reasonTrigger = moveDialog.getByRole('combobox').filter({ hasText: 'Select reason' })
      await reasonTrigger.click()
      const reasonListbox = page.getByRole('listbox').last()
      await expect(reasonListbox).toBeVisible({ timeout: 10_000 })
      await page.getByRole('option', { name: 'Transfer' }).click()
      // Commit the reason before submitting: the trigger re-renders with the picked
      // value once Radix's onValueChange flushes, and nothing else in this flow
      // waits for that -- submitting on a stale, still-"Select reason" trigger is the
      // one field here with no committed-value check, unlike every other field above.
      await expect(reasonListbox).toBeHidden({ timeout: 5_000 })
      await expect(moveDialog.getByRole('combobox').filter({ hasText: 'Transfer' })).toBeVisible({
        timeout: 5_000,
      })

      const response = await submitInventoryDialog(page, moveDialog, {
        submitTestId: 'wms-inventory-move-submit',
        apiPath: '/api/wms/inventory/move',
        // Observed first-attempt flake: the dialog stayed open and no response
        // arrived within the helper's 20s default. The full interaction (login
        // through submit) measured up to ~13s on a healthy, warm app in a clean
        // rerun (6/6 passed) -- that leaves too little margin against ordinary
        // shared-machine latency. Widen just this wait; test.slow() already
        // covers the overall test timeout.
        timeoutMs: 35_000,
      })
      const requestBody = response.request().postDataJSON() as Record<string, unknown>
      expect(requestBody.catalogVariantId).toBe(otherVariantId)
      expect(requestBody).not.toHaveProperty('lotId')
      expect(response.status()).toBe(200)

      const targetBalances = await fetchBalancesAtLocation(request, adminToken, toLocationId)
      const movedBalance = targetBalances.find((item) => item.catalog_variant_id === otherVariantId)
      expect(toNumber(movedBalance?.quantity_on_hand)).toBe(1)
      const sourceBalances = await fetchBalancesAtLocation(request, adminToken, fromLocationId)
      const lotBalance = sourceBalances.find((item) => item.catalog_variant_id === lotVariantId)
      expect(toNumber(lotBalance?.quantity_on_hand)).toBe(5)
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', toLocationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', fromLocationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
