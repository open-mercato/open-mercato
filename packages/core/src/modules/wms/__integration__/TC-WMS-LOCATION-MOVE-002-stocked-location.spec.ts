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
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type ListResponse = { items?: Array<Record<string, unknown>> }

const STOCK_MESSAGE = 'This location still holds inventory. Release its reservations and allocations, then move or adjust its stock to zero before moving the location to another warehouse.'
const QUANTITY = 5

async function readLocation(request: APIRequestContext, token: string, id: string): Promise<Record<string, unknown> | null> {
  const response = await apiRequest(request, 'GET', `/api/wms/locations?ids=${encodeURIComponent(id)}&page=1&pageSize=10`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<ListResponse>(response)
  return (body?.items ?? []).find((item) => item.id === id) ?? null
}

async function setupStockedLocation(request: APIRequestContext, label: string) {
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenScope(adminToken)
  const suffix = randomUUID().slice(0, 8)
  const scoped = { organizationId: scope.organizationId, tenantId: scope.tenantId }
  const created: Array<{ path: string; id: string }> = []
  let productId: string | null = null
  let onHand = 0
  const state = { sourceId: '', targetId: '', locationId: '', variantId: '' }

  const create = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, { token: adminToken, data: { ...scoped, ...data } })
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Failed POST ${path}: ${response.status()}`)
    created.push({ path, id })
    return id
  }
  const adjustToZero = async (warehouseId = state.sourceId) => {
    if (onHand === 0) return
    const response = await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
      token: adminToken,
      data: {
        ...scoped,
        warehouseId,
        locationId: state.locationId,
        catalogVariantId: state.variantId,
        delta: -onHand,
        reason: `${label} cleanup`,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      },
    })
    if (response.ok()) onHand = 0
    return response
  }
  const cleanup = async () => {
    await adjustToZero().catch(() => undefined)
    await adjustToZero(state.targetId).catch(() => undefined)
    for (const entry of [...created].reverse()) {
      await deleteGeneralEntityIfExists(request, adminToken, entry.path, entry.id)
    }
    await deleteCatalogProductIfExists(request, adminToken, productId)
  }

  const names = { source: `${label} Source ${suffix}`, target: `${label} Target ${suffix}`, code: `TCWLM2-${suffix}` }
  try {
    productId = await createProductFixture(request, adminToken, { title: `${label} product ${suffix}`, sku: `TCWLM2-P-${suffix}` })
    state.variantId = await createVariantFixture(request, adminToken, { productId, name: `${label} variant ${suffix}`, sku: `TCWLM2-V-${suffix}` })
    state.sourceId = await create('/api/wms/warehouses', { name: names.source, code: `TCWLM2S${suffix}` })
    state.targetId = await create('/api/wms/warehouses', { name: names.target, code: `TCWLM2T${suffix}` })
    state.locationId = await create('/api/wms/locations', { warehouseId: state.sourceId, code: names.code, type: 'bin' })
    const received = await apiRequest(request, 'POST', '/api/wms/inventory/receive', {
      token: adminToken,
      data: {
        ...scoped,
        warehouseId: state.sourceId,
        locationId: state.locationId,
        catalogVariantId: state.variantId,
        quantity: QUANTITY,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      },
    })
    expect(received.status(), 'receive stock into the location').toBe(200)
    onHand = QUANTITY
  } catch (error) {
    await cleanup()
    throw error
  }
  return { adminToken, state, names, adjustToZero, cleanup }
}

test.describe('TC-WMS-LOCATION-MOVE-002: A location that holds stock cannot move to another warehouse', () => {
  test('the move is refused with 409 while the location holds stock and allowed once it is empty', async ({ request }) => {
    const { adminToken, state, adjustToZero, cleanup } = await setupStockedLocation(request, 'TC-WMS-LM-002')

    try {
      const refused = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: state.locationId, warehouseId: state.targetId },
      })
      expect.soft(refused.status()).toBe(409)
      expect.soft(await readJsonSafe<{ error?: string; code?: string }>(refused)).toMatchObject({
        error: STOCK_MESSAGE,
        code: 'location_has_stock',
      })
      expect.soft((await readLocation(request, adminToken, state.locationId))?.warehouse_id).toBe(state.sourceId)

      const adjusted = await adjustToZero()
      expect(adjusted?.status(), 'adjust the location stock to zero').toBe(200)

      const moved = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: state.locationId, warehouseId: state.targetId },
      })
      expect(moved.status()).toBe(200)
      expect((await readLocation(request, adminToken, state.locationId))?.warehouse_id).toBe(state.targetId)
    } finally {
      await cleanup()
    }
  })

  test('the location edit dialog shows why the move was refused', async ({ page, request }) => {
    test.slow()
    const { adminToken, state, names, cleanup } = await setupStockedLocation(request, 'TC-WMS-LM-002 UI')

    try {
      await login(page, 'admin')
      await page.goto(`/backend/wms/locations?search=${encodeURIComponent(names.code)}`)
      const searchInput = page.getByPlaceholder('Search locations')
      await expect(searchInput).toBeVisible({ timeout: 15_000 })
      await searchInput.fill(names.code)
      const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: names.code, exact: true }) })
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: /Edit/i }).first().click()

      const dialog = page.getByRole('dialog').filter({ hasText: /Edit location/i }).first()
      await expect(dialog).toBeVisible({ timeout: 15_000 })
      const warehouseInput = dialog.getByLabel('Warehouse', { exact: false })
      await warehouseInput.click()
      await warehouseInput.fill(names.target)
      await page.getByRole('option', { name: names.target }).first().click()
      await expect(warehouseInput).toHaveValue(names.target)

      await dialog.getByRole('button', { name: /Save/i }).click()
      await expect(page.getByText(STOCK_MESSAGE).first()).toBeVisible({ timeout: 15_000 })
      expect((await readLocation(request, adminToken, state.locationId))?.warehouse_id).toBe(state.sourceId)
    } finally {
      await cleanup()
    }
  })
})
