import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, deleteInventoryImportFixtures, ensureRoleFeatures, fetchBalance, toNumber } from './helpers/wmsFixtures'
import {
  inventoryOperationsSection,
  waitForInventoryMutationScope,
  WMS_IMPORT_FEATURES,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type ImportValidationResponse = {
  ok?: boolean
  rows?: Array<{
    status?: string
    errors?: string[]
    resolved?: { delta?: number }
  }>
}

test.describe('TC-WMS-IMPORT-SEP-001: Inventory CSV import accepts semicolon-separated files', () => {
  test('validates a quoted semicolon CSV over the API and applies it in the Polish import dialog', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const warehouseCode = `TCSEPW${suffix}`
    const locationCode = `BIN-${suffix}`
    const variantSku = `TCSEP-V-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      ...WMS_IMPORT_FEATURES,
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let variantId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-IMPORT-SEP ${suffix}`,
        sku: `TCSEP-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-IMPORT-SEP Variant ${suffix}`,
        sku: variantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-IMPORT-SEP Warehouse ${suffix}`,
        code: warehouseCode,
        city: 'Warsaw',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: locationCode,
        type: 'bin',
        isActive: true,
      })

      const csv = [
        'warehouse_code;location_code;notes;sku;quantity;lot_number;serial_number',
        `${warehouseCode};${locationCode};"Rack A; boxed, marked ""fragile""";"${variantSku}";7;;`,
      ].join('\r\n')

      const response = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          csv,
        },
      })
      expect(response.ok(), `validate failed: ${response.status()}`).toBeTruthy()
      const validation = (await readJsonSafe<ImportValidationResponse>(response)) ?? {}
      expect(validation.rows?.[0]?.errors ?? []).toEqual([])
      expect(validation.ok).toBe(true)
      expect(validation.rows?.[0]?.resolved?.delta).toBe(7)

      await setAuthSessionCookies(page, adminToken, { locale: 'pl' })
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      await inventoryOperationsSection(page).getByRole('button', { name: 'Import z CSV' }).click()
      const importDialog = page.getByRole('dialog', { name: 'Import z CSV' })
      await expect(importDialog).toBeVisible()
      await expect(importDialog.getByText('CSV · przecinek lub średnik (wykrywany automatycznie)')).toBeVisible()

      await importDialog.locator('input[type="file"]').setInputFiles({
        name: `wms-import-sep-${suffix}.csv`,
        mimeType: 'text/csv',
        buffer: Buffer.from(`\uFEFF${csv}\r\n`),
      })
      await expect(importDialog.getByText(`wms-import-sep-${suffix}.csv`)).toBeVisible()

      await importDialog.getByRole('button', { name: 'Dalej' }).click()
      await expect(importDialog.getByText('Krok 2 z 3 · Mapowanie kolumn CSV na pola')).toBeVisible()
      await expect(importDialog.getByText('Zmapowane kolumny: 6 z 7 · wykryte wiersze: 1')).toBeVisible()

      await importDialog.getByRole('button', { name: 'Dalej' }).click()
      await expect(importDialog.getByText('Krok 3 z 3 · Podgląd i import')).toBeVisible()
      const applyButton = importDialog.getByRole('button', { name: 'Importuj wiersze (1)' })
      await expect(applyButton).toBeInViewport({ ratio: 1 })
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await test.info().attach('semicolon-import-preview', {
          body: await importDialog.screenshot(), contentType: 'image/png',
        })
      }
      await applyButton.dblclick()
      await expect(page.getByText('Import zakończony (zastosowane: 1, pominięte: 0).').first()).toBeVisible()
      await expect(importDialog).toBeHidden()
      const balance = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(7)
    } finally {
      try {
        await deleteInventoryImportFixtures(request, adminToken, { productId, warehouseId, locationId, variantId })
      } finally {
        await restoreAdminAcl()
      }
    }
  })
})
