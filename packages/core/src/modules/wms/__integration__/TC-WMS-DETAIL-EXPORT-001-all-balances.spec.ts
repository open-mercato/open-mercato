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
import { createCrudFixture, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const STOCKED_LOCATIONS = 101
const BATCH_SIZE = 10

async function inBatches<T>(items: T[], run: (item: T) => Promise<unknown>): Promise<void> {
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    const results = await Promise.allSettled(items.slice(start, start + BATCH_SIZE).map(run))
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failure) throw failure.reason
  }
}

test.describe('TC-WMS-DETAIL-EXPORT-001: WMS detail-page CSV export includes every balance row', () => {
  test('SKU distribution export lists all locations, not only the first 100', async ({ page, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    const locationIds: string[] = []
    const stockedLocationIds: string[] = []
    const adjustStock = (locationId: string, delta: number) =>
      postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta,
        reason: 'TC-WMS-DETAIL-EXPORT fixture',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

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
        isActive: true,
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
        await adjustStock(locationId, 1)
        stockedLocationIds.push(locationId)
      })

      await login(page, 'admin')
      await page.goto(`/backend/wms/sku/${encodeURIComponent(variantId)}`)
      await expect(page.getByRole('row').filter({ hasText: `TCWDE-${suffix}-` }).first()).toBeVisible({ timeout: 30_000 })

      const downloadPromise = page.waitForEvent('download')
      await page.getByRole('button', { name: /Export CSV/i }).click()
      const download = await downloadPromise
      const filePath = await download.path()
      if (!filePath) throw new Error('[internal] CSV download has no local path')
      const lines = (await readFile(filePath, 'utf8')).split('\n')

      expect(lines).toHaveLength(STOCKED_LOCATIONS + 1)
      const codePattern = new RegExp(`TCWDE-${suffix}-\\d{3}`)
      const exportedCodes = lines.slice(1).map((line) => line.match(codePattern)?.[0])
      expect(exportedCodes).not.toContain(undefined)
      expect(new Set(exportedCodes).size).toBe(STOCKED_LOCATIONS)
    } finally {
      await inBatches(stockedLocationIds, (locationId) => adjustStock(locationId, -1).catch(() => undefined))
      await inBatches(locationIds, (locationId) => deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId))
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  })
})
