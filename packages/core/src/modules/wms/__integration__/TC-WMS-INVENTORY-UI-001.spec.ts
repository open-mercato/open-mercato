import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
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
  clearInventoryFixtureStock,
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalance,
  fetchMovements,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'
import {
  fillCombobox,
  setWmsLocale,
  waitForInventoryMutationScope,
  WMS_INVENTORY_MUTATION_FEATURES,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

/**
 * WMS-P1-INT-13 / Source: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md
 * UI adjust and 3-step cycle count from /backend/wms/inventory
 */
test.describe('TC-WMS-INVENTORY-UI-001: Inventory console mutations', () => {
  test('refreshes balances after a positive adjustment and a Polish decimal receipt', async ({ page, request }) => {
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
      [...WMS_INVENTORY_MUTATION_FEATURES, 'wms.receive_inventory'],
    )

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    const warehouseName = `TC-WMS-INV-UI Warehouse ${suffix}`
    const warehouseCode = `TCIUIW${suffix}`
    const locationCode = `BIN-${suffix}`
    const variantSku = `TCIUI-V-${suffix}`
    const adjustDelta = 7

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-INV-UI Adjust ${suffix}`,
        sku: `TCIUI-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-INV-UI Variant ${suffix}`,
        sku: variantSku,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: warehouseCode,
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

      await login(page, 'admin')
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      await page.getByRole('button', { name: 'Adjust inventory' }).click()
      const adjustDialog = page.getByRole('dialog').filter({ hasText: /Adjust inventory/i }).first()
      await expect(adjustDialog).toBeVisible()

      await fillCombobox(page, 'Search variant or SKU', variantSku, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      await fillCombobox(page, 'Select warehouse', warehouseName, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: 'Select location',
      })
      await fillCombobox(page, 'Select location', locationCode, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/locations',
      })

      await adjustDialog.locator('input[inputmode="decimal"]').fill(String(adjustDelta))
      // The lookup inputs in this dialog expose role="combobox" too, so target
      // the reason select trigger by its visible placeholder text.
      await adjustDialog.getByRole('combobox').filter({ hasText: 'Select reason' }).click()
      await page.getByRole('option', { name: 'Found stock' }).click()
      await adjustDialog.getByRole('button', { name: 'Save adjustment' }).click()

      await expect(page.getByText('Inventory adjusted').first()).toBeVisible({ timeout: 10_000 })
      await expect(adjustDialog).toHaveCount(0)

      const balanceRow = page.getByRole('row').filter({ hasText: variantSku }).first()
      await expect(balanceRow).toBeVisible({ timeout: 15_000 })
      await expect(balanceRow).toContainText(String(adjustDelta))

      const balance = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(adjustDelta)

      await setWmsLocale(page, 'pl')
      await page.reload()
      await waitForInventoryMutationScope(page)
      await page.getByRole('button', { name: 'Przyjmij towar (bez ASN)', exact: true }).click()
      const receipt = page.getByRole('dialog', { name: 'Przyjmij towar (bez ASN)' })
      await fillCombobox(page, 'Szukaj wariantu lub SKU', variantSku, {
        scope: receipt,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      await fillCombobox(page, 'Wybierz magazyn', warehouseName, {
        scope: receipt,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: 'Wybierz lokalizację',
      })
      await fillCombobox(page, 'Wybierz lokalizację', locationCode, {
        scope: receipt,
        suggestionsApiPath: '/api/wms/locations',
      })
      const quantity = receipt.locator('input[inputmode="decimal"]')
      await quantity.click()
      await quantity.selectText()
      await quantity.pressSequentially('1,25')
      await expect(quantity).toHaveValue('1,25')
      await receipt.getByRole('button', { name: 'Przyjmij', exact: true }).click()
      await expect(receipt).toHaveCount(0)
      await page.reload()
      const received = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(received?.quantity_on_hand)).toBe(adjustDelta + 1.25)
    } finally {
      try {
        await clearInventoryFixtureStock(request, adminToken, { warehouseId, locationId, variantId })
      } finally {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, adminToken, productId)
        await restoreAdminAcl()
      }
    }
  })

  test('requires a fresh cycle count review after the on-hand changes', async ({
    page,
    request,
  }) => {
    test.slow()

    const actor = await createMinimalRoleUser(request, {
      label: 'wms-cycle-count',
      features: [
        ...WMS_INVENTORY_MUTATION_FEATURES,
        'catalog.products.view',
        'catalog.products.manage',
        'catalog.variants.manage',
      ],
    })
    const scope = getTokenScope(actor.token)
    const suffix = randomUUID().slice(0, 8)

    let productId: string | null = null
    let warehouseId: string | null = null
    let zoneId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let variantId: string | null = null
    const warehouseName = `TC-WMS-INV-UI CC Warehouse ${suffix}`
    const warehouseCode = `TCIUICW${suffix}`
    const zoneName = `Inbound Zone ${suffix}`
    const zoneCode = `ZONE-${suffix}`
    const locationCode = `CC-${suffix}`
    const variantSku = `TCIUI-CC-${suffix}`
    const baselineQty = 5
    const countedQty = 2
    const interveningQty = 4

    try {
      productId = await createProductFixture(request, actor.token, {
        title: `TC-WMS-INV-UI Cycle ${suffix}`,
        sku: `TCIUI-CCP-${suffix}`,
      })
      variantId = await createVariantFixture(request, actor.token, {
        productId,
        name: `TC-WMS-INV-UI Cycle Variant ${suffix}`,
        sku: variantSku,
      })

      warehouseId = await createCrudFixture(request, actor.token, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: warehouseCode,
        city: 'Krakow',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      zoneId = await createCrudFixture(request, actor.token, '/api/wms/zones', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: zoneCode,
        name: zoneName,
        priority: 10,
      })

      locationId = await createCrudFixture(request, actor.token, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: locationCode,
        type: 'bin',
        capacityUnits: 100,
        capacityWeight: 500,
        isActive: true,
      })

      profileId = await createCrudFixture(request, actor.token, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })

      await postAction(request, actor.token, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: baselineQty,
        reason: 'Cycle count UI seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      await actor.openSession(page, { locale: 'en' })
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
      // Zone options load asynchronously only after the warehouse is selected, so
      // wait for the zone suggestions API before picking — otherwise fillCombobox's
      // keyboard fallback leaves the typed text without committing form.zoneId, and
      // the field silently reverts to empty on blur (wizard then can't advance).
      await fillCombobox(page, 'Select zone', zoneName, {
        scope: cycleDialog,
        suggestionsApiPath: '/api/wms/zones',
      })

      // Expected SKUs only reaches >= 1 once the async scope estimate resolves
      // successfully, so this poll also confirms the estimate has settled before we
      // continue.
      await expect
        .poll(async () => {
          const value = await cycleDialog.locator('input[type="number"]').first().inputValue()
          return Number(value)
        })
        .toBeGreaterThanOrEqual(1)

      // handleSetupContinue validates and advances purely client-side (no API call)
      // and silently returns on any field that has not yet committed in the submit
      // handler's render closure; a concurrent estimate patchForm then clears the
      // field error, so a single swallowed click leaves the wizard stuck on step 1
      // with no visible error. Retry the click until the wizard transitions.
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

      const countedInput = cycleDialog.locator('input[inputmode="numeric"]')
      await countedInput.fill(String(countedQty))

      // handleCountContinue validates client-side and only fetches system on-hand
      // before advancing, so it silently returns when a combobox/counted value has
      // not yet committed in the submit handler's render closure. Retry the click
      // until the wizard reaches step 3 (the balance fetch is read-only/idempotent).
      const step3Heading = cycleDialog.getByText('Step 3 of 3 · Review variances and commit')
      await expect(async () => {
        await cycleDialog.getByRole('button', { name: 'Review variances' }).click()
        await expect(step3Heading).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 20_000 })
      await expect(cycleDialog.getByText('-3', { exact: true })).toBeVisible()
      await expect(cycleDialog.getByPlaceholder('Optional — leave empty to record “Cycle count”')).toHaveValue('')

      await postAction(request, actor.token, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: interveningQty,
        reason: 'Stock received after cycle count review',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      const staleResponse = page.waitForResponse((response) =>
        response.url().endsWith('/api/wms/inventory/cycle-count') && response.request().method() === 'POST',
      )
      await cycleDialog.getByRole('button', { name: 'Commit & count next' }).click()
      const refused = await staleResponse
      expect(refused.status()).toBe(409)
      expect(await readJsonSafe(await refused.text())).toMatchObject({
        error: 'stale_balance',
        currentOnHand: String(baselineQty + interveningQty),
      })
      await expect(step2Heading).toBeVisible()
      await expect(countedInput).toHaveValue(String(countedQty))
      await expect(cycleDialog.getByRole('button', { name: 'Commit & count next' })).toHaveCount(0)
      await expect(page.getByText('Stock changed after review. Review the updated variance before posting.')).toBeVisible()
      const unchanged = await fetchBalance(request, actor.token, warehouseId, variantId)
      expect(toNumber(unchanged?.quantity_on_hand)).toBe(baselineQty + interveningQty)
      expect(await fetchMovements(request, actor.token, {
        warehouseId,
        catalogVariantId: variantId,
        type: 'cycle_count',
      })).toHaveLength(0)

      await page.route('**/api/wms/inventory/balances?*', (route) => route.fulfill({
        json: { items: [], total: 0, totalPages: 0 },
      }))
      await cycleDialog.getByRole('button', { name: 'Review variances' }).click()
      await expect(step3Heading).toBeVisible()
      await expect(cycleDialog.getByText('-7', { exact: true })).toBeVisible()
      await page.unroute('**/api/wms/inventory/balances?*')
      const committedResponse = page.waitForResponse((response) =>
        response.url().endsWith('/api/wms/inventory/cycle-count') && response.request().method() === 'POST',
      )
      await cycleDialog.getByRole('button', { name: 'Commit & count next' }).click()
      const committed = await committedResponse
      expect(committed.ok()).toBe(true)
      const replay = await postAction(request, actor.token, '/api/wms/inventory/cycle-count',
        committed.request().postDataJSON() as Record<string, unknown>,
      )
      expect(replay).toEqual(await readJsonSafe(await committed.text()))
      await expect(page.getByText(/Cycle count posted/i).first()).toBeVisible({ timeout: 10_000 })
      // After committing, the wizard resets to step 2 (multi-line mode); close it via "Finish session"
      await cycleDialog.getByRole('button', { name: /Finish session/i }).click()
      await expect(cycleDialog).toHaveCount(0)

      const balanceRow = page.getByRole('row').filter({ hasText: variantSku }).first()
      await expect(balanceRow).toBeVisible({ timeout: 15_000 })
      await expect(balanceRow).toContainText(String(countedQty))

      const balance = await fetchBalance(request, actor.token, warehouseId, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(countedQty)

      const movements = await fetchMovements(request, actor.token, {
        warehouseId,
        catalogVariantId: variantId,
        type: 'cycle_count',
      })
      expect(movements).toHaveLength(1)
      expect(toNumber(movements[0]?.quantity)).toBe(countedQty - baselineQty - interveningQty)
      expect(movements[0]?.reason).toBe('cycle_count')
    } finally {
      try {
        if (warehouseId && locationId && variantId) {
          const balance = await fetchBalance(request, actor.token, warehouseId, variantId)
          const onHand = toNumber(balance?.quantity_on_hand)
          if (onHand > 0) {
            await postAction(request, actor.token, '/api/wms/inventory/adjust', {
              warehouseId,
              locationId,
              catalogVariantId: variantId,
              delta: -onHand,
              reason: 'Clean up cycle count fixture',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: scope.userId,
            })
          }
        }
      } finally {
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/inventory-profiles', profileId)
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/zones', zoneId)
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, actor.token, productId)
        await actor.cleanup()
      }
    }
  })

  test('counts one serial of a serial-tracked variant from the cycle count wizard', async ({ page, request }) => {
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
      [...WMS_INVENTORY_MUTATION_FEATURES, 'wms.receive_inventory'],
    )

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let zoneId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    const warehouseName = `TC-WMS-INV-UI SN Warehouse ${suffix}`
    const zoneName = `Serial Zone ${suffix}`
    const locationCode = `SN-${suffix}`
    const variantSku = `TCIUI-SN-${suffix}`
    const countedSerial = `SN-A-${suffix}`
    const otherSerial = `SN-B-${suffix}`

    const listVariantBalances = async (catalogVariantId: string) => {
      const response = await apiRequest(
        request,
        'GET',
        `/api/wms/inventory/balances?warehouseId=${encodeURIComponent(warehouseId ?? '')}&catalogVariantId=${encodeURIComponent(catalogVariantId)}&page=1&pageSize=20`,
        { token: adminToken },
      )
      expect(response.ok()).toBeTruthy()
      const body = await readJsonSafe<{ items?: Array<{ serial_number?: string | null; quantity_on_hand?: string | number | null }> }>(await response.text())
      return body?.items ?? []
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-INV-UI Serial ${suffix}`,
        sku: `TCIUI-SNP-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-INV-UI Serial Variant ${suffix}`,
        sku: variantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: `TCIUISN${suffix}`,
        isActive: true,
      })
      zoneId = await createCrudFixture(request, adminToken, '/api/wms/zones', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `ZSN-${suffix}`,
        name: zoneName,
        priority: 10,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: locationCode,
        type: 'bin',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        trackSerial: true,
      })
      for (const serialNumber of [countedSerial, otherSerial]) {
        await postAction(request, adminToken, '/api/wms/inventory/receive', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId,
          catalogVariantId: variantId,
          serialNumber,
          quantity: 1,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        })
      }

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

      const serialInput = cycleDialog.getByPlaceholder('Enter serial number')
      await expect(serialInput).toBeEnabled({ timeout: 10_000 })
      await serialInput.pressSequentially(countedSerial)
      await expect(serialInput).toHaveValue(countedSerial)
      await cycleDialog.locator('input[inputmode="numeric"]').fill('0')

      const step3Heading = cycleDialog.getByText('Step 3 of 3 · Review variances and commit')
      await expect(async () => {
        await cycleDialog.getByRole('button', { name: 'Review variances' }).click()
        await expect(step3Heading).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 20_000 })
      await expect(cycleDialog.getByText('-1', { exact: true })).toBeVisible()

      await cycleDialog.getByRole('button', { name: 'Commit & count next' }).click()
      await expect(page.getByText(/Cycle count posted/i).first()).toBeVisible({ timeout: 10_000 })
      await cycleDialog.getByRole('button', { name: /Finish session/i }).click()
      await expect(cycleDialog).toHaveCount(0)

      const balances = await listVariantBalances(variantId)
      const onHandBySerial = Object.fromEntries(
        balances.map((row) => [row.serial_number ?? '', toNumber(row.quantity_on_hand)]),
      )
      expect(onHandBySerial).toEqual({ [countedSerial]: 0, [otherSerial]: 1 })
    } finally {
      try {
        if (warehouseId && locationId && variantId) {
          const balances = await listVariantBalances(variantId)
          for (const row of balances) {
            const onHand = toNumber(row.quantity_on_hand)
            if (onHand > 0) {
              await postAction(request, adminToken, '/api/wms/inventory/adjust', {
                organizationId: scope.organizationId,
                tenantId: scope.tenantId,
                warehouseId,
                locationId,
                catalogVariantId: variantId,
                ...(row.serial_number ? { serialNumber: row.serial_number } : {}),
                delta: -onHand,
                reason: 'Clean up serial cycle count fixture',
                referenceType: 'manual',
                referenceId: randomUUID(),
                performedBy: scope.userId,
              })
            }
          }
        }
      } finally {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/zones', zoneId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, adminToken, productId)
        await restoreAdminAcl()
      }
    }
  })
})
