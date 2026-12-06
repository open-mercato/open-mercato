import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms'],
}

type ErrorBody = { error?: string; id?: string }

test.describe('TC-WMS-ASN-STAGING-001: ASN lines only accept a staging or dock location of the ASN warehouse', () => {
  test('ASN and receiving-line writes reject a staging location from another warehouse or of the wrong type', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const suffix = randomUUID().slice(0, 8)
    const created: Array<{ path: string; id: string }> = []
    const track = (path: string, id: string) => {
      created.push({ path, id })
      return id
    }
    const create = async (path: string, data: Record<string, unknown>) =>
      track(path, await createCrudFixture(request, adminToken, path, { ...scopeIds, ...data }))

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
      const crossWarehouseBody = await readJsonSafe<ErrorBody>(crossWarehouseAsn)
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
      const binLineBody = await readJsonSafe<ErrorBody>(binLine)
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
      for (const entry of [...created].reverse()) {
        await deleteGeneralEntityIfExists(request, adminToken, entry.path, entry.id)
      }
    }
  })
})
