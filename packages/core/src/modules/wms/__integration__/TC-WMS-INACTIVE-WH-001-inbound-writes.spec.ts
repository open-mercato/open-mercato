import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, ensureRoleFeatures, fetchBalancesAtLocation, postAction, toNumber } from './helpers/wmsFixtures'
import { ensureEnglishLocale, fillCombobox, waitForInventoryMutationScope } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const FEATURES = [
  'wms.view',
  'wms.manage_warehouses',
  'wms.manage_locations',
  'wms.receive_inventory',
  'wms.adjust_inventory',
  'wms.cycle_count',
  'wms.manage_asn',
]

const INACTIVE_WAREHOUSE_MESSAGE = 'The warehouse is inactive. Activate it or choose another warehouse.'

type Fixture = {
  token: string
  scope: ReturnType<typeof getTokenScope>
  suffix: string
  warehouseName: string
  locationCode: string
  variantSku: string
  productId: string | null
  variantId: string | null
  warehouseId: string | null
  locationId: string | null
  stagingLocationId: string | null
  asnId: string | null
  restoreAcl: () => Promise<void>
}

async function startFixture(request: APIRequestContext): Promise<Fixture> {
  const token = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const scope = getTokenScope(token)
  const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', FEATURES)
  const suffix = randomUUID().slice(0, 8)
  return {
    token,
    scope,
    suffix,
    warehouseName: `TC-WMS-INACTIVE-WH ${suffix}`,
    locationCode: `TCIW-BIN-${suffix}`,
    variantSku: `TCIW-${suffix}`,
    productId: null,
    variantId: null,
    warehouseId: null,
    locationId: null,
    stagingLocationId: null,
    asnId: null,
    restoreAcl,
  }
}

function scoped(fixture: Fixture) {
  return {
    organizationId: fixture.scope.organizationId,
    tenantId: fixture.scope.tenantId,
    warehouseId: fixture.warehouseId,
    catalogVariantId: fixture.variantId,
    performedBy: fixture.scope.userId,
  }
}

async function setUpFixture(request: APIRequestContext, fixture: Fixture) {
  const { token, scope, suffix } = fixture
  fixture.productId = await createProductFixture(request, token, {
    title: `TC-WMS-INACTIVE-WH ${suffix}`,
    sku: `TCIW-P-${suffix}`,
  })
  fixture.variantId = await createVariantFixture(request, token, {
    productId: fixture.productId,
    name: `TC-WMS-INACTIVE-WH Variant ${suffix}`,
    sku: fixture.variantSku,
  })
  fixture.warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    name: fixture.warehouseName,
    code: `TCIWW${suffix}`,
    timezone: 'UTC',
    isActive: true,
  })
  fixture.locationId = await createCrudFixture(request, token, '/api/wms/locations', {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    warehouseId: fixture.warehouseId,
    code: fixture.locationCode,
    type: 'bin',
    isActive: true,
  })
  await postAction(request, token, '/api/wms/inventory/adjust', {
    ...scoped(fixture),
    locationId: fixture.locationId,
    delta: 3,
    reason: 'TC-WMS-INACTIVE-WH seed',
    referenceType: 'manual',
    referenceId: randomUUID(),
  })
}

async function createAsnFixture(request: APIRequestContext, fixture: Fixture) {
  const { token, scope, suffix } = fixture
  fixture.stagingLocationId = await createCrudFixture(request, token, '/api/wms/locations', {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    warehouseId: fixture.warehouseId,
    code: `TCIW-STG-${suffix}`,
    type: 'staging',
    isActive: true,
  })
  const created = await postAction<{ id?: string; lineIds?: string[] }>(request, token, '/api/wms/asns', {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    warehouseId: fixture.warehouseId,
    expectedAt: new Date().toISOString(),
    referenceNumber: `TCIW-ASN-${suffix}`,
    lines: [{ catalogVariantId: fixture.variantId, expectedQty: 1, targetStagingLocationId: fixture.stagingLocationId }],
  })
  fixture.asnId = created.id ?? null
  const lineId = created.lineIds?.[0] ?? null
  expect(fixture.asnId).toBeTruthy()
  expect(lineId).toBeTruthy()
  return lineId
}

async function setWarehouseActive(request: APIRequestContext, fixture: Fixture, isActive: boolean) {
  const response = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
    token: fixture.token,
    data: { id: fixture.warehouseId, isActive },
  })
  expect(response.status()).toBe(200)
}

async function onHand(request: APIRequestContext, fixture: Fixture, locationId = fixture.locationId) {
  if (!locationId) return 0
  const balances = await fetchBalancesAtLocation(request, fixture.token, locationId)
  return balances.reduce((sum, item) => sum + toNumber(item.quantity_on_hand), 0)
}

async function cleanupFixture(request: APIRequestContext, fixture: Fixture) {
  try {
    try {
      if (fixture.warehouseId) await setWarehouseActive(request, fixture, true)
      for (const locationId of [fixture.locationId, fixture.stagingLocationId]) {
        const remaining = await onHand(request, fixture, locationId)
        if (remaining > 0 && fixture.variantId) {
          await postAction(request, fixture.token, '/api/wms/inventory/adjust', {
            ...scoped(fixture),
            locationId,
            delta: -remaining,
            reason: 'TC-WMS-INACTIVE-WH cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
          })
        }
      }
    } finally {
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/asns', fixture.asnId)
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/locations', fixture.stagingLocationId)
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/locations', fixture.locationId)
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/warehouses', fixture.warehouseId)
      await deleteCatalogProductIfExists(request, fixture.token, fixture.productId)
    }
  } finally {
    await fixture.restoreAcl()
  }
}

test.describe('TC-WMS-INACTIVE-WH-001: a deactivated warehouse accepts no incoming stock', () => {
  test('receive, ASN receipt, positive adjust and a raising cycle count are refused; draining still works', async ({ request }) => {
    const fixture = await startFixture(request)
    try {
      await setUpFixture(request, fixture)
      const asnLineId = await createAsnFixture(request, fixture)
      await setWarehouseActive(request, fixture, false)
      const inbound: Array<[string, Record<string, unknown>]> = [
        ['/api/wms/inventory/receive', { quantity: 1, referenceType: 'manual' }],
        ['/api/wms/inventory/adjust', { delta: 1, reason: 'found', referenceType: 'manual' }],
        ['/api/wms/inventory/cycle-count', { countedQuantity: 5, autoAdjust: true, reason: 'count' }],
      ]
      for (const [path, body] of inbound) {
        const response = await apiRequest(request, 'POST', path, {
          token: fixture.token,
          data: { ...scoped(fixture), locationId: fixture.locationId, referenceId: randomUUID(), ...body },
        })
        expect.soft(response.status(), path).toBe(422)
        expect.soft((await readJsonSafe<{ error?: string }>(response))?.error, path).toBe('inactive_warehouse')
      }
      expect.soft(await onHand(request, fixture)).toBe(3)

      const asnReceipt = await apiRequest(request, 'POST', `/api/wms/asns/${fixture.asnId}/receive`, {
        token: fixture.token,
        data: {
          organizationId: fixture.scope.organizationId,
          tenantId: fixture.scope.tenantId,
          lineId: asnLineId,
          receivedQty: 1,
          targetReceivedQty: 1,
          targetStagingLocationId: fixture.stagingLocationId,
          qcStatus: 'passed',
          performedBy: fixture.scope.userId,
        },
      })
      expect.soft(asnReceipt.status()).toBe(422)
      expect.soft((await readJsonSafe<{ error?: string }>(asnReceipt))?.error).toBe('inactive_warehouse')
      expect.soft(await onHand(request, fixture, fixture.stagingLocationId)).toBe(0)

      await postAction(request, fixture.token, '/api/wms/inventory/adjust', {
        ...scoped(fixture),
        locationId: fixture.locationId,
        delta: -1,
        reason: 'drain',
        referenceType: 'manual',
        referenceId: randomUUID(),
      })
      expect(await onHand(request, fixture)).toBe(2)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })

  test('the adjust dialog explains the refusal when the warehouse is deactivated after it was picked', async ({ page, request }) => {
    test.slow()
    const fixture = await startFixture(request)
    try {
      await setUpFixture(request, fixture)
      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      await page.getByRole('button', { name: 'Adjust inventory' }).click()
      const adjustDialog = page.getByRole('dialog').filter({ hasText: /Adjust inventory/i }).first()
      await expect(adjustDialog).toBeVisible()
      await fillCombobox(page, 'Search variant or SKU', fixture.variantSku, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/catalog/variants',
      })
      await fillCombobox(page, 'Select warehouse', fixture.warehouseName, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: 'Select location',
      })
      await fillCombobox(page, 'Select location', fixture.locationCode, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/locations',
      })
      await adjustDialog.locator('input[inputmode="decimal"]').fill('2')
      await adjustDialog.getByRole('combobox').filter({ hasText: 'Select reason' }).click()
      await page.getByRole('option', { name: 'Found stock' }).click()

      await setWarehouseActive(request, fixture, false)
      const responsePromise = page.waitForResponse(
        (response) => response.request().method() === 'POST' && response.url().includes('/api/wms/inventory/adjust'),
        { timeout: 35_000 },
      )
      await adjustDialog.getByRole('button', { name: 'Save adjustment' }).click()
      expect((await responsePromise).status()).toBe(422)
      await expect(page.getByText(INACTIVE_WAREHOUSE_MESSAGE).first()).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('inactive_warehouse', { exact: true })).toHaveCount(0)
      expect(await onHand(request, fixture)).toBe(3)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })
})
