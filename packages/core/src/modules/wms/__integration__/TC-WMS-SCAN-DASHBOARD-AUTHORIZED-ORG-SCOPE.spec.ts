import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'catalog', 'wms'],
}

const ALL_ORGS = '__all__'

type IsolatedJsonResult<T = Record<string, unknown>> = {
  status: number
  headers: Record<string, string>
  body: T | null
}

async function isolatedApiCall<T = Record<string, unknown>>(
  fn: (isolated: APIRequestContext) => Promise<APIResponse>,
): Promise<IsolatedJsonResult<T>> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await fn(isolated)
    const body = await readJsonSafe<T>(response)
    return {
      status: response.status(),
      headers: response.headers(),
      body,
    }
  })
}

async function createOrgScanDashboardFixtures(
  token: string,
  tenantId: string,
  organizationId: string,
  tag: string,
): Promise<{
  warehouseId: string
  stagingId: string
  stagingCode: string
  binId: string
  binCode: string
  productId: string
  variantId: string
  sku: string
  lotId: string
  lotNumber: string
  asnId: string
  lineId: string
}> {
  const whRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/warehouses', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        name: `WMS Scan Scope WH ${tag}`,
        code: `WS-${tag}`,
        isActive: true,
        timezone: 'UTC',
      },
    }),
  )
  expect(whRes.status, `POST /api/wms/warehouses in ${organizationId}`).toBe(201)
  const warehouseId = expectId(whRes.body?.id, 'Warehouse create should return id')

  const stagingCode = `STG-${tag}`
  const stagingRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/locations', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        warehouseId,
        code: stagingCode,
        type: 'staging',
        isActive: true,
      },
    }),
  )
  expect(stagingRes.status, `POST /api/wms/locations staging in ${organizationId}`).toBe(201)
  const stagingId = expectId(stagingRes.body?.id, 'Staging location create should return id')

  const binCode = `BIN-${tag}`
  const binRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/locations', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        warehouseId,
        code: binCode,
        type: 'bin',
        isActive: true,
      },
    }),
  )
  expect(binRes.status, `POST /api/wms/locations bin in ${organizationId}`).toBe(201)
  const binId = expectId(binRes.body?.id, 'Bin location create should return id')

  const sku = `WS-SKU-${tag}`
  const prodRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/catalog/products', {
      token,
      selectedOrgId: organizationId,
      data: {
        title: `WMS Scan Scope Product ${tag}`,
        sku: `WS-P-${tag}`,
        organizationId,
      },
    }),
  )
  expect(prodRes.status, `POST /api/catalog/products in ${organizationId}`).toBe(201)
  const productId = expectId(prodRes.body?.id, 'Product create should return id')

  const varRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/catalog/variants', {
      token,
      selectedOrgId: organizationId,
      data: {
        productId,
        name: `WMS Scan Scope Variant ${tag}`,
        sku,
        isDefault: true,
        organizationId,
      },
    }),
  )
  expect(varRes.status, `POST /api/catalog/variants in ${organizationId}`).toBe(201)
  const variantId = expectId(varRes.body?.id, 'Variant create should return id')

  const lotNumber = `WS-LOT-${tag}`
  const lotRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/lots', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        catalogVariantId: variantId,
        sku,
        lotNumber,
        status: 'available',
      },
    }),
  )
  expect(lotRes.status, `POST /api/wms/lots in ${organizationId}`).toBe(201)
  const lotId = expectId(lotRes.body?.id, 'Lot create should return id')

  const asnRes = await isolatedApiCall<{ id?: string; lineIds?: string[] }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/asns', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        warehouseId,
        expectedAt: new Date().toISOString(),
        referenceNumber: `ASN-WS-${tag}`,
        lines: [{ catalogVariantId: variantId, expectedQty: 4 }],
      },
    }),
  )
  expect(asnRes.status, `POST /api/wms/asns in ${organizationId}`).toBe(201)
  const asnId = expectId(asnRes.body?.id, 'ASN create should return id')
  const lineId = expectId(asnRes.body?.lineIds?.[0], 'ASN create should return lineId')

  return {
    warehouseId,
    stagingId,
    stagingCode,
    binId,
    binCode,
    productId,
    variantId,
    sku,
    lotId,
    lotNumber,
    asnId,
    lineId,
  }
}

test.describe('TC-WMS-SCAN-DASHBOARD-AUTHORIZED-ORG-SCOPE: WMS scan, operational dashboard, and variant-labels routes enforce authorized org scope', () => {
  test('fails closed on rejected/empty/__all__/home-org fallback and preserves authorized Org B operations across all 6 routes', async ({ request }) => {
    test.setTimeout(120_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(superadminToken)
    const stamp = randomUUID().slice(0, 8)
    const password = `WmsScan!${randomBytes(6).toString('hex')}`

    let orgA: string | null = null
    let orgB: string | null = null
    let orgC: string | null = null
    let scopedRoleId: string | null = null
    let emptyRoleId: string | null = null
    let scopedUserId: string | null = null
    let emptyUserId: string | null = null
    let fixtureA: Awaited<ReturnType<typeof createOrgScanDashboardFixtures>> | null = null
    let fixtureB: Awaited<ReturnType<typeof createOrgScanDashboardFixtures>> | null = null
    const createdPutawayTaskIds: Array<{ orgId: string; id: string }> = []

    try {
      orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-SCAN Org A ${stamp}`,
      })
      orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-SCAN Org B ${stamp}`,
      })
      orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-SCAN Org C ${stamp}`,
      })

      scopedRoleId = await createRoleFixture(request, superadminToken, {
        name: `wms-scan-orgb-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: scopedRoleId,
        features: [
          'wms.view',
          'wms.receive_inventory',
          'wms.manage_putaway',
          'wms.adjust_inventory',
        ],
        organizations: [orgB],
      })

      emptyRoleId = await createRoleFixture(request, superadminToken, {
        name: `wms-scan-empty-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        features: [
          'wms.view',
          'wms.receive_inventory',
          'wms.manage_putaway',
        ],
        organizations: [],
      })

      const scopedEmail = `wms-scan-scoped-${stamp}@example.com`
      scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password,
        organizationId: orgA,
        roles: [scopedRoleId],
      })

      const emptyEmail = `wms-scan-empty-${stamp}@example.com`
      emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyRoleId],
      })

      const scopedToken = await getAuthToken(request, scopedEmail, password)
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      fixtureA = await createOrgScanDashboardFixtures(superadminToken, tenantId, orgA, `A${stamp}`)
      fixtureB = await createOrgScanDashboardFixtures(superadminToken, tenantId, orgB, `B${stamp}`)

      // Seed a putaway task in Org A via superadmin scan/receive so cross-org putaway probes hit a real Org A task id
      const seedOrgAReceive = await isolatedApiCall<{ ok?: boolean; putawayTaskIds?: string[] }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/receive', {
          token: superadminToken,
          selectedOrgId: orgA!,
          data: {
            tenantId,
            organizationId: orgA!,
            asnId: fixtureA!.asnId,
            lineId: fixtureA!.lineId,
            locationCode: fixtureA!.stagingCode,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'passed',
            performedBy: scopedUserId!,
          },
        }),
      )
      expect(seedOrgAReceive.status, 'Seed Org A scan/receive should succeed').toBe(200)
      const orgAPutawayTaskId = expectId(seedOrgAReceive.body?.putawayTaskIds?.[0], 'Org A putaway task id')
      createdPutawayTaskIds.push({ orgId: orgA, id: orgAPutawayTaskId })

      // 1. Operational dashboard GET /api/wms/dashboard/operational
      const dashNoCookie = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'GET', '/api/wms/dashboard/operational', {
          token: scopedToken,
        }),
      )
      expect(dashNoCookie.status).toBe(403)

      const dashRejected = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/wms/dashboard/operational', {
          token: scopedToken,
          selectedOrgId: orgC!,
        }),
      )
      expect(dashRejected.status).toBe(422)
      expect(dashRejected.body?.code).toBe('organization_selection_invalid')
      expect(dashRejected.headers['set-cookie']).toContain('om_selected_org=')
      expect(dashRejected.headers['set-cookie']).toContain('Max-Age=0')

      const dashEmpty = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'GET', '/api/wms/dashboard/operational', {
          token: emptyToken,
        }),
      )
      expect(dashEmpty.status).toBe(403)

      const dashAllOrgs = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/wms/dashboard/operational', {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(dashAllOrgs.status).toBe(400)
      expect(dashAllOrgs.body?.code).toBe('organization_scope_required')

      const dashOrgAWh = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(
          isolated,
          'GET',
          `/api/wms/dashboard/operational?warehouseId=${encodeURIComponent(fixtureA!.warehouseId)}`,
          { token: scopedToken, selectedOrgId: orgB! },
        ),
      )
      expect(dashOrgAWh.status).toBe(404)

      const dashOrgB = await isolatedApiCall<{ warehouseId?: string | null }>((isolated) =>
        apiRequestWithSelectedOrg(
          isolated,
          'GET',
          `/api/wms/dashboard/operational?warehouseId=${encodeURIComponent(fixtureB!.warehouseId)}`,
          { token: scopedToken, selectedOrgId: orgB! },
        ),
      )
      expect(dashOrgB.status).toBe(200)
      expect(dashOrgB.body?.warehouseId).toBe(fixtureB.warehouseId)

      // 2. Catalog variant labels GET /api/wms/catalog-variant-labels
      const labelsNoCookie = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'GET', '/api/wms/catalog-variant-labels', {
          token: scopedToken,
        }),
      )
      expect(labelsNoCookie.status).toBe(403)

      const labelsRejected = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/wms/catalog-variant-labels', {
          token: scopedToken,
          selectedOrgId: orgC!,
        }),
      )
      expect(labelsRejected.status).toBe(422)
      expect(labelsRejected.body?.code).toBe('organization_selection_invalid')
      expect(labelsRejected.headers['set-cookie']).toContain('om_selected_org=')
      expect(labelsRejected.headers['set-cookie']).toContain('Max-Age=0')

      const labelsEmpty = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'GET', '/api/wms/catalog-variant-labels', {
          token: emptyToken,
        }),
      )
      expect(labelsEmpty.status).toBe(403)

      const labelsAllOrgs = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/wms/catalog-variant-labels', {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(labelsAllOrgs.status).toBe(400)
      expect(labelsAllOrgs.body?.code).toBe('organization_scope_required')

      const labelsOrgAProbe = await isolatedApiCall<{ items?: Array<{ id?: string }> }>((isolated) =>
        apiRequestWithSelectedOrg(
          isolated,
          'GET',
          `/api/wms/catalog-variant-labels?id=${encodeURIComponent(fixtureA!.variantId)}`,
          { token: scopedToken, selectedOrgId: orgB! },
        ),
      )
      expect(labelsOrgAProbe.status).toBe(200)
      expect(labelsOrgAProbe.body?.items ?? []).toEqual([])

      const labelsOrgB = await isolatedApiCall<{ items?: Array<{ id?: string; sku?: string }> }>((isolated) =>
        apiRequestWithSelectedOrg(
          isolated,
          'GET',
          `/api/wms/catalog-variant-labels?id=${encodeURIComponent(fixtureB!.variantId)}`,
          { token: scopedToken, selectedOrgId: orgB! },
        ),
      )
      expect(labelsOrgB.status).toBe(200)
      expect(labelsOrgB.body?.items?.map((item) => item.id)).toEqual([fixtureB.variantId])

      // 3. Scan resolve-location POST /api/wms/scan/resolve-location
      const locNoCookie = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'POST', '/api/wms/scan/resolve-location', {
          token: scopedToken,
          data: {
            tenantId,
            organizationId: orgA,
            warehouseId: fixtureA!.warehouseId,
            code: fixtureA!.stagingCode,
          },
        }),
      )
      expect(locNoCookie.status).toBe(403)

      const locRejected = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-location', {
          token: scopedToken,
          selectedOrgId: orgC!,
          data: {
            tenantId,
            organizationId: orgA,
            warehouseId: fixtureB!.warehouseId,
            code: fixtureB!.stagingCode,
          },
        }),
      )
      expect(locRejected.status).toBe(422)
      expect(locRejected.body?.code).toBe('organization_selection_invalid')
      expect(locRejected.headers['set-cookie']).toBeUndefined()

      const locAllOrgs = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-location', {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: {
            tenantId,
            organizationId: orgB,
            warehouseId: fixtureB!.warehouseId,
            code: fixtureB!.stagingCode,
          },
        }),
      )
      expect(locAllOrgs.status).toBe(400)
      expect(locAllOrgs.body?.code).toBe('organization_scope_required')

      const locOrgAProbe = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-location', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            warehouseId: fixtureA!.warehouseId,
            code: fixtureA!.stagingCode,
          },
        }),
      )
      expect(locOrgAProbe.status).toBe(404)

      const locOrgB = await isolatedApiCall<{ ok?: boolean; locationId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-location', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            warehouseId: fixtureB!.warehouseId,
            code: fixtureB!.stagingCode,
          },
        }),
      )
      expect(locOrgB.status).toBe(200)
      expect(locOrgB.body?.locationId).toBe(fixtureB.stagingId)

      // 4. Scan resolve-lot POST /api/wms/scan/resolve-lot
      const lotNoCookie = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'POST', '/api/wms/scan/resolve-lot', {
          token: scopedToken,
          data: {
            tenantId,
            organizationId: orgA,
            catalogVariantId: fixtureA!.variantId,
            lotNumber: fixtureA!.lotNumber,
          },
        }),
      )
      expect(lotNoCookie.status).toBe(403)

      const lotRejected = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-lot', {
          token: scopedToken,
          selectedOrgId: orgC!,
          data: {
            tenantId,
            organizationId: orgA,
            catalogVariantId: fixtureB!.variantId,
            lotNumber: fixtureB!.lotNumber,
          },
        }),
      )
      expect(lotRejected.status).toBe(422)
      expect(lotRejected.body?.code).toBe('organization_selection_invalid')
      expect(lotRejected.headers['set-cookie']).toBeUndefined()

      const lotAllOrgs = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-lot', {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: {
            tenantId,
            organizationId: orgB,
            catalogVariantId: fixtureB!.variantId,
            lotNumber: fixtureB!.lotNumber,
          },
        }),
      )
      expect(lotAllOrgs.status).toBe(400)
      expect(lotAllOrgs.body?.code).toBe('organization_scope_required')

      const lotOrgAProbe = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-lot', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            catalogVariantId: fixtureA!.variantId,
            lotNumber: fixtureA!.lotNumber,
          },
        }),
      )
      expect(lotOrgAProbe.status).toBe(404)

      const lotOrgB = await isolatedApiCall<{ ok?: boolean; lotId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/resolve-lot', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            catalogVariantId: fixtureB!.variantId,
            lotNumber: fixtureB!.lotNumber,
          },
        }),
      )
      expect(lotOrgB.status).toBe(200)
      expect(lotOrgB.body?.lotId).toBe(fixtureB.lotId)

      // 5. Scan receive POST /api/wms/scan/receive
      const receiveNoCookie = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'POST', '/api/wms/scan/receive', {
          token: scopedToken,
          data: {
            tenantId,
            organizationId: orgA,
            asnId: fixtureA!.asnId,
            lineId: fixtureA!.lineId,
            locationCode: fixtureA!.stagingCode,
            receivedQty: 1,
            targetReceivedQty: 3,
            qcStatus: 'passed',
            performedBy: scopedUserId,
          },
        }),
      )
      expect(receiveNoCookie.status).toBe(403)

      const receiveRejected = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/receive', {
          token: scopedToken,
          selectedOrgId: orgC!,
          data: {
            tenantId,
            organizationId: orgA,
            asnId: fixtureB!.asnId,
            lineId: fixtureB!.lineId,
            locationCode: fixtureB!.stagingCode,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'passed',
            performedBy: scopedUserId,
          },
        }),
      )
      expect(receiveRejected.status).toBe(422)
      expect(receiveRejected.body?.code).toBe('organization_selection_invalid')
      expect(receiveRejected.headers['set-cookie']).toBeUndefined()

      const receiveAllOrgs = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/receive', {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: {
            tenantId,
            organizationId: orgB,
            asnId: fixtureB!.asnId,
            lineId: fixtureB!.lineId,
            locationCode: fixtureB!.stagingCode,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'passed',
            performedBy: scopedUserId,
          },
        }),
      )
      expect(receiveAllOrgs.status).toBe(400)
      expect(receiveAllOrgs.body?.code).toBe('organization_scope_required')

      const receiveOrgAProbe = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/receive', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            asnId: fixtureA!.asnId,
            lineId: fixtureA!.lineId,
            locationCode: fixtureA!.stagingCode,
            receivedQty: 1,
            targetReceivedQty: 3,
            qcStatus: 'passed',
            performedBy: scopedUserId,
          },
        }),
      )
      expect(receiveOrgAProbe.status).toBe(404)

      const receiveOrgB = await isolatedApiCall<{ ok?: boolean; putawayTaskIds?: string[] }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/receive', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            asnId: fixtureB!.asnId,
            lineId: fixtureB!.lineId,
            locationCode: fixtureB!.stagingCode,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'passed',
            performedBy: scopedUserId,
          },
        }),
      )
      expect(receiveOrgB.status).toBe(200)
      expect(receiveOrgB.body?.ok).toBe(true)
      const orgBPutawayTaskId = expectId(receiveOrgB.body?.putawayTaskIds?.[0], 'Org B putaway task id')
      createdPutawayTaskIds.push({ orgId: orgB, id: orgBPutawayTaskId })

      // 6. Scan putaway POST /api/wms/scan/putaway
      const putawayNoCookie = await isolatedApiCall((isolated) =>
        apiRequest(isolated, 'POST', '/api/wms/scan/putaway', {
          token: scopedToken,
          data: {
            tenantId,
            organizationId: orgA,
            taskId: orgAPutawayTaskId,
            targetLocationCode: fixtureA!.binCode,
            confirmedQuantity: 2,
            performedBy: scopedUserId,
          },
        }),
      )
      expect(putawayNoCookie.status).toBe(403)

      const putawayRejected = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/putaway', {
          token: scopedToken,
          selectedOrgId: orgC!,
          data: {
            tenantId,
            organizationId: orgA,
            taskId: orgBPutawayTaskId,
            targetLocationCode: fixtureB!.binCode,
            confirmedQuantity: 2,
            performedBy: scopedUserId,
          },
        }),
      )
      expect(putawayRejected.status).toBe(422)
      expect(putawayRejected.body?.code).toBe('organization_selection_invalid')
      expect(putawayRejected.headers['set-cookie']).toBeUndefined()

      const putawayAllOrgs = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/putaway', {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: {
            tenantId,
            organizationId: orgB,
            taskId: orgBPutawayTaskId,
            targetLocationCode: fixtureB!.binCode,
            confirmedQuantity: 2,
            performedBy: scopedUserId,
          },
        }),
      )
      expect(putawayAllOrgs.status).toBe(400)
      expect(putawayAllOrgs.body?.code).toBe('organization_scope_required')

      const putawayOrgAProbe = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/putaway', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            taskId: orgAPutawayTaskId,
            targetLocationCode: fixtureA!.binCode,
            confirmedQuantity: 2,
            performedBy: scopedUserId,
          },
        }),
      )
      expect(putawayOrgAProbe.status).toBe(404)

      const putawayOrgB = await isolatedApiCall<{ ok?: boolean; movementId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/scan/putaway', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            taskId: orgBPutawayTaskId,
            targetLocationCode: fixtureB!.binCode,
            confirmedQuantity: 2,
            performedBy: scopedUserId,
          },
        }),
      )
      expect(putawayOrgB.status).toBe(200)
      expect(putawayOrgB.body?.ok).toBe(true)
      expect(putawayOrgB.body?.movementId).toBeTruthy()
    } finally {
      for (const task of createdPutawayTaskIds) {
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/putaway-tasks?id=${encodeURIComponent(task.id)}`, {
            token: superadminToken,
            selectedOrgId: task.orgId,
          }),
        ).catch(() => {})
      }
      for (const [orgId, fixture] of [
        [orgA, fixtureA],
        [orgB, fixtureB],
      ] as const) {
        if (!orgId || !fixture) continue
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/asns?id=${encodeURIComponent(fixture.asnId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => {})
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/lots?id=${encodeURIComponent(fixture.lotId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => {})
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/locations?id=${encodeURIComponent(fixture.binId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => {})
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/locations?id=${encodeURIComponent(fixture.stagingId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => {})
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/warehouses?id=${encodeURIComponent(fixture.warehouseId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => {})
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(fixture.productId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => {})
      }
      await deleteUserIfExists(request, superadminToken, scopedUserId)
      await deleteUserIfExists(request, superadminToken, emptyUserId)
      await deleteRoleIfExists(request, superadminToken, scopedRoleId)
      await deleteRoleIfExists(request, superadminToken, emptyRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgC)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteOrganizationIfExists(request, superadminToken, orgA)
    }
  })
})
