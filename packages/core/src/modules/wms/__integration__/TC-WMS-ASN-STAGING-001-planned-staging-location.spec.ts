import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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
import { createCrudFixture, ensureRoleFeatures } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test('TC-WMS-ASN-STAGING-001 validates planned locations on ASN and receiving-line writes', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { organizationId, tenantId } = getTokenScope(token)
  const scope = { organizationId, tenantId }
  const suffix = randomUUID().slice(0, 8)
  const asnPath = '/api/wms/asns'
  const linePath = '/api/wms/receiving-lines'
  const warehousesPath = '/api/wms/warehouses'
  const locationsPath = '/api/wms/locations'
  const entities: Array<{ path: string; id: string }> = []
  const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, tenantId, 'admin', [
    'wms.view', 'wms.manage_warehouses', 'wms.manage_locations', 'wms.manage_asn',
  ])
  let productId: string | null = null

  try {
    productId = await createProductFixture(request, token, { title: `Staging ${suffix}`, sku: `ST-${suffix}` })
    const catalogVariantId = await createVariantFixture(request, token, {
      productId, name: `Staging ${suffix}`, sku: `STV-${suffix}`,
    })
    const createFixture = async (path: string, data: Record<string, unknown>) => {
      const id = await createCrudFixture(request, token, path, { ...scope, ...data })
      entities.push({ path, id })
      return id
    }
    const warehouseId = await createFixture(warehousesPath, {
      name: `Inbound ${suffix}`, code: `IN-${suffix}`, isActive: true,
    })
    const otherWarehouseId = await createFixture(warehousesPath, {
      name: `Other ${suffix}`, code: `OUT-${suffix}`, isActive: true,
    })
    const binId = await createFixture(locationsPath, {
      warehouseId, code: 'BIN', type: 'bin', isActive: true,
    })
    const stagingId = await createFixture(locationsPath, {
      warehouseId, code: 'STAGE', type: 'staging', isActive: false,
    })
    const otherDockId = await createFixture(locationsPath, {
      warehouseId: otherWarehouseId, code: 'DOCK', type: 'dock', isActive: true,
    })
    const line = { catalogVariantId, expectedQty: 1 }
    const header = { ...scope, warehouseId, expectedAt: new Date().toISOString() }
    const rejectedAsn = await apiRequest(request, 'POST', asnPath, {
      token,
      data: { ...header, lines: [line, { ...line, targetStagingLocationId: otherDockId }] },
    })
    const rejectedAsnBody = await readJsonSafe<{ error?: string; fieldErrors?: Record<string, string>; id?: string }>(
      rejectedAsn,
    )
    if (rejectedAsnBody?.id) entities.push({ path: asnPath, id: rejectedAsnBody.id })
    expect(rejectedAsn.status()).toBe(422)
    expect(rejectedAsnBody).toMatchObject({
      error: 'invalid_location',
      fieldErrors: { 'lines.1.targetStagingLocationId': 'invalid_location' },
    })

    const created = await apiRequest(request, 'POST', asnPath, {
      token,
      data: { ...header, lines: [{ ...line, targetStagingLocationId: stagingId }] },
    })
    const body = await readJsonSafe<{ id: string; lineIds: string[] }>(created)
    if (body?.id) entities.push({ path: asnPath, id: body.id })
    expect(created.ok()).toBe(true)
    if (!body?.id || !body.lineIds?.[0]) throw new Error('[internal] Missing ASN fixture identifiers')
    const asnId = body.id
    const lineId = body.lineIds[0]

    const rejectedLine = await apiRequest(request, 'POST', linePath, {
      token,
      data: { ...scope, ...line, asnId, targetStagingLocationId: binId },
    })
    expect(rejectedLine.status()).toBe(422)
    expect(await readJsonSafe(rejectedLine)).toMatchObject({ error: 'invalid_staging_location' })

    const rejectedEdit = await apiRequest(request, 'PUT', linePath, {
      token,
      data: { id: lineId, targetStagingLocationId: otherDockId },
    })
    expect(rejectedEdit.status()).toBe(422)
    expect(await readJsonSafe(rejectedEdit)).toMatchObject({ error: 'invalid_location' })

    const rejectedMove = await apiRequest(request, 'PUT', asnPath, {
      token,
      data: { id: asnId, warehouseId: otherWarehouseId },
    })
    expect(rejectedMove.status()).toBe(422)
    expect((await apiRequest(request, 'PUT', linePath, {
      token, data: { id: lineId, targetStagingLocationId: null },
    })).ok()).toBe(true)
    expect((await apiRequest(request, 'PUT', asnPath, {
      token, data: { id: asnId, warehouseId: otherWarehouseId },
    })).ok()).toBe(true)
    expect((await apiRequest(request, 'PUT', linePath, {
      token, data: { id: lineId, targetStagingLocationId: otherDockId },
    })).ok()).toBe(true)
  } finally {
    for (const { path, id } of entities.reverse()) {
      await deleteGeneralEntityIfExists(request, token, path, id)
    }
    await deleteCatalogProductIfExists(request, token, productId)
    await restoreAdminAcl()
  }
})
