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
    lot_number?: string | null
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

test.describe('TC-WMS-ASN-LOT-CLEAR-001: receiving with a blank lot number clears the line lot', () => {
  test('clears the stored lot number when a receipt sends lotNumber as an empty string', async ({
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
        title: `TC-WMS-ASN-LOT-CLEAR ${suffix}`,
        sku: `LCL-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-ASN-LOT-CLEAR Variant ${suffix}`,
        sku: `LCLV-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-ASN-LOT-CLEAR WH ${suffix}`,
        code: `LCL${suffix}`,
        isActive: true,
      })

      const createResponse = await apiRequest(request, 'POST', '/api/wms/asns', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN-LCL-${suffix}`,
          lines: [{ catalogVariantId: variantId, expectedQty: 2, lotNumber: `LOT-OLD-${suffix}` }],
        },
      })
      expect(createResponse.ok(), `Failed create ASN: ${createResponse.status()}`).toBeTruthy()
      const created = await readJsonSafe<AsnCreateResponse>(createResponse)
      asnId = created?.id ?? null
      const lineId = created?.lineIds?.[0] ?? null
      expect(asnId).toBeTruthy()
      expect(lineId).toBeTruthy()

      const planned = await fetchReceivingLine(request, adminToken, lineId!)
      expect(planned?.lot_number).toBe(`LOT-OLD-${suffix}`)

      const received = await postAction<{ ok?: boolean }>(
        request,
        adminToken,
        `/api/wms/asns/${asnId}/receive`,
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          lineId,
          receivedQty: 1,
          targetReceivedQty: 1,
          qcStatus: 'failed',
          rejectionReason: 'Damaged packaging',
          lotNumber: '',
          performedBy: scope.userId,
        },
      )
      expect(received.ok).toBe(true)

      const recorded = await fetchReceivingLine(request, adminToken, lineId!)
      expect(toNumber(recorded?.received_qty)).toBe(1)
      expect(recorded?.lot_number ?? null).toBeNull()
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/asns', asnId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
