import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type ValidationErrorBody = {
  details?: Array<{ path?: Array<string | number>; message?: string }>
}

type ReceivingLineListResponse = {
  items?: Array<{
    received_qty?: string | number | null
    qc_status?: string | null
    rejection_reason?: string | null
  }>
}

async function createFixture(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.ok(), `Failed POST ${path}: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, `Missing id from POST ${path}`)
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

function expectRejectionReasonIssue(body: ValidationErrorBody | null) {
  expect(body?.details ?? []).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: ['rejectionReason'], message: 'rejection_reason_required' }),
    ]),
  )
}

test.describe('TC-WMS-ASN-QCFAIL-002: QC-fail receipt requires a rejection reason', () => {
  test('rejects QC-fail receipts without a reason on the ASN and scan receive routes', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let asnId: string | null = null

    try {
      productId = await createFixture(request, adminToken, '/api/catalog/products', {
        title: `TC-WMS-ASN-QCFAIL-002 ${suffix}`,
        sku: `QCR-${suffix}`,
        description:
          'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.',
      })
      variantId = await createFixture(request, adminToken, '/api/catalog/variants', {
        productId,
        name: `TC-WMS-ASN-QCFAIL-002 Variant ${suffix}`,
        sku: `QCRV-${suffix}`,
        isDefault: false,
        isActive: true,
      })
      warehouseId = await createFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-ASN-QCFAIL-002 WH ${suffix}`,
        code: `QCR${suffix}`,
        isActive: true,
      })

      const createResponse = await apiRequest(request, 'POST', '/api/wms/asns', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN-QCR-${suffix}`,
          lines: [{ catalogVariantId: variantId, expectedQty: 2 }],
        },
      })
      expect(createResponse.ok(), `Failed create ASN: ${createResponse.status()}`).toBeTruthy()
      const created = await readJsonSafe<{ id?: string; lineIds?: string[] }>(createResponse)
      asnId = expectId(created?.id, 'Missing ASN id')
      const lineId = expectId(created?.lineIds?.[0], 'Missing ASN line id')

      const failedReceipt = {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        lineId,
        receivedQty: 2,
        targetReceivedQty: 2,
        qcStatus: 'failed',
        performedBy: scope.userId,
      }

      const missingReason = await apiRequest(request, 'POST', `/api/wms/asns/${asnId}/receive`, {
        token: adminToken,
        data: failedReceipt,
      })
      expect(missingReason.status()).toBe(400)
      expectRejectionReasonIssue(await readJsonSafe<ValidationErrorBody>(missingReason))

      const blankReason = await apiRequest(request, 'POST', `/api/wms/asns/${asnId}/receive`, {
        token: adminToken,
        data: { ...failedReceipt, rejectionReason: '   ' },
      })
      expect(blankReason.status()).toBe(400)
      expectRejectionReasonIssue(await readJsonSafe<ValidationErrorBody>(blankReason))

      const scanMissingReason = await apiRequest(request, 'POST', '/api/wms/scan/receive', {
        token: adminToken,
        data: { ...failedReceipt, asnId, locationCode: `NOLOC-${suffix}` },
      })
      expect(scanMissingReason.status()).toBe(400)
      expectRejectionReasonIssue(await readJsonSafe<ValidationErrorBody>(scanMissingReason))

      const untouched = await fetchReceivingLine(request, adminToken, lineId)
      expect(Number(untouched?.received_qty ?? 0)).toBe(0)
      expect(untouched?.qc_status).toBe('pending')

      const withReason = await apiRequest(request, 'POST', `/api/wms/asns/${asnId}/receive`, {
        token: adminToken,
        data: { ...failedReceipt, rejectionReason: 'Damaged packaging' },
      })
      expect(withReason.ok(), `Failed QC-fail receive: ${withReason.status()}`).toBeTruthy()

      const recorded = await fetchReceivingLine(request, adminToken, lineId)
      expect(Number(recorded?.received_qty ?? 0)).toBe(2)
      expect(recorded?.qc_status).toBe('failed')
      expect(recorded?.rejection_reason).toBe('Damaged packaging')
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/asns', asnId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/variants', variantId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/products', productId)
    }
  })
})
