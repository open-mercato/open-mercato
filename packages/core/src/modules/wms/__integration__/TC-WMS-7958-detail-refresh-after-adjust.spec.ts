import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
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
  fetchBalancesAtLocation,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'
import {
  ensureEnglishLocale,
  fillCombobox,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

async function downloadCsvText(page: Page): Promise<string> {
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: /Export CSV/i }).click()
  const download = await downloadPromise
  const filePath = await download.path()
  if (!filePath) throw new Error('[internal] CSV download has no local path')
  return readFile(filePath, 'utf8')
}

async function zeroLocationBalances(
  request: Parameters<typeof fetchBalancesAtLocation>[0],
  token: string,
  scope: { organizationId: string; tenantId: string; userId: string },
  locationId: string | null,
) {
  if (!locationId) return
  const rows = await fetchBalancesAtLocation(request, token, locationId).catch(() => [])
  for (const row of rows) {
    const onHand = toNumber(row.quantity_on_hand)
    if (onHand === 0 || !row.warehouse_id || !row.catalog_variant_id) continue
    const rowWithLot = row as typeof row & { lot_id?: string | null }
    await postAction(request, token, '/api/wms/inventory/adjust', {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      warehouseId: row.warehouse_id,
      locationId,
      catalogVariantId: row.catalog_variant_id,
      ...(rowWithLot.lot_id ? { lotId: rowWithLot.lot_id } : {}),
      delta: -onHand,
      reason: 'TC-WMS-7958 cleanup',
      referenceType: 'manual',
      referenceId: randomUUID(),
      performedBy: scope.userId,
    }).catch(() => undefined)
  }
}

test.describe('TC-WMS-7958: Location and lot detail pages refresh immediately after Adjust inventory', () => {
  test('location detail page updates KPI cards, items table, recent activity, and Export CSV without reload', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    let productId: string | null = null
    let variantAId: string | null = null
    let variantBId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileAId: string | null = null
    let profileBId: string | null = null

    const skuA = `TCW7958-A-${suffix}`
    const skuB = `TCW7958-B-${suffix}`
    const locationCode = `LOC7958-${suffix}`

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-7958 Location ${suffix}`,
        sku: `TCW7958-LP-${suffix}`,
      })
      variantAId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-7958 Variant A ${suffix}`,
        sku: skuA,
      })
      variantBId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-7958 Variant B ${suffix}`,
        sku: skuB,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-7958 Warehouse ${suffix}`,
        code: `TCW7958W${suffix}`,
        city: 'Gdansk',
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
        capacityUnits: 100,
        capacityWeight: 500,
        isActive: true,
      })

      profileAId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantAId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })
      profileBId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantBId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })

      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantAId,
        delta: 2.5,
        reason: 'TC-WMS-7958 initial seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto(`/backend/wms/location/${encodeURIComponent(locationId)}`)
      await expect(page.getByRole('heading', { level: 1, name: locationCode })).toBeVisible({
        timeout: 15_000,
      })

      const skusCard = page.locator('section').filter({ hasText: 'SKUs occupied' }).first()
      await expect(skusCard).toContainText('1 active', { timeout: 15_000 })
      await expect(page.getByRole('row').filter({ hasText: skuA }).first()).toBeVisible()
      await expect(page.getByRole('row').filter({ hasText: skuB })).toHaveCount(0)

      await page.getByRole('button', { name: /Adjust stock/i }).first().click()
      const dialog = page.getByRole('dialog').filter({ hasText: /Adjust inventory/i }).first()
      await expect(dialog).toBeVisible()

      await fillCombobox(page, 'Search variant or SKU', skuB, {
        scope: dialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })

      await dialog.getByRole('combobox').filter({ hasText: 'Select reason' }).click()
      await page.getByRole('option', { name: 'Found stock' }).click()
      await expect(dialog.getByRole('combobox').filter({ hasText: 'Found stock' })).toBeVisible()

      await dialog.getByRole('button', { name: 'Save adjustment' }).click()
      await expect(page.getByText('Inventory adjusted').first()).toBeVisible({ timeout: 15_000 })
      await expect(dialog).toHaveCount(0, { timeout: 15_000 })

      // Without reloading, KPI card, items table, recent activity, and CSV export must reflect the new SKU.
      await expect(skusCard).toContainText('2 active', { timeout: 15_000 })
      const skuBRow = page.getByRole('row').filter({ hasText: skuB }).first()
      await expect(skuBRow).toBeVisible({ timeout: 15_000 })
      await expect(skuBRow.getByRole('cell', { name: '1', exact: true })).toBeVisible()
      await expect(page.getByText(`Adjusted +1× ${skuB}`)).toBeVisible({ timeout: 15_000 })

      const csvText = await downloadCsvText(page)
      const csvLines = csvText.trim().split('\n')
      expect(csvLines.length).toBe(3)
      expect(csvText).toContain(skuA)
      expect(csvText).toContain(skuB)
      expect(csvLines.some((line) => line.includes(skuA) && line.includes(',2.5,0,'))).toBe(true)
      expect(csvLines.some((line) => line.includes(skuB) && line.includes(',1,0,'))).toBe(true)
    } finally {
      await zeroLocationBalances(request, adminToken, scope, locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileBId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileAId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  })

  test('lot detail page updates KPI cards, distribution table, recent activity, and Export CSV without reload', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let lotId: string | null = null
    let profileId: string | null = null

    const variantSku = `TCW7958-LOTSKU-${suffix}`
    const locationCode = `LOTLOC-${suffix}`
    const lotNumber = `LOT7958-${suffix}`

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-7958 Lot ${suffix}`,
        sku: `TCW7958-LTP-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-7958 Lot Variant ${suffix}`,
        sku: variantSku,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-7958 Lot Warehouse ${suffix}`,
        code: `TCW7958LW${suffix}`,
        city: 'Krakow',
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
        capacityUnits: 100,
        capacityWeight: 500,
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

      lotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: variantId,
        sku: variantSku,
        lotNumber,
        status: 'available',
      })

      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        lotId,
        delta: 5,
        reason: 'TC-WMS-7958 lot seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto(`/backend/wms/lot/${encodeURIComponent(lotId)}`)
      await expect(page.getByRole('heading', { level: 1, name: lotNumber })).toBeVisible({
        timeout: 15_000,
      })
      await expect(page.getByText(/Loading lot view/i)).toHaveCount(0, { timeout: 30_000 })

      const totalOnHandCard = page.locator('section').filter({ hasText: 'Total on hand' }).first()
      await expect(totalOnHandCard).toContainText('5 units', { timeout: 15_000 })
      const locationRow = page.getByRole('row').filter({ hasText: locationCode }).first()
      await expect(locationRow).toBeVisible({ timeout: 15_000 })
      await expect(locationRow.getByRole('cell', { name: '5', exact: true })).toBeVisible()

      // Select the row so Adjust stock prefills warehouse, location, variant, and lot.
      await locationRow.getByRole('checkbox').click()
      await page.getByRole('button', { name: /Adjust selected \(1\)/i }).click()

      const dialog = page.getByRole('dialog').filter({ hasText: /Adjust inventory/i }).first()
      await expect(dialog).toBeVisible()
      await expect(dialog.getByPlaceholder('Select location')).toHaveValue(locationCode, { timeout: 10_000 })
      await expect(dialog.getByPlaceholder('Select lot (optional)')).toHaveValue(lotNumber, { timeout: 10_000 })

      await dialog.getByRole('combobox').filter({ hasText: 'Select reason' }).click()
      await page.getByRole('option', { name: 'Correction' }).click()
      await expect(dialog.getByRole('combobox').filter({ hasText: 'Correction' })).toBeVisible()

      await dialog.getByRole('button', { name: 'Save adjustment' }).click()
      await expect(page.getByText('Inventory adjusted').first()).toBeVisible({ timeout: 15_000 })
      await expect(dialog).toHaveCount(0, { timeout: 15_000 })

      // Without reloading, KPI card, distribution table, recent activity, and CSV export must show 6.
      await expect(totalOnHandCard).toContainText('6 units', { timeout: 15_000 })
      await expect(locationRow.getByRole('cell', { name: '6', exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText(`Adjusted +1× ${lotNumber}`)).toBeVisible({ timeout: 15_000 })

      const csvText = await downloadCsvText(page)
      const csvLines = csvText.trim().split('\n')
      expect(csvLines).toHaveLength(2)
      expect(csvLines[1]).toContain(locationCode)
      expect(csvLines[1]).toContain(',6,0,')
      expect(csvLines[1]).not.toContain(',5,0,')
    } finally {
      await zeroLocationBalances(request, adminToken, scope, locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  })
})
