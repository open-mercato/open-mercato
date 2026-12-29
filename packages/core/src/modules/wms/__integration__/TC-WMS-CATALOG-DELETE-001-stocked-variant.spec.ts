import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'
import { extractOperation, skipIfUndoTestsDisabled, undoByToken, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'
import { ensureEnglishLocale } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const STOCK_FEATURES = [
  'wms.view',
  'wms.manage_warehouses',
  'wms.manage_locations',
  'wms.receive_inventory',
  'wms.adjust_inventory',
  'wms.manage_reservations',
]

const VARIANT_MESSAGE = 'This variant still has stock or open reservations in a warehouse. Release its reservations and allocations, then adjust its stock to zero before deleting it.'
const VARIANT_MESSAGE_PL = 'Ten wariant nadal ma zapasy lub otwarte rezerwacje w magazynie. Zwolnij jego rezerwacje i alokacje, a następnie skoryguj stan do zera przed jego usunięciem.'
const PRODUCT_MESSAGE = 'A variant of this product still has stock or open reservations in a warehouse. Release its reservations and allocations, then adjust its stock to zero before deleting the product.'

type Fixture = {
  token: string
  scope: ReturnType<typeof getTokenScope>
  suffix: string
  ids: { product?: string; variant?: string; warehouse?: string; location?: string; reservation?: string }
  undoTokens: { products?: string; variants?: string }
  stock: number
  restoreAcl: () => Promise<void>
}

async function createStockedVariant(request: APIRequestContext, quantity: number, reserved: number): Promise<Fixture> {
  const token = await getAuthToken(request, 'admin')
  const scope = getTokenScope(token)
  const superadminToken = await getAuthToken(request, 'superadmin')
  const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', STOCK_FEATURES)
  const fixture: Fixture = { token, scope, suffix: randomUUID().slice(0, 8), ids: {}, undoTokens: {}, stock: 0, restoreAcl }
  const { suffix, ids } = fixture
  const scoped = { organizationId: scope.organizationId, tenantId: scope.tenantId }
  try {
    const product = await apiRequest(request, 'POST', '/api/catalog/products', {
      token,
      data: {
        title: `TC-WMS-CATALOG-DELETE ${suffix}`,
        sku: `TCCD-P-${suffix}`,
        description: 'This catalog product is a test fixture for WMS inventory and catalog deletion safeguards.',
      },
    })
    expect(product.ok(), 'product fixture creation').toBe(true)
    ids.product = expectId((await readJsonSafe<{ id?: string }>(product))?.id, 'product fixture id')
    fixture.undoTokens.products = extractOperation(product)?.undoToken
    const variant = await apiRequest(request, 'POST', '/api/catalog/variants', {
      token,
      data: { productId: ids.product, name: `TCCD Variant ${suffix}`, sku: `TCCD-${suffix}`, isDefault: false, isActive: true },
    })
    expect(variant.ok(), 'variant fixture creation').toBe(true)
    ids.variant = expectId((await readJsonSafe<{ id?: string }>(variant))?.id, 'variant fixture id')
    fixture.undoTokens.variants = extractOperation(variant)?.undoToken
    ids.warehouse = await createCrudFixture(request, token, '/api/wms/warehouses', {
      ...scoped, name: `TC-WMS-CATALOG-DELETE ${suffix}`, code: `TCCD${suffix}`, isActive: true, timezone: 'UTC',
    })
    ids.location = await createCrudFixture(request, token, '/api/wms/locations', {
      ...scoped, warehouseId: ids.warehouse, code: `TCCD-BIN-${suffix}`, type: 'bin', isActive: true,
    })
    await postAction(request, token, '/api/wms/inventory/receive', {
      ...scoped, warehouseId: ids.warehouse, locationId: ids.location, catalogVariantId: ids.variant, quantity,
      referenceType: 'manual', referenceId: randomUUID(), performedBy: scope.userId,
    })
    fixture.stock = quantity
    if (reserved > 0) {
      const reservation = await postAction<{ reservationId?: string }>(request, token, '/api/wms/inventory/reserve', {
        ...scoped, warehouseId: ids.warehouse, catalogVariantId: ids.variant, quantity: reserved, sourceType: 'manual', sourceId: randomUUID(),
      })
      ids.reservation = expectId(reservation.reservationId, 'Missing reservationId in reserve response')
    }
  } catch (error) {
    await cleanupFixture(request, fixture)
    throw error
  }
  return fixture
}

async function clearStock(request: APIRequestContext, fixture: Fixture) {
  const { token, scope, ids } = fixture
  const scoped = { organizationId: scope.organizationId, tenantId: scope.tenantId }
  if (ids.reservation) {
    await postAction(request, token, '/api/wms/inventory/release', { ...scoped, reservationId: ids.reservation, reason: 'TCCD cleanup' })
    ids.reservation = undefined
  }
  if (fixture.stock > 0) {
    await postAction(request, token, '/api/wms/inventory/adjust', {
      ...scoped, warehouseId: ids.warehouse, locationId: ids.location, catalogVariantId: ids.variant, delta: -fixture.stock,
      reason: 'TCCD cleanup', referenceType: 'manual', referenceId: randomUUID(), performedBy: scope.userId,
    })
    fixture.stock = 0
  }
}

async function cleanupFixture(request: APIRequestContext, fixture: Fixture) {
  const { token, ids } = fixture
  const steps = [
    () => clearStock(request, fixture),
    () => deleteGeneralEntityIfExists(request, token, '/api/wms/locations', ids.location ?? null),
    () => deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', ids.warehouse ?? null),
    () => deleteCatalogProductIfExists(request, token, ids.product ?? null),
    () => fixture.restoreAcl(),
  ]
  const failures: unknown[] = []
  for (const step of steps) {
    await step().catch((error: unknown) => failures.push(error))
  }
  if (failures.length > 0) throw failures[0]
}

function deleteCatalogRecord(request: APIRequestContext, fixture: Fixture, resource: 'variants' | 'products', locale?: string) {
  const id = resource === 'variants' ? fixture.ids.variant : fixture.ids.product
  return apiRequest(request, 'DELETE', `/api/catalog/${resource}?id=${encodeURIComponent(id ?? '')}`, {
    token: fixture.token,
    ...(locale ? { headers: { 'Accept-Language': locale } } : {}),
  })
}

async function expectHasStockRefusal(response: APIResponse, code: string, message: string) {
  expect(response.status()).toBe(409)
  await expect(readJsonSafe(response)).resolves.toMatchObject({ code, error: message })
}

async function isVariantListed(request: APIRequestContext, fixture: Fixture): Promise<boolean> {
  const variantId = fixture.ids.variant ?? ''
  const response = await apiRequest(request, 'GET', `/api/catalog/variants?id=${encodeURIComponent(variantId)}`, { token: fixture.token })
  expect(response.ok()).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
  return (body?.items ?? []).some((item) => item.id === variantId)
}

test.describe('TC-WMS-CATALOG-DELETE-001: a catalog variant or product with warehouse stock cannot be deleted', () => {
  for (const { resource, code, message } of [
    { resource: 'products', code: 'product_has_stock', message: PRODUCT_MESSAGE },
    { resource: 'variants', code: 'variant_has_stock', message: VARIANT_MESSAGE },
  ] as const) {
    test(`${resource} creation undo refuses stock and can be retried after stock is cleared`, async ({ request }) => {
      skipIfUndoTestsDisabled()
      const fixture = await createStockedVariant(request, 10, 4)
      try {
        const undoToken = expectId(fixture.undoTokens[resource], `${resource} creation undo token`)
        await expectHasStockRefusal(await undoByToken(request, fixture.token, undoToken), code, message)
        expect(await isVariantListed(request, fixture)).toBe(true)

        await clearStock(request, fixture)
        await undoOk(request, fixture.token, undoToken, `${resource} creation`)
        expect(await isVariantListed(request, fixture)).toBe(false)
      } finally {
        await cleanupFixture(request, fixture)
      }
    })
  }

  test('variant DELETE answers 409 while stock or a reservation remains and succeeds once both are cleared', async ({ request }) => {
    const fixture = await createStockedVariant(request, 10, 4)
    try {
      await expectHasStockRefusal(await deleteCatalogRecord(request, fixture, 'variants'), 'variant_has_stock', VARIANT_MESSAGE)
      await expectHasStockRefusal(await deleteCatalogRecord(request, fixture, 'variants', 'pl'), 'variant_has_stock', VARIANT_MESSAGE_PL)
      expect(await isVariantListed(request, fixture)).toBe(true)

      await clearStock(request, fixture)
      const deleted = await deleteCatalogRecord(request, fixture, 'variants')
      expect(deleted.ok(), `Failed DELETE variant: ${deleted.status()}`).toBeTruthy()
      expect(await isVariantListed(request, fixture)).toBe(false)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })

  test('product DELETE answers 409 while one of its variants holds stock and succeeds once it is cleared', async ({ request }) => {
    const fixture = await createStockedVariant(request, 10, 4)
    try {
      await expectHasStockRefusal(await deleteCatalogRecord(request, fixture, 'products'), 'product_has_stock', PRODUCT_MESSAGE)
      expect(await isVariantListed(request, fixture)).toBe(true)

      await clearStock(request, fixture)
      const deleted = await deleteCatalogRecord(request, fixture, 'products')
      expect(deleted.ok(), `Failed DELETE product: ${deleted.status()}`).toBeTruthy()
      expect(await isVariantListed(request, fixture)).toBe(false)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })

  test('deleting a stocked product from the products list shows the refusal and keeps the row', async ({ page, request }) => {
    test.slow()
    const fixture = await createStockedVariant(request, 3, 0)
    try {
      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto(`/backend/catalog/products?search=${encodeURIComponent(`TCCD-P-${fixture.suffix}`)}`)
      const row = page.getByRole('row').filter({ hasText: `TC-WMS-CATALOG-DELETE ${fixture.suffix}` })
      await expect(row).toHaveCount(1, { timeout: 20_000 })

      const actionsButton = row.getByRole('button', { name: 'Open actions' })
      await actionsButton.focus()
      await actionsButton.press('Enter')
      await page.getByRole('menuitem', { name: /^Delete$/i }).click()
      const confirmDialog = page.getByRole('alertdialog').first()
      const deleteResponse = await waitForApiMutation(
        page,
        '/api/catalog/products',
        () => confirmDialog.getByRole('button', { name: /^Confirm$/i }).click(),
        'DELETE',
        20_000,
      )
      expect(deleteResponse.status()).toBe(409)
      await expect(page.getByText(PRODUCT_MESSAGE)).toBeVisible({ timeout: 10_000 })
      await expect(row).toHaveCount(1)
      expect(await isVariantListed(request, fixture)).toBe(true)
    } finally {
      await cleanupFixture(request, fixture)
    }
  })
})
