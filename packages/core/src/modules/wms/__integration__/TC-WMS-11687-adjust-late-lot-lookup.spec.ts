import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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
  ensureEnglishLocale,
  fillCombobox,
  selectDialogOption,
  selectLocationComboboxOption,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test.describe('TC-WMS-11687 adjust dialog opened from a lot', () => {
  test('adjusts the newly selected variant without the lot that resolves late', async ({ page, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const lotNumber = `ADJLOT-${suffix}`
    const otherVariantSku = `TCADJ-B-${suffix}`
    const warehouseName = `TC-WMS-11687 Warehouse ${suffix}`
    const locationCode = `ADJ-BIN-${suffix}`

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
    let locationId: string | null = null
    let lotId: string | null = null
    let postedAdjustment: Record<string, unknown> | null = null
    let releaseLotLookup: () => void = () => {}

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-11687 Product ${suffix}`,
        sku: `TCADJ-P-${suffix}`,
      })
      const lotVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11687 Lot Variant ${suffix}`,
        sku: `TCADJ-A-${suffix}`,
      })
      const otherVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11687 Other Variant ${suffix}`,
        sku: otherVariantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: `TCADJW${suffix}`,
        city: 'Lodz',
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
      lotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: lotVariantId,
        sku: `TCADJ-A-${suffix}`,
        lotNumber,
        status: 'available',
      })

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto(`/backend/wms/lot/${encodeURIComponent(lotId)}`)
      await expect(page.getByRole('heading', { level: 1, name: lotNumber })).toBeVisible({ timeout: 15_000 })
      const adjustButton = page.getByRole('button', { name: 'Adjust stock', exact: true })
      await expect(adjustButton).toBeEnabled({ timeout: 15_000 })

      const isLotLookup = (url: URL) =>
        url.pathname === '/api/wms/lots' && url.searchParams.get('ids') === lotId
      const lotLookupReleased = new Promise<void>((resolve) => {
        releaseLotLookup = resolve
      })
      await page.route(isLotLookup, async (route) => {
        await lotLookupReleased
        await route.continue()
      })

      const lotLookupStarted = page.waitForRequest((sent) => isLotLookup(new URL(sent.url())))
      await adjustButton.click()
      await lotLookupStarted
      const adjustDialog = page.getByRole('dialog').filter({ hasText: 'Adjust inventory' }).first()
      await expect(adjustDialog).toBeVisible()

      await fillCombobox(page, 'Search variant or SKU', otherVariantSku, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })

      const lotLookupFinished = page.waitForResponse((received) => isLotLookup(new URL(received.url())))
      releaseLotLookup()
      const lotLookupResponse = await lotLookupFinished
      expect(lotLookupResponse.status()).toBe(200)
      expect(await lotLookupResponse.text()).toContain(lotNumber)

      await fillCombobox(page, 'Select warehouse', warehouseName, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: 'Select location',
      })
      await selectLocationComboboxOption(page, adjustDialog, 'Select location', locationCode)
      await selectDialogOption(adjustDialog, page, 'Correction', { fieldLabel: 'Reason' })
      await expect(adjustDialog.getByPlaceholder('Select lot (optional)', { exact: true })).toHaveValue('')

      const adjustResponse = page.waitForResponse(
        (received) =>
          received.request().method() === 'POST' &&
          new URL(received.url()).pathname === '/api/wms/inventory/adjust',
        { timeout: 35_000 },
      )
      await adjustDialog.getByRole('button', { name: 'Save adjustment', exact: true }).click()
      const response = await adjustResponse
      const requestBody = response.request().postDataJSON() as Record<string, unknown>
      if (response.ok()) postedAdjustment = requestBody
      expect(requestBody.catalogVariantId).toBe(otherVariantId)
      expect(requestBody).not.toHaveProperty('lotId')
      expect(response.ok()).toBe(true)

      const balances = await fetchBalancesAtLocation(request, adminToken, locationId)
      const adjustedBalance = balances.find((item) => item.catalog_variant_id === otherVariantId)
      expect(toNumber(adjustedBalance?.quantity_on_hand)).toBe(requestBody.delta)
    } finally {
      releaseLotLookup()
      try {
        if (postedAdjustment) {
          const reversalOutcome = await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
            token: adminToken,
            data: {
              ...postedAdjustment,
              delta: -Number(postedAdjustment.delta),
              referenceId: randomUUID(),
            },
          }).then(
            (reversal) => (reversal.ok() ? 'reversed' : `HTTP ${reversal.status()}`),
            (error: unknown) => String(error),
          )
          expect.soft(reversalOutcome, 'Cleanup must return the adjusted stock to zero').toBe('reversed')
        }
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, adminToken, productId)
      } finally {
        await restoreAdminAcl()
      }
    }
  })
})
