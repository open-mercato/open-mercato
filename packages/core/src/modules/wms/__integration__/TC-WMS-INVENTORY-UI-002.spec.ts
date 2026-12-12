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

const cases = [
  { name: 'a lot-tracked receipt', trackSerial: false, quantity: 3 },
  { name: 'a lot and serial tracked receipt', trackSerial: true, quantity: 1 },
]

/**
 * Receive tracked stock into staging, accept the suggested putaway and move it.
 */
test.describe('TC-WMS-INVENTORY-UI-002: Receive then put away tracked stock', () => {
  for (const scenario of cases) {
    test(`puts away ${scenario.name} from the recorded bucket`, async ({ page, request }) => {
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
      let warehouseId: string | null = null
      let stagingId: string | null = null
      let binId: string | null = null
      let profileId: string | null = null
      const warehouseName = `TC-WMS-PUTAWAY Warehouse ${suffix}`
      const stagingCode = `STAGE-${suffix}`
      const binCode = `FINAL-${suffix}`
      const variantSku = `TCPUT-V-${suffix}`
      const lotNumber = `LOT-${suffix}`
      const serialNumber = `SN-${suffix}`

      try {
        productId = await createProductFixture(request, adminToken, {
          title: `TC-WMS-PUTAWAY ${suffix}`,
          sku: `TCPUT-P-${suffix}`,
        })
        const variantId = await createVariantFixture(request, adminToken, {
          productId,
          name: `TC-WMS-PUTAWAY Variant ${suffix}`,
          sku: variantSku,
        })

        warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          name: warehouseName,
          code: `TCPUTW${suffix}`,
          city: 'Lodz',
          country: 'PL',
          timezone: 'Europe/Warsaw',
          isActive: true,
        })

        const locationDefaults = {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          capacityUnits: 100,
          capacityWeight: 500,
          isActive: true,
        }
        stagingId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
          ...locationDefaults,
          code: stagingCode,
          type: 'staging',
        })
        binId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
          ...locationDefaults,
          code: binCode,
          type: 'bin',
        })

        profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          catalogProductId: productId,
          catalogVariantId: variantId,
          defaultUom: 'pcs',
          defaultStrategy: 'fifo',
          trackLot: true,
          trackSerial: scenario.trackSerial,
        })

        await login(page, 'admin')
        await page.goto('/backend/wms/inventory')
        await waitForInventoryMutationScope(page)

        await page.getByRole('button', { name: 'Receive stock (no ASN)' }).click()
        const receiveDialog = page.getByRole('dialog').filter({ hasText: /Receive inventory/i }).first()
        await expect(receiveDialog).toBeVisible()

        await fillCombobox(page, 'Search variant or SKU', variantSku, {
          scope: receiveDialog,
          suggestionsApiPath: '/api/catalog/variants',
        })
        await fillCombobox(page, 'Select warehouse', warehouseName, {
          scope: receiveDialog,
          suggestionsApiPath: '/api/wms/warehouses',
          waitForEnabledPlaceholder: 'Select location',
        })
        await fillCombobox(page, 'Select location', stagingCode, {
          scope: receiveDialog,
          suggestionsApiPath: '/api/wms/locations',
        })
        await receiveDialog.getByPlaceholder('Enter lot number').fill(lotNumber)
        await page.keyboard.press('Tab')
        if (scenario.trackSerial) {
          await receiveDialog.getByPlaceholder('Enter serial number').fill(serialNumber)
        }
        await receiveDialog.locator('input[inputmode="decimal"]').fill(String(scenario.quantity))
        await receiveDialog.getByRole('button', { name: 'Receive', exact: true }).click()

        const putawayDialog = page.getByRole('dialog').filter({ hasText: /Put away to final bin/i }).first()
        await expect(putawayDialog).toBeVisible({ timeout: 15_000 })
        await expect(putawayDialog.locator('input[inputmode="decimal"]')).toHaveValue(
          String(scenario.quantity),
        )

        await fillCombobox(page, 'Select destination location', binCode, {
          scope: putawayDialog,
          suggestionsApiPath: '/api/wms/locations',
        })
        await putawayDialog.getByRole('combobox').filter({ hasText: 'Select reason' }).click()
        await page.getByRole('option').first().click()
        await putawayDialog.getByRole('button', { name: 'Move stock' }).click()
        await expect(page.getByText('Inventory moved').first()).toBeVisible({ timeout: 10_000 })

        const sumOnHand = async (locationId: string) => {
          const rows = await fetchBalancesAtLocation(request, adminToken, locationId)
          return rows.reduce((total, row) => total + toNumber(row.quantity_on_hand), 0)
        }
        expect(await sumOnHand(stagingId)).toBe(0)
        expect(await sumOnHand(binId)).toBe(scenario.quantity)

        const [moved] = (await fetchBalancesAtLocation(request, adminToken, binId)) as Array<{
          lot_id?: string | null
          serial_number?: string | null
        }>
        expect(moved?.lot_id).toBeTruthy()
        if (scenario.trackSerial) expect(moved?.serial_number).toBe(serialNumber)
      } finally {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, adminToken, productId)
        await restoreAdminAcl()
      }
    })
  }
})
