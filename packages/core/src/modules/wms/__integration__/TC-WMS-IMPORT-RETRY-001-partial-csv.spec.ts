import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { expectId, getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import type { InventoryImportApplyResult, InventoryImportValidationResult } from '../lib/inventoryImportService'
import {
  createCrudFixture,
  deleteInventoryImportFixtures,
  ensureRoleFeatures,
  fetchBalance,
  fetchMovements,
  toNumber,
} from './helpers/wmsFixtures'
import { inventoryOperationsSection, waitForInventoryMutationScope, WMS_IMPORT_FEATURES } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test('TC-WMS-IMPORT-RETRY-001: revalidates and retries a partial CSV apply without adding stock twice', async ({ page, request }) => {
  test.slow()

  const adminToken = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { organizationId, tenantId } = getTokenScope(adminToken)
  const suffix = randomUUID().slice(0, 8)
  const sku = `TCWMSRETRY-V-${suffix}`
  const buckets = [5, 7].map((quantity, index) => ({
    quantity,
    warehouseCode: `TCWMSRETRY${index}${suffix}`,
    locationCode: `BIN-${index}-${suffix}`,
    warehouseId: null as string | null,
    locationId: null as string | null,
  }))

  const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, tenantId, 'admin', [...WMS_IMPORT_FEATURES])
  let productId: string | null = null
  let variantId: string | null = null

  try {
    productId = await createProductFixture(request, adminToken, { title: sku, sku: `TCWMSRETRY-P-${suffix}` })
    variantId = await createVariantFixture(request, adminToken, { productId, name: sku, sku })
    for (const bucket of buckets) {
      bucket.warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId,
        tenantId,
        name: bucket.warehouseCode,
        code: bucket.warehouseCode,
        isActive: true,
      })
      bucket.locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId,
        tenantId,
        warehouseId: bucket.warehouseId,
        code: bucket.locationCode,
        type: 'bin',
        isActive: true,
      })
    }

    await setAuthSessionCookies(page, adminToken, { locale: 'en' })
    await page.goto('/backend/wms/inventory')
    await waitForInventoryMutationScope(page)
    await inventoryOperationsSection(page).getByRole('button', { name: 'Import CSV' }).click()
    const dialog = page.getByRole('dialog', { name: 'Import CSV' })

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      dialog.getByRole('button', { name: 'Download template' }).click(),
    ])
    const [headers] = (await readFile(await download.path(), 'utf8')).trimStart().split(/\r?\n/)
    expect(headers).toContain('warehouse_code,location_code,sku,quantity')
    const csv = [
      `${headers},Notes;sku;qty;lot;serial;warehouse;location`,
      ...buckets.map(({ warehouseCode, locationCode, quantity }) => `${warehouseCode},${locationCode},${sku},${quantity},,,OK`),
    ].join('\n')
    await dialog.locator('input[type="file"]').setInputFiles({
      name: download.suggestedFilename(),
      mimeType: 'text/csv',
      buffer: Buffer.from(csv),
    })
    const next = dialog.getByRole('button', { name: 'Next', exact: true })
    await next.click()
    await expect(dialog.getByText('6 of 7 columns mapped · 2 rows detected')).toBeVisible()

    const [validated] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/wms/inventory/import/validate')),
      next.click(),
    ])
    expect(validated.status()).toBe(200)
    const validation = await validated.json() as InventoryImportValidationResult
    expect(validation.summary.validRows).toBe(2)

    const [first, second] = buckets
    const firstWarehouseId = expectId(first.warehouseId, 'First warehouse fixture')
    const secondWarehouseId = expectId(second.warehouseId, 'Second warehouse fixture')
    const secondLocationId = expectId(second.locationId, 'Second location fixture')
    const moveLocation = async (warehouseId: string) => {
      const response = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: secondLocationId, warehouseId },
      })
      expect(response.status(), 'Move the second location').toBe(200)
    }
    await moveLocation(firstWarehouseId)

    const apply = dialog.getByRole('button', { name: 'Import 2 rows' })
    const [partial] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/wms/inventory/import/apply')),
      apply.click(),
    ])
    expect(partial.status()).toBe(200)
    const firstResult = await partial.json() as InventoryImportApplyResult
    expect(firstResult).toMatchObject({
      ok: false,
      importBatchId: validation.importBatchId,
      summary: { applied: 1, skipped: 0, failed: 1 },
      rows: [{ status: 'applied' }, { status: 'failed', error: 'invalid_location' }],
    })
    const firstMovementId = expectId(firstResult.rows[0].movementId, 'Committed movement from the partial apply')
    await expect(dialog.getByText('Import finished with errors (1 applied, 0 skipped, 1 failed).')).toBeVisible()
    expect(toNumber((await fetchBalance(request, adminToken, firstWarehouseId, variantId))?.quantity_on_hand)).toBe(5)
    expect(toNumber((await fetchBalance(request, adminToken, secondWarehouseId, variantId))?.quantity_on_hand)).toBe(0)
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await test.info().attach('partial-import', { body: await dialog.screenshot(), contentType: 'image/png' })
    }

    await moveLocation(secondWarehouseId)
    await dialog.getByRole('button', { name: 'Back' }).click()
    const [revalidated] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/wms/inventory/import/validate')),
      next.click(),
    ])
    expect(revalidated.request().postDataJSON()).toMatchObject({ importBatchId: validation.importBatchId })
    expect(revalidated.status()).toBe(200)

    const [retry] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/wms/inventory/import/apply')),
      apply.click(),
    ])
    expect(retry.status()).toBe(200)
    const retryResult = await retry.json() as InventoryImportApplyResult
    expect(retryResult).toMatchObject({
      ok: true,
      importBatchId: validation.importBatchId,
      summary: { applied: 2, skipped: 0, failed: 0 },
      rows: [{ status: 'applied', movementId: firstMovementId }, { status: 'applied' }],
    })
    await expect(dialog).toBeHidden()

    expect(toNumber((await fetchBalance(request, adminToken, firstWarehouseId, variantId))?.quantity_on_hand)).toBe(5)
    expect(toNumber((await fetchBalance(request, adminToken, secondWarehouseId, variantId))?.quantity_on_hand)).toBe(7)
    const movements = await fetchMovements(request, adminToken, { catalogVariantId: variantId, type: 'adjust' })
    expect(movements.map((movement) => movement.id).sort()).toEqual(retryResult.rows.map((row) => row.movementId).sort())
  } finally {
    try {
      for (const { warehouseId, locationId } of buckets.toReversed()) {
        await deleteInventoryImportFixtures(request, adminToken, { productId: null, warehouseId, locationId, variantId })
      }
    } finally {
      try {
        await deleteCatalogProductIfExists(request, adminToken, productId)
      } finally {
        await restoreAdminAcl()
      }
    }
  }
})
