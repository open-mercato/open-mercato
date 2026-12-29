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
import {
  ensureEnglishLocale,
  inventoryConsoleSection,
  openInventoryConsoleRowAction,
  selectLocationComboboxOption,
  submitInventoryDialog,
  waitForInventoryMutationScope,
  WMS_INVENTORY_ROW_ACTION_LABELS,
} from './helpers/wmsUi'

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
]

const INACTIVE_LOCATION_MESSAGE = 'The location is inactive. Activate it or choose another location.'

type Fixture = {
  token: string
  scope: ReturnType<typeof getTokenScope>
  suffix: string
  warehouseName: string
  productId: string | null
  variantId: string | null
  variantSku: string
  warehouseId: string | null
  activeLocationId: string | null
  inactiveLocationId: string | null
  restoreAcl: () => Promise<void>
}

async function setUpFixture(request: APIRequestContext, fixture: Fixture) {
  const { token, scope, suffix } = fixture
  fixture.productId = await createProductFixture(request, token, {
    title: `TC-WMS-INACTIVE-LOC ${suffix}`,
    sku: `TCIL-P-${suffix}`,
  })
  fixture.variantId = await createVariantFixture(request, token, {
    productId: fixture.productId,
    name: `TC-WMS-INACTIVE-LOC Variant ${suffix}`,
    sku: fixture.variantSku,
  })
  fixture.warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    name: fixture.warehouseName,
    code: `TCILW${suffix}`,
    timezone: 'UTC',
    isActive: true,
  })
  const createBin = (code: string) =>
    createCrudFixture(request, token, '/api/wms/locations', {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      warehouseId: fixture.warehouseId,
      code,
      type: 'bin',
      isActive: true,
    })
  fixture.activeLocationId = await createBin(`TCIL-ON-${suffix}`)
  fixture.inactiveLocationId = await createBin(`TCIL-OFF-${suffix}`)
  for (const locationId of [fixture.activeLocationId, fixture.inactiveLocationId]) {
    await postAction(request, token, '/api/wms/inventory/adjust', {
      ...scoped(fixture),
      locationId,
      delta: 3,
      reason: 'TC-WMS-INACTIVE-LOC seed',
      referenceType: 'manual',
      referenceId: randomUUID(),
    })
  }
  await setInactiveLocationActive(request, fixture, false)
}

async function setInactiveLocationActive(request: APIRequestContext, fixture: Fixture, isActive: boolean) {
  const response = await apiRequest(request, 'PUT', '/api/wms/locations', {
    token: fixture.token,
    data: { id: fixture.inactiveLocationId, isActive },
  })
  expect(response.status()).toBe(200)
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

async function onHandAt(request: APIRequestContext, fixture: Fixture, locationId: string | null) {
  if (!locationId) return 0
  const balances = await fetchBalancesAtLocation(request, fixture.token, locationId)
  return balances.reduce((sum, item) => sum + toNumber(item.quantity_on_hand), 0)
}

async function cleanupFixture(request: APIRequestContext, fixture: Fixture) {
  try {
    try {
      for (const locationId of [fixture.activeLocationId, fixture.inactiveLocationId]) {
        if (!locationId || !fixture.variantId) continue
        const onHand = await onHandAt(request, fixture, locationId)
        if (onHand <= 0) continue
        await postAction(request, fixture.token, '/api/wms/inventory/adjust', {
          ...scoped(fixture),
          locationId,
          delta: -onHand,
          reason: 'TC-WMS-INACTIVE-LOC cleanup',
          referenceType: 'manual',
          referenceId: randomUUID(),
        })
      }
    } finally {
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/locations', fixture.inactiveLocationId)
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/locations', fixture.activeLocationId)
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/warehouses', fixture.warehouseId)
      await deleteCatalogProductIfExists(request, fixture.token, fixture.productId)
    }
  } finally {
    await fixture.restoreAcl()
  }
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
    warehouseName: `TC-WMS-INACTIVE-LOC ${suffix}`,
    productId: null,
    variantId: null,
    variantSku: `TCIL-${suffix}`,
    warehouseId: null,
    activeLocationId: null,
    inactiveLocationId: null,
    restoreAcl,
  }
}

test.describe('TC-WMS-INACTIVE-LOC-001: an inactive location accepts no incoming stock', () => {
  test('receive, move in, positive adjust and a raising cycle count are refused; draining still works', async ({
    request,
  }) => {
    const fixture = await startFixture(request)
    try {
      await setUpFixture(request, fixture)
      const inbound: Array<[string, Record<string, unknown>]> = [
        ['/api/wms/inventory/receive', { locationId: fixture.inactiveLocationId, quantity: 1, referenceType: 'manual' }],
        [
          '/api/wms/inventory/move',
          { fromLocationId: fixture.activeLocationId, toLocationId: fixture.inactiveLocationId, quantity: 1, reason: 'in' },
        ],
        ['/api/wms/inventory/adjust', { locationId: fixture.inactiveLocationId, delta: 1, reason: 'found', referenceType: 'manual' }],
        ['/api/wms/inventory/cycle-count', { locationId: fixture.inactiveLocationId, countedQuantity: 5, autoAdjust: true, reason: 'count' }],
      ]
      for (const [path, body] of inbound) {
        const response = await apiRequest(request, 'POST', path, {
          token: fixture.token,
          data: { ...scoped(fixture), referenceId: randomUUID(), ...body },
        })
        expect.soft(response.status(), path).toBe(422)
        expect.soft((await readJsonSafe<{ error?: string }>(response))?.error, path).toBe('inactive_location')
      }
      expect.soft(await onHandAt(request, fixture, fixture.inactiveLocationId)).toBe(3)

      await postAction(request, fixture.token, '/api/wms/inventory/move', {
        ...scoped(fixture),
        fromLocationId: fixture.inactiveLocationId,
        toLocationId: fixture.activeLocationId,
        quantity: 1,
        reason: 'drain',
        referenceType: 'manual',
        referenceId: randomUUID(),
      })
      await postAction(request, fixture.token, '/api/wms/inventory/adjust', {
        ...scoped(fixture),
        locationId: fixture.inactiveLocationId,
        delta: -1,
        reason: 'drain',
        referenceType: 'manual',
        referenceId: randomUUID(),
      })
      expect(await onHandAt(request, fixture, fixture.inactiveLocationId)).toBe(1)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })

  test('the move dialog explains the refusal when the destination is deactivated after it was picked', async ({ page, request }) => {
    test.slow()
    const fixture = await startFixture(request)
    try {
      await setUpFixture(request, fixture)
      // The destination picker lists only active locations, so deactivate this one after picking it.
      await setInactiveLocationActive(request, fixture, true)
      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)
      await expect(inventoryConsoleSection(page, 'balances')).toBeVisible({ timeout: 15_000 })
      await openInventoryConsoleRowAction(page, 'balances', fixture.variantSku, WMS_INVENTORY_ROW_ACTION_LABELS.move, {
        extraRowText: `TCIL-ON-${fixture.suffix}`,
        search: false,
      })
      const moveDialog = page.getByRole('dialog').filter({ hasText: /Move inventory/i }).first()
      await expect(moveDialog).toBeVisible()
      await expect(moveDialog.getByPlaceholder('Select source location')).toHaveValue(`TCIL-ON-${fixture.suffix}`)
      await selectLocationComboboxOption(page, moveDialog, 'Select destination location', `TCIL-OFF-${fixture.suffix}`)
      await moveDialog.getByRole('combobox').filter({ hasText: 'Select reason' }).click()
      const reasonListbox = page.getByRole('listbox').last()
      await expect(reasonListbox).toBeVisible({ timeout: 10_000 })
      await page.getByRole('option', { name: 'Transfer' }).click()
      await expect(reasonListbox).toBeHidden({ timeout: 5_000 })
      await expect(moveDialog.getByRole('combobox').filter({ hasText: 'Transfer' })).toBeVisible({ timeout: 5_000 })

      await setInactiveLocationActive(request, fixture, false)
      const response = await submitInventoryDialog(page, moveDialog, {
        submitTestId: 'wms-inventory-move-submit',
        apiPath: '/api/wms/inventory/move',
        timeoutMs: 35_000,
      })
      expect(response.status()).toBe(422)
      await expect(page.getByText(INACTIVE_LOCATION_MESSAGE).first()).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('inactive_location', { exact: true })).toHaveCount(0)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })
})
