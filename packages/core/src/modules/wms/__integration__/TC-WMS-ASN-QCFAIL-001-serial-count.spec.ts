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
import { createCrudFixture, ensureRoleFeatures, postAction, toNumber } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type AsnCreateResponse = {
  id?: string
  lineIds?: string[]
}

type ReceivingLineListResponse = {
  items?: Array<{
    id?: string
    received_qty?: string | number | null
    qc_status?: string | null
    serial_numbers?: string[] | null
  }>
}

async function fetchReceivingLine(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  lineId: string,
) {
  const response = await apiRequest(
    request,
    'GET',
    `/api/wms/receiving-lines?ids=${encodeURIComponent(lineId)}&page=1&pageSize=1`,
    { token },
  )
  expect(response.ok(), `Failed GET receiving-lines: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<ReceivingLineListResponse>(response)
  return body?.items?.[0] ?? null
}

test.describe('TC-WMS-ASN-QCFAIL-001: QC-fail receipt serial count', () => {
  test('rejects a QC-fail receipt whose serial count differs from the received quantity', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      ['wms.view', 'wms.manage_warehouses', 'wms.manage_asn', 'wms.receive_inventory'],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let asnId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-ASN-QCFAIL ${suffix}`,
        sku: `QCF-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-ASN-QCFAIL Variant ${suffix}`,
        sku: `QCFV-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-ASN-QCFAIL WH ${suffix}`,
        code: `QCF${suffix}`,
        isActive: true,
      })

      const createResponse = await apiRequest(request, 'POST', '/api/wms/asns', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN-QCF-${suffix}`,
          lines: [{ catalogVariantId: variantId, expectedQty: 2 }],
        },
      })
      expect(createResponse.ok(), `Failed create ASN: ${createResponse.status()}`).toBeTruthy()
      const created = await readJsonSafe<AsnCreateResponse>(createResponse)
      asnId = created?.id ?? null
      const lineId = created?.lineIds?.[0] ?? null
      expect(asnId).toBeTruthy()
      expect(lineId).toBeTruthy()

      const receiveFailed = (serialNumbers: string[]) => ({
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        lineId,
        receivedQty: 2,
        targetReceivedQty: 2,
        qcStatus: 'failed',
        rejectionReason: 'Damaged packaging',
        serialNumbers,
        performedBy: scope.userId,
      })

      const mismatched = await apiRequest(request, 'POST', `/api/wms/asns/${asnId}/receive`, {
        token: adminToken,
        data: receiveFailed([`S1-${suffix}`]),
      })
      expect(mismatched.status()).toBe(422)
      const mismatchedBody = await readJsonSafe<{ error?: string }>(mismatched)
      expect(mismatchedBody?.error).toBe('tracking_required')

      const untouched = await fetchReceivingLine(request, adminToken, lineId!)
      expect(toNumber(untouched?.received_qty)).toBe(0)
      expect(untouched?.qc_status).toBe('pending')
      expect(untouched?.serial_numbers ?? []).toEqual([])

      const matched = await postAction<{ ok?: boolean; movementIds?: string[] }>(
        request,
        adminToken,
        `/api/wms/asns/${asnId}/receive`,
        receiveFailed([`S1-${suffix}`, `S2-${suffix}`]),
      )
      expect(matched.ok).toBe(true)
      expect(matched.movementIds).toEqual([])

      const recorded = await fetchReceivingLine(request, adminToken, lineId!)
      expect(toNumber(recorded?.received_qty)).toBe(2)
      expect(recorded?.qc_status).toBe('failed')
      expect(recorded?.serial_numbers).toEqual([`S1-${suffix}`, `S2-${suffix}`])
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/asns', asnId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
