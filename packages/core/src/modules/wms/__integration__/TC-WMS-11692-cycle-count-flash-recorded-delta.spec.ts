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
  fetchBalance,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'
import {
  fillCombobox,
  waitForInventoryMutationScope,
  WMS_INVENTORY_MUTATION_FEATURES,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test.describe('TC-WMS-11692: Cycle count success flash shows the recorded adjustment', () => {
  test('reports the server delta when stock moved after the balance was loaded', async ({ page, request }) => {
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
      [...WMS_INVENTORY_MUTATION_FEATURES],
    )

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let zoneId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    const warehouseName = `TC-WMS-11692 Warehouse ${suffix}`
    const zoneName = `TC-WMS-11692 Zone ${suffix}`
    const locationCode = `CC11692-${suffix}`
    const variantSku = `TC11692-V-${suffix}`
    const baselineQty = 10
    const countedQty = 7
    const concurrentDelta = 5

    const postStockChange = (delta: number) =>
      postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta,
        reason: 'TC-WMS-11692 seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-11692 Product ${suffix}`,
        sku: `TC11692-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11692 Variant ${suffix}`,
        sku: variantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: `TC11692W${suffix}`,
        city: 'Krakow',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      zoneId = await createCrudFixture(request, adminToken, '/api/wms/zones', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `Z11692-${suffix}`,
        name: zoneName,
        priority: 10,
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
      await postStockChange(baselineQty)

      await login(page, 'admin')
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      await page.getByRole('button', { name: 'Cycle count' }).click()
      const cycleDialog = page.getByRole('dialog').filter({ hasText: /Cycle count/i }).first()
      await expect(cycleDialog).toBeVisible()

      await fillCombobox(page, 'Select warehouse', warehouseName, {
        scope: cycleDialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: 'Select zone',
      })
      await fillCombobox(page, 'Select zone', zoneName, {
        scope: cycleDialog,
        suggestionsApiPath: '/api/wms/zones',
      })
      await expect
        .poll(async () => Number(await cycleDialog.locator('input[type="number"]').first().inputValue()))
        .toBeGreaterThanOrEqual(1)

      const step2Heading = cycleDialog.getByText('Step 2 of 3 · Scan and tally items')
      await expect(async () => {
        await cycleDialog.getByRole('button', { name: 'Start counting' }).click()
        await expect(step2Heading).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 20_000 })

      await fillCombobox(page, 'Search variant or SKU', variantSku, {
        scope: cycleDialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      await fillCombobox(page, 'Select location', locationCode, {
        scope: cycleDialog,
        suggestionsApiPath: '/api/wms/locations',
      })
      await cycleDialog.locator('input[inputmode="numeric"]').fill(String(countedQty))

      const step3Heading = cycleDialog.getByText('Step 3 of 3 · Review variances and commit')
      await expect(async () => {
        await cycleDialog.getByRole('button', { name: 'Review variances' }).click()
        await expect(step3Heading).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 20_000 })
      await expect(cycleDialog.getByText('-3', { exact: true })).toBeVisible()

      await postStockChange(concurrentDelta)

      await cycleDialog.getByRole('button', { name: 'Commit & count next' }).click()
      await expect(
        page.getByText('Stock changed after review. Review the updated variance before posting.'),
      ).toBeVisible({ timeout: 10_000 })

      await expect(async () => {
        await cycleDialog.getByRole('button', { name: 'Review variances' }).click()
        await expect(step3Heading).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 20_000 })
      await expect(cycleDialog.getByText('-8', { exact: true })).toBeVisible()

      await cycleDialog.getByRole('button', { name: 'Commit & count next' }).click()
      await expect(page.getByText('Cycle count posted (-8)').first()).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Cycle count posted (-3)')).toHaveCount(0)

      const balance = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(countedQty)
    } finally {
      if (warehouseId && locationId && variantId) {
        const balance = await fetchBalance(request, adminToken, warehouseId, variantId).catch(() => null)
        const onHand = toNumber(balance?.quantity_on_hand)
        if (onHand > 0) await postStockChange(-onHand).catch(() => undefined)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/zones', zoneId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
