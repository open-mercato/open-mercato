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
import { expectOperation, undoByToken, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'
import { createCrudFixture, ensureRoleFeatures } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'audit_logs'],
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
    'wms.view', 'wms.manage_warehouses', 'wms.manage_locations', 'wms.manage_asn', 'audit_logs.view_self', 'audit_logs.undo_self',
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
    const wrongLine = { ...line, targetStagingLocationId: otherDockId }
    const rejectedAsn = await apiRequest(request, 'POST', asnPath, {
      token,
      data: { ...header, lines: [line, wrongLine, wrongLine] },
    })
    const rejectedAsnBody = await readJsonSafe<{ error?: string; fieldErrors?: Record<string, string>; id?: string }>(
      rejectedAsn,
    )
    if (rejectedAsnBody?.id) entities.push({ path: asnPath, id: rejectedAsnBody.id })
    expect(rejectedAsn.status()).toBe(422)
    expect(rejectedAsnBody).toMatchObject({
      error: 'invalid_location',
      fieldErrors: {
        'lines.1.targetStagingLocationId': 'invalid_location',
        'lines.2.targetStagingLocationId': 'invalid_location',
      },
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

    const unknownLocation = await apiRequest(request, 'POST', linePath, {
      token,
      data: { ...scope, ...line, asnId, targetStagingLocationId: randomUUID() },
    })
    expect(unknownLocation.status()).toBe(404)

    const oldLineId = await createFixture(linePath, { ...line, asnId, targetStagingLocationId: stagingId })
    const deletedLine = await apiRequest(request, 'DELETE', `${linePath}?id=${oldLineId}`, { token })
    expect(deletedLine.ok()).toBe(true)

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
    const moved = await apiRequest(request, 'PUT', asnPath, {
      token, data: { id: asnId, warehouseId: otherWarehouseId },
    })
    expect(moved.ok()).toBe(true)
    expect((await apiRequest(request, 'PUT', linePath, {
      token, data: { id: lineId, expectedQty: 3, targetStagingLocationId: otherDockId },
    })).ok()).toBe(true)
    const savedLine = await apiRequest(request, 'GET', `${linePath}?ids=${lineId}`, { token })
    expect(savedLine.ok()).toBe(true)
    const savedLineBody = await readJsonSafe<{
      items: Array<{ expected_qty: string | number; target_staging_location_id: string }>
    }>(savedLine)
    expect(Number(savedLineBody?.items[0]?.expected_qty)).toBe(3)
    expect(savedLineBody?.items[0]?.target_staging_location_id).toBe(otherDockId)

    if (!undoTestsDisabled()) {
      const undoMove = expectOperation(moved, 'ASN warehouse move')
      const undoLineDelete = expectOperation(deletedLine, 'receiving-line deletion')
      for (const operation of [undoMove, undoLineDelete]) {
        const response = await undoByToken(request, token, operation.undoToken)
        expect(response.status()).toBe(422)
        expect(await readJsonSafe(response)).toMatchObject({ error: 'invalid_location' })
      }
    }
  } finally {
    for (const { path, id } of entities.reverse()) {
      await deleteGeneralEntityIfExists(request, token, path, id)
    }
    await deleteCatalogProductIfExists(request, token, productId)
    await restoreAdminAcl()
  }
})
