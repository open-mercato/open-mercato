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
import { ensureEnglishLocale, fillCombobox } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type ErrorBody = { error?: string }

async function setupFixtures(request: APIRequestContext) {
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenScope(adminToken)
  const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
  const suffix = randomUUID().slice(0, 8)
  const created: Array<{ path: string; id: string }> = []
  const productIds: string[] = []
  const track = (path: string, id: string) => {
    created.push({ path, id })
    return id
  }
  const create = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, { token: adminToken, data: { ...scopeIds, ...data } })
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Failed POST ${path}: ${response.status()}`)
    return track(path, id)
  }
  const createProduct = async (title: string, sku: string) => {
    const productId = await createProductFixture(request, adminToken, { title, sku })
    productIds.push(productId)
    return productId
  }
  const cleanup = async () => {
    for (const entry of [...created].reverse()) {
      await deleteGeneralEntityIfExists(request, adminToken, entry.path, entry.id)
    }
    for (const productId of productIds) {
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  }
  return { adminToken, scopeIds, suffix, create, createProduct, track, cleanup }
}

test.describe('TC-WMS-ASN-STAGING-001: ASN lines only accept a staging or dock location of the ASN warehouse', () => {
  test('ASN and receiving-line writes reject a staging location from another warehouse or of the wrong type', async ({ request }) => {
    const { adminToken, scopeIds, suffix, create, track, cleanup } = await setupFixtures(request)

    try {
      const warehouseId = await create('/api/wms/warehouses', { name: `TC-WMS-ASN-STAGING A ${suffix}`, code: `TCWASA${suffix}` })
      const otherWarehouseId = await create('/api/wms/warehouses', { name: `TC-WMS-ASN-STAGING B ${suffix}`, code: `TCWASB${suffix}` })
      const stagingId = await create('/api/wms/locations', { warehouseId, code: `STG-${suffix}`, type: 'staging' })
      const binId = await create('/api/wms/locations', { warehouseId, code: `BIN-${suffix}`, type: 'bin' })
      const otherStagingId = await create('/api/wms/locations', { warehouseId: otherWarehouseId, code: `STG-${suffix}`, type: 'staging' })
      const variantId = randomUUID()

      const crossWarehouseAsn = await apiRequest(request, 'POST', '/api/wms/asns', {
        token: adminToken,
        data: {
          ...scopeIds,
          warehouseId,
          expectedAt: new Date().toISOString(),
          lines: [{ catalogVariantId: variantId, expectedQty: 2, targetStagingLocationId: otherStagingId }],
        },
      })
      const crossWarehouseBody = await readJsonSafe<ErrorBody & { id?: string }>(crossWarehouseAsn)
      if (crossWarehouseBody?.id) track('/api/wms/asns', crossWarehouseBody.id)
      expect.soft(crossWarehouseAsn.status()).toBe(422)
      expect.soft(crossWarehouseBody).toMatchObject({ error: 'invalid_location' })

      const asnId = await create('/api/wms/asns', {
        warehouseId,
        expectedAt: new Date().toISOString(),
        lines: [{ catalogVariantId: variantId, expectedQty: 2, targetStagingLocationId: stagingId }],
      })

      const binLine = await apiRequest(request, 'POST', '/api/wms/receiving-lines', {
        token: adminToken,
        data: { ...scopeIds, asnId, catalogVariantId: variantId, expectedQty: 1, targetStagingLocationId: binId },
      })
      const binLineBody = await readJsonSafe<ErrorBody & { id?: string }>(binLine)
      if (binLineBody?.id) track('/api/wms/receiving-lines', binLineBody.id)
      expect.soft(binLine.status()).toBe(422)
      expect.soft(binLineBody).toMatchObject({ error: 'invalid_staging_location' })

      const lineId = await create('/api/wms/receiving-lines', {
        asnId,
        catalogVariantId: variantId,
        expectedQty: 1,
        targetStagingLocationId: stagingId,
      })

      const crossWarehouseUpdate = await apiRequest(request, 'PUT', '/api/wms/receiving-lines', {
        token: adminToken,
        data: { ...scopeIds, id: lineId, targetStagingLocationId: otherStagingId },
      })
      expect.soft(crossWarehouseUpdate.status()).toBe(422)
      expect.soft(await readJsonSafe<ErrorBody>(crossWarehouseUpdate)).toMatchObject({ error: 'invalid_location' })

      const lineAfter = await apiRequest(request, 'GET', `/api/wms/receiving-lines?ids=${encodeURIComponent(lineId)}&page=1&pageSize=1`, {
        token: adminToken,
      })
      expect(lineAfter.status()).toBe(200)
      const lineItems = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(lineAfter))?.items ?? []
      expect(lineItems[0]?.target_staging_location_id).toBe(stagingId)

      const cleared = await apiRequest(request, 'PUT', '/api/wms/receiving-lines', {
        token: adminToken,
        data: { ...scopeIds, id: lineId, targetStagingLocationId: null },
      })
      expect(cleared.status()).toBe(200)
    } finally {
      await cleanup()
    }
  })

  test('the Create ASN dialog refuses a staging location left over from a previously selected warehouse', async ({ page, request }) => {
    test.slow()
    const { adminToken, suffix, create, createProduct, track, cleanup } = await setupFixtures(request)
    const firstWarehouseName = `TC-WMS-ASN-STAGING UI A ${suffix}`
    const secondWarehouseName = `TC-WMS-ASN-STAGING UI B ${suffix}`
    const stagingCode = `STGUI-${suffix}`
    const variantSku = `TCWASUI-V-${suffix}`

    try {
      const firstWarehouseId = await create('/api/wms/warehouses', { name: firstWarehouseName, code: `TCWAUA${suffix}` })
      await create('/api/wms/warehouses', { name: secondWarehouseName, code: `TCWAUB${suffix}` })
      await create('/api/wms/locations', { warehouseId: firstWarehouseId, code: stagingCode, type: 'staging' })
      const productId = await createProduct(`TC-WMS-ASN-STAGING Product ${suffix}`, `TCWASUI-P-${suffix}`)
      await createVariantFixture(request, adminToken, { productId, name: `TC-WMS-ASN-STAGING Variant ${suffix}`, sku: variantSku })

      await ensureEnglishLocale(page)
      await login(page, 'admin')
      await page.goto('/backend/wms/asns')
      await page.getByRole('button', { name: 'Create ASN', exact: true }).first().click()
      const dialog = page.getByRole('dialog').filter({ hasText: 'Create an expected inbound shipment' })
      await expect(dialog).toBeVisible()

      await fillCombobox(page, 'Select warehouse', firstWarehouseName, { scope: dialog, suggestionsApiPath: '/api/wms/warehouses' })
      await fillCombobox(page, 'Search variant or SKU', variantSku, { scope: dialog, suggestionsApiPath: '/api/catalog/variants' })
      await fillCombobox(page, 'Optional staging/dock', stagingCode, { scope: dialog, suggestionsApiPath: '/api/wms/locations' })
      await fillCombobox(page, 'Select warehouse', secondWarehouseName, { scope: dialog, suggestionsApiPath: '/api/wms/warehouses' })

      const responsePromise = page.waitForResponse(
        (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/wms/asns',
      )
      await dialog.getByTestId('create-asn-submit').click()
      const response = await responsePromise
      const body = await readJsonSafe<ErrorBody & { id?: string }>(response)
      if (body?.id) track('/api/wms/asns', body.id)

      expect(response.status()).toBe(422)
      expect(body).toMatchObject({ error: 'invalid_location' })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('create-asn-submit')).toBeEnabled()
    } finally {
      await cleanup()
    }
  })
})
