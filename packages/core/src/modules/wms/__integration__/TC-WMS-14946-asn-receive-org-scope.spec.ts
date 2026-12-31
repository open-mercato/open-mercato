import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { toNumber } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'directory', 'auth'],
}

type AsnCreateResponse = {
  id?: string
  lineIds?: string[]
}

type ReceiveResponse = {
  ok?: boolean
  appliedQty?: number
  receivedQty?: number
  movementIds?: string[]
  putawayTaskIds?: string[]
  error?: string
}

type ReceivingLineListResponse = {
  items?: Array<{
    id?: string
    received_qty?: string | number | null
    qc_status?: string | null
    rejection_reason?: string | null
  }>
}

test.describe('TC-WMS-14946: ASN receive organization scope consistency', () => {
  test('returns 404 for both QC-failed and QC-passed receives targeting another organization ASN, and succeeds when scoped to the ASN organization', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const suffix = randomUUID().slice(0, 8)

    let actor: ScopedActor | null = null
    let restrictedActor: ScopedActor | null = null
    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let asnId: string | null = null

    try {
      actor = await createMinimalRoleUser(request, {
        features: ['wms.view', 'wms.receive_inventory'],
        label: `wms14946-${suffix}`,
        organizations: 'home+other',
      })
      const orgA = actor.homeOrgId
      const orgB = expectId(actor.otherOrgId, 'Multi-org actor must have a sibling organization')
      const tenantId = actor.tenantId

      // Create catalog product + variant in org B.
      const productRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
        token: superadminToken,
        selectedOrgId: orgB,
        data: {
          title: `TC-WMS-14946 Product ${suffix}`,
          sku: `W14946-${suffix}`,
          description:
            'Fixture product for WMS ASN cross-organization receive scope verification in automated tests.',
        },
      })
      expect(productRes.status(), 'Org-B product fixture create should succeed').toBe(201)
      productId = expectId((await readJsonSafe<{ id?: string }>(productRes))?.id, 'Missing product id')

      const variantRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/variants', {
        token: superadminToken,
        selectedOrgId: orgB,
        data: {
          productId,
          name: `TC-WMS-14946 Variant ${suffix}`,
          sku: `W14946V-${suffix}`,
          isDefault: true,
          isActive: true,
        },
      })
      expect(variantRes.status(), 'Org-B variant fixture create should succeed').toBe(201)
      const variantId = expectId((await readJsonSafe<{ id?: string }>(variantRes))?.id, 'Missing variant id')

      // Create warehouse, staging location, and in_transit ASN with 2 lines in org B.
      const whRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/wms/warehouses', {
        token: superadminToken,
        selectedOrgId: orgB,
        data: {
          tenantId,
          organizationId: orgB,
          name: `TC-WMS-14946 WH ${suffix}`,
          code: `W14946-${suffix}`,
          isActive: true,
        },
      })
      expect(whRes.status(), 'Org-B warehouse fixture create should succeed').toBe(201)
      warehouseId = expectId((await readJsonSafe<{ id?: string }>(whRes))?.id, 'Missing warehouse id')

      const locRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/wms/locations', {
        token: superadminToken,
        selectedOrgId: orgB,
        data: {
          tenantId,
          organizationId: orgB,
          warehouseId,
          code: `STG-14946-${suffix}`,
          type: 'staging',
          capacityUnits: 100,
          isActive: true,
        },
      })
      expect(locRes.status(), 'Org-B staging location fixture create should succeed').toBe(201)
      stagingId = expectId((await readJsonSafe<{ id?: string }>(locRes))?.id, 'Missing staging location id')

      const asnRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/wms/asns', {
        token: superadminToken,
        selectedOrgId: orgB,
        data: {
          tenantId,
          organizationId: orgB,
          warehouseId,
          status: 'in_transit',
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN-14946-${suffix}`,
          lines: [
            { catalogVariantId: variantId, expectedQty: 4 },
            { catalogVariantId: variantId, expectedQty: 4 },
          ],
        },
      })
      expect(asnRes.status(), 'Org-B ASN fixture create should succeed').toBe(201)
      const createdAsn = await readJsonSafe<AsnCreateResponse>(asnRes)
      asnId = expectId(createdAsn?.id, 'Missing ASN id')
      const failLineId = expectId(createdAsn?.lineIds?.[0], 'Missing first receiving line id')
      const passLineId = expectId(createdAsn?.lineIds?.[1], 'Missing second receiving line id')

      // 1. Out-of-scope QC-failed receive with org A selected in cookie and body must return 404.
      const crossOrgFailRes = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/wms/asns/${encodeURIComponent(asnId)}/receive`,
        {
          token: actor.token,
          selectedOrgId: orgA,
          data: {
            tenantId,
            organizationId: orgA,
            lineId: failLineId,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'failed',
            rejectionReason: 'Cross-org probe',
            targetStagingLocationId: stagingId,
            performedBy: actor.userId,
          },
        },
      )
      expect(crossOrgFailRes.status(), 'QC-failed receive with wrong org must return 404').toBe(404)
      const crossOrgFailBody = await readJsonSafe<ReceiveResponse>(crossOrgFailRes)

      // 2. Out-of-scope QC-passed receive with org A selected must return the same 404 envelope.
      const crossOrgPassRes = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/wms/asns/${encodeURIComponent(asnId)}/receive`,
        {
          token: actor.token,
          selectedOrgId: orgA,
          data: {
            tenantId,
            organizationId: orgA,
            lineId: passLineId,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'passed',
            targetStagingLocationId: stagingId,
            performedBy: actor.userId,
          },
        },
      )
      expect(crossOrgPassRes.status(), 'QC-passed receive with wrong org must return 404').toBe(404)
      const crossOrgPassBody = await readJsonSafe<ReceiveResponse>(crossOrgPassRes)
      expect(crossOrgFailBody).toEqual(crossOrgPassBody)

      // 3. Verify neither org-B line was modified.
      const linesAfterDeniedRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/wms/receiving-lines?asnId=${encodeURIComponent(asnId)}&page=1&pageSize=10`,
        { token: actor.token, selectedOrgId: orgB },
      )
      expect(linesAfterDeniedRes.ok(), 'Org-B receiving lines read should succeed').toBe(true)
      const linesAfterDenied = (await readJsonSafe<ReceivingLineListResponse>(linesAfterDeniedRes))?.items ?? []
      const failLineBefore = linesAfterDenied.find((row) => row.id === failLineId)
      const passLineBefore = linesAfterDenied.find((row) => row.id === passLineId)
      expect(failLineBefore?.qc_status).toBe('pending')
      expect(toNumber(failLineBefore?.received_qty)).toBe(0)
      expect(passLineBefore?.qc_status).toBe('pending')
      expect(toNumber(passLineBefore?.received_qty)).toBe(0)

      // 4. Restricted actor limited to org A sending org B in body must still get 403.
      restrictedActor = await createMinimalRoleUser(request, {
        features: ['wms.view', 'wms.receive_inventory'],
        label: `wms14946-r-${suffix}`,
        organizations: 'home',
      })
      const restrictedRes = await apiRequest(
        request,
        'POST',
        `/api/wms/asns/${encodeURIComponent(asnId)}/receive`,
        {
          token: restrictedActor.token,
          data: {
            tenantId,
            organizationId: orgB,
            lineId: failLineId,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'failed',
            rejectionReason: 'Unauthorized org probe',
            performedBy: restrictedActor.userId,
          },
        },
      )
      expect(restrictedRes.status(), 'Caller limited to org A naming org B must receive 403').toBe(403)

      // 5. In-scope control: with org B selected, both QC-failed and QC-passed succeed with 200.
      const inScopeFailRes = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/wms/asns/${encodeURIComponent(asnId)}/receive`,
        {
          token: actor.token,
          selectedOrgId: orgB,
          data: {
            tenantId,
            organizationId: orgB,
            lineId: failLineId,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'failed',
            rejectionReason: 'Damaged carton',
            performedBy: actor.userId,
          },
        },
      )
      expect(inScopeFailRes.status(), 'In-scope QC-failed receive must succeed').toBe(200)
      const inScopeFailBody = await readJsonSafe<ReceiveResponse>(inScopeFailRes)
      expect(inScopeFailBody?.ok).toBe(true)
      expect(inScopeFailBody?.appliedQty).toBe(2)

      const inScopePassRes = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/wms/asns/${encodeURIComponent(asnId)}/receive`,
        {
          token: actor.token,
          selectedOrgId: orgB,
          data: {
            tenantId,
            organizationId: orgB,
            lineId: passLineId,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus: 'passed',
            targetStagingLocationId: stagingId,
            performedBy: actor.userId,
          },
        },
      )
      expect(inScopePassRes.status(), 'In-scope QC-passed receive must succeed').toBe(200)
      const inScopePassBody = await readJsonSafe<ReceiveResponse>(inScopePassRes)
      expect(inScopePassBody?.ok).toBe(true)
      expect(inScopePassBody?.appliedQty).toBe(2)
      expect(inScopePassBody?.movementIds?.length ?? 0).toBeGreaterThan(0)
      expect(inScopePassBody?.putawayTaskIds?.length ?? 0).toBeGreaterThan(0)

      const linesAfterAcceptedRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/wms/receiving-lines?asnId=${encodeURIComponent(asnId)}&page=1&pageSize=10`,
        { token: actor.token, selectedOrgId: orgB },
      )
      expect(linesAfterAcceptedRes.ok()).toBe(true)
      const linesAfterAccepted = (await readJsonSafe<ReceivingLineListResponse>(linesAfterAcceptedRes))?.items ?? []
      const failLineAfter = linesAfterAccepted.find((row) => row.id === failLineId)
      const passLineAfter = linesAfterAccepted.find((row) => row.id === passLineId)
      expect(failLineAfter?.qc_status).toBe('failed')
      expect(toNumber(failLineAfter?.received_qty)).toBe(2)
      expect(passLineAfter?.qc_status).toBe('passed')
      expect(toNumber(passLineAfter?.received_qty)).toBe(2)
    } finally {
      const orgB = actor?.otherOrgId ?? null
      if (orgB) {
        if (asnId) {
          await apiRequestWithSelectedOrg(request, 'DELETE', `/api/wms/asns?id=${encodeURIComponent(asnId)}`, {
            token: superadminToken,
            selectedOrgId: orgB,
          }).catch(() => undefined)
        }
        if (stagingId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/wms/locations?id=${encodeURIComponent(stagingId)}`,
            { token: superadminToken, selectedOrgId: orgB },
          ).catch(() => undefined)
        }
        if (warehouseId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/wms/warehouses?id=${encodeURIComponent(warehouseId)}`,
            { token: superadminToken, selectedOrgId: orgB },
          ).catch(() => undefined)
        }
        if (productId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/catalog/products?id=${encodeURIComponent(productId)}`,
            { token: superadminToken, selectedOrgId: orgB },
          ).catch(() => undefined)
        }
      }
      if (restrictedActor) await restrictedActor.cleanup()
      if (actor) await actor.cleanup()
    }
  })
})
