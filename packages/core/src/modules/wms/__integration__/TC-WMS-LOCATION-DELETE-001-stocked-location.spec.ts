import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'
import { expectOperation, skipIfUndoTestsDisabled, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'
import { ensureEnglishLocale } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const HAS_STOCK_MESSAGE = 'This location still holds inventory. Release its reservations and allocations, then move or adjust its stock to zero before archiving it.'
const HAS_STOCK_MESSAGE_PL = 'Ta lokalizacja nadal zawiera zapasy. Zwolnij jej rezerwacje i alokacje, a następnie przenieś lub skoryguj stan do zera przed archiwizacją.'
const RACE_ROUNDS = 5

type Fixture = {
  token: string
  scope: ReturnType<typeof getTokenScope>
  suffix: string
  productId: string | null
  variantId: string | null
  warehouseId: string | null
  locationIds: string[]
  stocked: Map<string, number>
  restoreAcl: () => Promise<void>
}

async function startFixture(request: APIRequestContext): Promise<Fixture> {
  const token = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const scope = getTokenScope(token)
  const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
    'wms.view',
    'wms.manage_warehouses',
    'wms.manage_locations',
    'wms.receive_inventory',
    'wms.adjust_inventory',
  ])
  const fixture: Fixture = {
    token,
    scope,
    suffix: randomUUID().slice(0, 8),
    productId: null,
    variantId: null,
    warehouseId: null,
    locationIds: [],
    stocked: new Map(),
    restoreAcl,
  }
  try {
    fixture.productId = await createProductFixture(request, token, { title: `TC-WMS-LOCATION-DELETE ${fixture.suffix}`, sku: `TCLD-P-${fixture.suffix}` })
    fixture.variantId = await createVariantFixture(request, token, { productId: fixture.productId, name: `TCLD ${fixture.suffix}`, sku: `TCLD-${fixture.suffix}` })
    fixture.warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      name: `TC-WMS-LOCATION-DELETE ${fixture.suffix}`,
      code: `TCLD${fixture.suffix}`,
      isActive: true,
    })
  } catch (error) {
    await cleanupFixture(request, fixture)
    throw error
  }
  return fixture
}

async function createLocation(request: APIRequestContext, fixture: Fixture, code: string): Promise<APIResponse> {
  const created = await apiRequest(request, 'POST', '/api/wms/locations', {
    token: fixture.token,
    data: { organizationId: fixture.scope.organizationId, tenantId: fixture.scope.tenantId, warehouseId: fixture.warehouseId, code, type: 'bin', isActive: true },
  })
  expect(created.ok(), `Failed POST /api/wms/locations: ${created.status()}`).toBeTruthy()
  fixture.locationIds.push(expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Missing location id'))
  return created
}

function stockRequest(fixture: Fixture, locationId: string, path: 'receive' | 'adjust', quantity: number) {
  const { scope } = fixture
  const base = { organizationId: scope.organizationId, tenantId: scope.tenantId, warehouseId: fixture.warehouseId, locationId, catalogVariantId: fixture.variantId, referenceType: 'manual', referenceId: randomUUID(), performedBy: scope.userId }
  return { path: `/api/wms/inventory/${path}`, data: path === 'receive' ? { ...base, quantity } : { ...base, delta: -quantity, reason: 'TC-WMS-LOCATION-DELETE cleanup' } }
}

async function receive(request: APIRequestContext, fixture: Fixture, locationId: string, quantity: number) {
  const { path, data } = stockRequest(fixture, locationId, 'receive', quantity)
  await postAction(request, fixture.token, path, data)
  fixture.stocked.set(locationId, quantity)
}

async function zeroStock(request: APIRequestContext, fixture: Fixture, locationId: string) {
  const { path, data } = stockRequest(fixture, locationId, 'adjust', fixture.stocked.get(locationId) ?? 0)
  await postAction(request, fixture.token, path, data)
  fixture.stocked.delete(locationId)
}

function deleteLocation(request: APIRequestContext, fixture: Fixture, locationId: string, locale?: string): Promise<APIResponse> {
  return apiRequest(request, 'DELETE', `/api/wms/locations?id=${encodeURIComponent(locationId)}`, {
    token: fixture.token,
    ...(locale ? { headers: { 'Accept-Language': locale } } : {}),
  })
}

async function expectHasStockRefusal(response: APIResponse, message?: string) {
  expect(response.status()).toBe(409)
  const body = await readJsonSafe<{ error?: string; code?: string }>(response)
  expect(body?.code).toBe('location_has_stock')
  if (message) expect(body?.error).toBe(message)
}

async function cleanupFixture(request: APIRequestContext, fixture: Fixture) {
  try {
    for (const [locationId, quantity] of fixture.stocked) {
      const { path, data } = stockRequest(fixture, locationId, 'adjust', quantity)
      const response = await apiRequest(request, 'POST', path, { token: fixture.token, data })
      expect.soft(response.ok(), `cleanup adjust of location ${locationId} failed with ${response.status()}`).toBeTruthy()
    }
    for (const locationId of fixture.locationIds) await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/locations', locationId)
    await deleteGeneralEntityIfExists(request, fixture.token, '/api/wms/warehouses', fixture.warehouseId)
    await deleteCatalogProductIfExists(request, fixture.token, fixture.productId)
  } finally {
    await fixture.restoreAcl()
  }
}

test.describe('TC-WMS-LOCATION-DELETE-001: a location that still holds stock cannot be archived', () => {
  test('undoing the location create answers 409 while stock remains and succeeds once it is zero', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const fixture = await startFixture(request)
    try {
      const operation = expectOperation(await createLocation(request, fixture, `TCLD-B-${fixture.suffix}`), 'location create')
      const [undone] = fixture.locationIds
      await receive(request, fixture, undone, 4)
      await expectHasStockRefusal(await undoByToken(request, fixture.token, operation.undoToken))
      await zeroStock(request, fixture, undone)
      expect((await undoByToken(request, fixture.token, operation.undoToken)).ok()).toBeTruthy()
    } finally {
      await cleanupFixture(request, fixture)
    }
  })

  test('a receipt and an archive racing for the same location never both win', async ({ request }) => {
    const fixture = await startFixture(request)
    try {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        await createLocation(request, fixture, `TCLD-R${round}-${fixture.suffix}`)
        const locationId = fixture.locationIds[fixture.locationIds.length - 1]
        const { path, data } = stockRequest(fixture, locationId, 'receive', 5)
        const [archive, receipt] = await Promise.all([
          deleteLocation(request, fixture, locationId),
          apiRequest(request, 'POST', path, { token: fixture.token, data }),
        ])
        if (receipt.status() === 200) fixture.stocked.set(locationId, 5)
        if (archive.status() === 200) {
          expect(receipt.status(), `round ${round}: receive after archive`).toBe(404)
        } else {
          await expectHasStockRefusal(archive)
          expect(receipt.status(), `round ${round}: receive before archive`).toBe(200)
        }
      }
    } finally {
      await cleanupFixture(request, fixture)
    }
  })

  test('archiving a stocked location answers 409 on the configuration page and the API, and succeeds once it is zero', async ({ page, request }) => {
    test.slow()
    const fixture = await startFixture(request)
    try {
      const code = `TCLD-UI-${fixture.suffix}`
      await createLocation(request, fixture, code)
      const [locationId] = fixture.locationIds
      await receive(request, fixture, locationId, 3)

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/config/wms')
      await page.getByPlaceholder('Search locations').fill(code)
      const row = page.getByRole('row').filter({ hasText: code })
      await expect(row).toHaveCount(1, { timeout: 15_000 })
      const actionsButton = row.getByRole('button', { name: 'Open actions' })
      await actionsButton.focus()
      await actionsButton.press('Enter')
      await page.getByRole('menuitem', { name: /^Delete$/i }).click()
      const confirmDialog = page.getByRole('alertdialog').first()
      await expect(confirmDialog).toContainText(/Archive location/i)
      const response = await waitForApiMutation(page, '/api/wms/locations', async () => {
        await confirmDialog.getByRole('button', { name: /^Confirm$/i }).click()
      }, 'DELETE', 20_000)
      expect(response.status()).toBe(409)
      await expect(page.getByText(HAS_STOCK_MESSAGE)).toBeVisible({ timeout: 10_000 })
      await expect(row).toHaveCount(1)

      await expectHasStockRefusal(await deleteLocation(request, fixture, locationId, 'pl'), HAS_STOCK_MESSAGE_PL)
      await zeroStock(request, fixture, locationId)
      expect((await deleteLocation(request, fixture, locationId)).status()).toBe(200)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })
})
