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
import { createCrudFixture, ensureRoleFeatures } from './helpers/wmsFixtures'
import {
  escapeForRegex,
  fillCombobox,
  inventoryOperationsSection,
  waitForInventoryMutationScope,
  WMS_IMPORT_FEATURES,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test.describe('TC-WMS-INACTIVE-LOCATION-UI-001: Inactive location preview and inventory dialog pickers', () => {
  test('shows translated inactive_location preview error in Import CSV and excludes inactive locations as destinations while keeping them as move sources (#12066, #12067)', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [...WMS_IMPORT_FEATURES],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let activeLocationId: string | null = null
    let inactiveLocationId: string | null = null

    const warehouseName = `TC-INACT-UI WH ${suffix}`
    const warehouseCode = `TCIU${suffix}`
    const activeCode = `ACT-${suffix}`
    const inactiveCode = `INACT-${suffix}`
    const sku = `TCIU-SKU-${suffix}`

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-INACTIVE-UI ${suffix}`,
        sku: `TCIU-P-${suffix}`,
      })
      await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-INACTIVE-UI Variant ${suffix}`,
        sku,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: warehouseCode,
        isActive: true,
      })
      activeLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: activeCode,
        type: 'bin',
        isActive: true,
      })
      inactiveLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: inactiveCode,
        type: 'bin',
        isActive: false,
      })

      await login(page, 'admin')
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      // 1. Import CSV preview flags inactive location with translated message (#12067).
      const csvContent = [
        'warehouse_code,location_code,sku,quantity',
        `${warehouseCode},${inactiveCode},${sku},5`,
      ].join('\n')

      await inventoryOperationsSection(page).getByRole('button', { name: 'Import CSV' }).click()
      const importDialog = page.getByRole('dialog').filter({ hasText: /Import CSV/i }).first()
      await expect(importDialog).toBeVisible()

      await importDialog.locator('input[type="file"]').setInputFiles({
        name: `inactive-${suffix}.csv`,
        mimeType: 'text/csv',
        buffer: Buffer.from(csvContent),
      })
      await expect(importDialog.getByText(`inactive-${suffix}.csv`)).toBeVisible()
      await importDialog.getByRole('button', { name: 'Next' }).click()
      await expect(importDialog.getByText('Step 2 of 3 · Map CSV columns to fields')).toBeVisible()
      await importDialog.getByRole('button', { name: 'Next' }).click()

      await expect(
        importDialog.getByText('Row 1: Location is inactive and cannot receive stock'),
      ).toBeVisible({ timeout: 15_000 })
      await expect(importDialog.getByText('inactive_location')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(importDialog).toHaveCount(0)

      // 2. Receive dialog excludes inactive locations (#12066).
      await inventoryOperationsSection(page).getByRole('button', { name: 'Receive' }).click()
      const receiveDialog = page.getByRole('dialog').filter({ hasText: /Receive inventory/i }).first()
      await expect(receiveDialog).toBeVisible()

      await fillCombobox(page, 'Select warehouse', warehouseName, {
        scope: receiveDialog,
        waitForEnabledPlaceholder: 'Select location',
        suggestionsApiPath: '/api/wms/warehouses',
      })

      const receiveLocInput = receiveDialog.getByPlaceholder('Select location', { exact: true })
      await receiveLocInput.click()
      await receiveLocInput.fill(activeCode)
      await expect(
        page.getByRole('option', { name: new RegExp(escapeForRegex(activeCode), 'i') }).first(),
      ).toBeVisible({ timeout: 15_000 })

      const inactiveQueryResp = page.waitForResponse(
        (resp) =>
          resp.request().method() === 'GET' &&
          resp.url().includes('/api/wms/locations') &&
          resp.url().includes('isActive=true') &&
          resp.url().includes(encodeURIComponent(inactiveCode)),
        { timeout: 15_000 },
      )
      await receiveLocInput.fill(inactiveCode)
      await inactiveQueryResp
      await expect(
        page.getByRole('option', { name: new RegExp(escapeForRegex(inactiveCode), 'i') }),
      ).toHaveCount(0)

      await page.keyboard.press('Escape')
      await receiveDialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(receiveDialog).toHaveCount(0)

      // 3. Move dialog keeps inactive location available as source (marked Inactive) and excludes it as destination (#12066).
      await inventoryOperationsSection(page).getByRole('button', { name: 'Move' }).click()
      const moveDialog = page.getByRole('dialog').filter({ hasText: /Move inventory/i }).first()
      await expect(moveDialog).toBeVisible()

      await fillCombobox(page, 'Select warehouse', warehouseName, {
        scope: moveDialog,
        waitForEnabledPlaceholder: 'Select source location',
        suggestionsApiPath: '/api/wms/warehouses',
      })

      const fromInput = moveDialog.getByPlaceholder('Select source location', { exact: true })
      await fromInput.click()
      await fromInput.fill(inactiveCode)
      const inactiveSourceOption = page
        .getByRole('option', { name: new RegExp(`${escapeForRegex(inactiveCode)}\\s*\\(Inactive\\)`, 'i') })
        .first()
      await expect(inactiveSourceOption).toBeVisible({ timeout: 15_000 })
      await inactiveSourceOption.click()

      const toInput = moveDialog.getByPlaceholder('Select destination location', { exact: true })
      await toInput.click()
      await toInput.fill(activeCode)
      await expect(
        page.getByRole('option', { name: new RegExp(escapeForRegex(activeCode), 'i') }).first(),
      ).toBeVisible({ timeout: 15_000 })

      const toInactiveResp = page.waitForResponse(
        (resp) =>
          resp.request().method() === 'GET' &&
          resp.url().includes('/api/wms/locations') &&
          resp.url().includes('isActive=true') &&
          resp.url().includes(encodeURIComponent(inactiveCode)),
        { timeout: 15_000 },
      )
      await toInput.fill(inactiveCode)
      await toInactiveResp
      await expect(
        page.getByRole('option', { name: new RegExp(escapeForRegex(inactiveCode), 'i') }),
      ).toHaveCount(0)

      await moveDialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(moveDialog).toHaveCount(0)
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', inactiveLocationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', activeLocationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
