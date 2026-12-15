import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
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
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const STOCKED_LOCATIONS = 105
const BATCH_SIZE = 10

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    await Promise.all(items.slice(start, start + BATCH_SIZE).map(run))
  }
}

test.describe('TC-WMS-DETAIL-EXPORT-001: WMS detail-page CSV export includes every balance row', () => {
  test('SKU distribution export lists all locations, not only the first 100', async ({ page, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let profileId: string | null = null
    const locationIds: string[] = []
    const stockedLocationIds: string[] = []

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-DETAIL-EXPORT ${suffix}`,
        sku: `TCWDE-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-DETAIL-EXPORT Variant ${suffix}`,
        sku: `TCWDE-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-DETAIL-EXPORT Warehouse ${suffix}`,
        code: `TCWDE${suffix}`,
        city: 'Gdansk',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })

      const ordinals = Array.from({ length: STOCKED_LOCATIONS }, (_, index) => index)
      await inBatches(ordinals, async (index) => {
        const locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          code: `TCWDE-${suffix}-${String(index).padStart(3, '0')}`,
          type: 'bin',
          isActive: true,
        })
        locationIds.push(locationId)
        await postAction(request, adminToken, '/api/wms/inventory/adjust', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId,
          catalogVariantId: variantId,
          delta: 1,
          reason: 'TC-WMS-DETAIL-EXPORT seed',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        })
        stockedLocationIds.push(locationId)
      })

      await login(page, 'admin')
      await page.goto(`/backend/wms/sku/${encodeURIComponent(variantId)}`)
      await expect(page.getByRole('row').filter({ hasText: `TCWDE-${suffix}-` }).first()).toBeVisible({
        timeout: 30_000,
      })

      const downloadPromise = page.waitForEvent('download')
      await page.getByRole('button', { name: /Export CSV/i }).click()
      const download = await downloadPromise
      const filePath = await download.path()
      if (!filePath) throw new Error('[internal] CSV download has no local path')
      const lines = (await readFile(filePath, 'utf8')).split('\n')

      expect(lines).toHaveLength(STOCKED_LOCATIONS + 1)
      const exportedCodes = new Set(
        lines.slice(1).map((line) => line.match(new RegExp(`TCWDE-${suffix}-\\d{3}`))?.[0]),
      )
      expect(exportedCodes.size).toBe(STOCKED_LOCATIONS)
    } finally {
      await inBatches(stockedLocationIds, async (locationId) => {
        await postAction(request, adminToken, '/api/wms/inventory/adjust', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId,
          catalogVariantId: variantId,
          delta: -1,
          reason: 'TC-WMS-DETAIL-EXPORT cleanup',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        }).catch(() => undefined)
      })
      await inBatches(locationIds, async (locationId) => {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      })
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
