import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  deleteInventoryImportFixtures,
  ensureRoleFeatures,
  fetchBalance,
  toNumber,
} from './helpers/wmsFixtures'
import {
  inventoryOperationsSection,
  waitForInventoryMutationScope,
  WMS_IMPORT_FEATURES,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test.describe('TC-WMS-IMPORT-DUP-001: Inventory CSV import handles duplicate headers by column position', () => {
  test('rejects duplicate quantity headers via API and lets the operator select the intended duplicate column in the UI', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const warehouseCode = `TCWDUPW${suffix}`
    const locationCode = `BIN-${suffix}`
    const variantSku = `TCWDUP-V-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      ...WMS_IMPORT_FEATURES,
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let variantId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-IMPORT-DUP ${suffix}`,
        sku: `TCWDUP-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-IMPORT-DUP Variant ${suffix}`,
        sku: variantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-IMPORT-DUP Warehouse ${suffix}`,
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
        'warehouse_code,location_code,sku,quantity,quantity',
        `${warehouseCode},${locationCode},${variantSku},4,40`,
      ].join('\n')

      const rejectResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          csv,
        },
      })
      expect(rejectResponse.status()).toBe(400)
      const rejectBody = (await readJsonSafe<{ error?: string; conflicts?: Array<{ positions?: number[] }> }>(rejectResponse)) ?? {}
      expect(rejectBody.error ?? '').toContain('columns 4, 5')
      expect(rejectBody.conflicts?.[0]?.positions).toEqual([4, 5])

      await setAuthSessionCookies(page, adminToken, { locale: 'en' })
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      await inventoryOperationsSection(page).getByRole('button', { name: 'Import CSV' }).click()
      const dialog = page.getByRole('dialog', { name: 'Import CSV' })
      await expect(dialog).toBeVisible()

      await dialog.locator('input[type="file"]').setInputFiles({
        name: `wms-dup-${suffix}.csv`,
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      })
      await expect(dialog.getByText('wms-dup-' + suffix + '.csv')).toBeVisible()
      await expect(dialog.getByText(/1 rows · .* · detected/)).toBeVisible()

      const nextButton = dialog.getByRole('button', { name: 'Next', exact: true })
      await nextButton.click()

      await expect(dialog.getByText('Column 4', { exact: true })).toBeVisible()
      await expect(dialog.getByText('Column 5', { exact: true })).toBeVisible()
      await expect(dialog.getByText(/Multiple columns are mapped to the same field/)).toBeVisible()
      await expect(nextButton).toBeDisabled()

      // Skip the second duplicate quantity column so the first value (4) is imported.
      await dialog.getByRole('combobox', { name: 'quantity (Column 5)' }).click()
      await page.getByRole('option', { name: '— skip column' }).click()
      await expect(nextButton).toBeEnabled()

      const [validated] = await Promise.all([
        page.waitForResponse((response) => (
          response.request().method() === 'POST'
          && response.url().endsWith('/api/wms/inventory/import/validate')
        )),
        nextButton.click(),
      ])
      expect(validated.status()).toBe(200)
      const applyButton = dialog.getByRole('button', { name: 'Import 1 rows' })
      await expect(applyButton).toBeVisible()
      await applyButton.click()

      await expect(dialog).toBeHidden()
      const balance = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(4)
    } finally {
      try {
        await deleteInventoryImportFixtures(request, adminToken, { productId, warehouseId, locationId, variantId })
      } finally {
        await restoreAdminAcl()
      }
    }
  })
})
