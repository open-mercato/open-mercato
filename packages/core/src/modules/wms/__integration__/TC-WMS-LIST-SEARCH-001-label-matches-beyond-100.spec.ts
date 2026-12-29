import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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

const VARIANT_COUNT = 101

type ImportValidationResponse = {
  ok?: boolean
  importBatchId?: string
  rows?: Array<{
    resolved?: {
      rowNumber?: number
      warehouseId?: string
      locationId?: string
      catalogVariantId?: string
      quantity?: number
      delta?: number
    }
  }>
}

type ImportApplyResponse = {
  ok?: boolean
  summary?: { applied?: number; skipped?: number; failed?: number }
}

type ListTotalResponse = { total?: number }

async function importQuantities(
  request: APIRequestContext,
  token: string,
  scope: { organizationId: string; tenantId: string },
  rows: Array<{ warehouseCode: string; locationCode: string; sku: string; quantity: string }>,
  mode: 'additive' | 'reconcile',
): Promise<void> {
  const validateResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
    token,
    data: { ...scope, mode, rows },
  })
  expect(validateResponse.ok(), `validate failed: ${validateResponse.status()}`).toBeTruthy()
  const validation = (await readJsonSafe<ImportValidationResponse>(validateResponse)) ?? {}
  expect(validation.ok, 'every import row should validate').toBe(true)

  const applyResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
    token,
    data: {
      ...scope,
      mode,
      importBatchId: validation.importBatchId,
      continueOnError: mode === 'reconcile',
      rows: (validation.rows ?? []).map((row) => row.resolved),
    },
  })
  expect(applyResponse.ok(), `apply failed: ${applyResponse.status()}`).toBeTruthy()
  const apply = (await readJsonSafe<ImportApplyResponse>(applyResponse)) ?? {}
  expect(apply.ok, `apply should report no failed rows: ${JSON.stringify(apply.summary)}`).toBe(true)
}

async function readSearchTotal(request: APIRequestContext, token: string, path: string, search: string): Promise<number | undefined> {
  const response = await apiRequest(request, 'GET', `${path}?${new URLSearchParams({ search, pageSize: '10' })}`, { token })
  expect(response.status(), `GET ${path} should answer 200`).toBe(200)
  return (await readJsonSafe<ListTotalResponse>(response))?.total
}

test('TC-WMS-LIST-SEARCH-001: balance and movement search keep variants past the first 100 label matches', async ({ request }) => {
  test.setTimeout(300_000)
  const token = await getAuthToken(request, 'admin')
  const scope = getTokenScope(token)
  const searchTerm = `qls${randomUUID().slice(0, 8)}`
  const warehouseSuffix = randomUUID().slice(0, 8)
  const warehouseCode = `TCWLSW${warehouseSuffix}`
  const locationCode = `BIN-${warehouseSuffix}`
  const skus = Array.from({ length: VARIANT_COUNT }, (_, index) => `${searchTerm}-${String(index + 1).padStart(3, '0')}`)
  let productId: string | null = null
  let warehouseId: string | null = null
  let locationId: string | null = null
  let stocked = false
  let testError: unknown = null

  try {
    productId = await createProductFixture(request, token, { title: `TC-WMS-LIST-SEARCH ${warehouseSuffix}`, sku: `TCWLSP${warehouseSuffix}` })
    for (const sku of skus) {
      await createVariantFixture(request, token, { productId, name: `List search variant ${sku}`, sku })
    }

    const warehouseResponse = await apiRequest(request, 'POST', '/api/wms/warehouses', {
      token,
      data: { ...scope, name: `TC-WMS-LIST-SEARCH ${warehouseSuffix}`, code: warehouseCode, isActive: true },
    })
    expect(warehouseResponse.status(), 'POST /api/wms/warehouses should create the fixture').toBe(201)
    warehouseId = expectId((await readJsonSafe<{ id?: string }>(warehouseResponse))?.id, 'warehouse id')

    const locationResponse = await apiRequest(request, 'POST', '/api/wms/locations', {
      token,
      data: { ...scope, warehouseId, code: locationCode, type: 'bin', isActive: true },
    })
    expect(locationResponse.status(), 'POST /api/wms/locations should create the fixture').toBe(201)
    locationId = expectId((await readJsonSafe<{ id?: string }>(locationResponse))?.id, 'location id')

    stocked = true
    await importQuantities(request, token, scope, skus.map((sku) => ({ warehouseCode, locationCode, sku, quantity: '1' })), 'additive')

    expect(await readSearchTotal(request, token, '/api/wms/inventory/balances', searchTerm), 'balance search should count every matching variant').toBe(VARIANT_COUNT)
    expect(await readSearchTotal(request, token, '/api/wms/inventory/movements', searchTerm), 'movement search should count every matching variant').toBe(VARIANT_COUNT)
  } catch (error) {
    testError = error
  } finally {
    let cleanupError: unknown = null
    if (stocked) {
      try {
        await importQuantities(request, token, scope, skus.map((sku) => ({ warehouseCode, locationCode, sku, quantity: '0' })), 'reconcile')
      } catch (error) {
        cleanupError = error
      }
    }
    await deleteGeneralEntityIfExists(request, token, '/api/wms/locations', locationId)
    await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', warehouseId)
    await deleteCatalogProductIfExists(request, token, productId)
    if (testError) throw testError
    if (cleanupError) throw cleanupError
  }
})
