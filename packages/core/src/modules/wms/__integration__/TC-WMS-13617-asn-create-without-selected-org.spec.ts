import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { expectOperation, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'audit_logs', 'directory', 'auth'],
}

type AsnCreateResponse = { id?: string; lineIds?: string[]; error?: string }
type AsnListResponse = {
  items?: Array<{
    id?: string
    organization_id?: string | null
    reference_number?: string | null
  }>
}
type ReceivingLineListResponse = {
  items?: Array<{
    id?: string
    asn_id?: string | null
    catalog_variant_id?: string | null
  }>
}
type AuditActionsResponse = {
  items?: Array<{
    id?: string
    resourceId?: string | null
    snapshotAfter?: Record<string, unknown> | null
  }>
}

test('TC-WMS-13617 creates an ASN without a selected organization and under __all__, records snapshotAfter for undo, and refuses unauthorized organizations', async ({
  request,
}) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(superadminToken)
  expectId(tenantId, 'Superadmin token must carry a tenantId')

  const suffix = randomUUID().slice(0, 8)
  const asnPath = '/api/wms/asns'
  const linePath = '/api/wms/receiving-lines'
  const warehousesPath = '/api/wms/warehouses'

  let secondOrgId: string | null = null
  let warehouseId: string | null = null
  let productId: string | null = null
  let restrictedActor: ScopedActor | null = null
  const createdAsnIds: string[] = []

  try {
    // Guarantee at least two organizations in the tenant so superadmin has no implicit single-org selection.
    secondOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA WMS 13617 Org ${suffix}`,
      tenantId,
    })

    const productResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
      token: superadminToken,
      selectedOrgId: secondOrgId,
      data: {
        title: `ASN 13617 Product ${suffix}`,
        sku: `ASN13617-${suffix}`,
        description:
          'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.',
      },
    })
    expect(productResponse.status(), 'Product fixture create should succeed').toBe(201)
    productId = expectId((await readJsonSafe<{ id?: string }>(productResponse))?.id, 'Missing product fixture id')

    const variantResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/variants', {
      token: superadminToken,
      selectedOrgId: secondOrgId,
      data: {
        productId,
        name: `ASN 13617 Variant ${suffix}`,
        sku: `ASN13617V-${suffix}`,
        isDefault: true,
        isActive: true,
      },
    })
    expect(variantResponse.status(), 'Variant fixture create should succeed').toBe(201)
    const catalogVariantId = expectId(
      (await readJsonSafe<{ id?: string }>(variantResponse))?.id,
      'Missing variant fixture id',
    )

    const warehouseResponse = await apiRequestWithSelectedOrg(request, 'POST', warehousesPath, {
      token: superadminToken,
      selectedOrgId: secondOrgId,
      data: {
        tenantId,
        organizationId: secondOrgId,
        name: `ASN 13617 Warehouse ${suffix}`,
        code: `WH13617-${suffix}`,
        isActive: true,
      },
    })
    expect(warehouseResponse.status(), 'Warehouse fixture create should succeed').toBe(201)
    warehouseId = expectId((await readJsonSafe<{ id?: string }>(warehouseResponse))?.id, 'Missing warehouse fixture id')

    const buildPayload = (referenceNumber: string) => ({
      tenantId,
      organizationId: secondOrgId,
      warehouseId,
      expectedAt: new Date().toISOString(),
      referenceNumber,
      lines: [{ catalogVariantId, expectedQty: 3 }],
    })

    const verifyCreatedAndUndo = async (
      label: string,
      referenceNumber: string,
      responseStatus: number,
      responseBody: AsnCreateResponse | null,
      operation: ReturnType<typeof expectOperation> | null,
    ) => {
      expect(responseStatus, `${label}: POST /api/wms/asns should return 201`).toBe(201)
      const asnId = expectId(responseBody?.id, `${label}: missing ASN id`)
      createdAsnIds.push(asnId)
      expect(responseBody?.lineIds?.length, `${label}: expected one created receiving line`).toBe(1)

      const listRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${asnPath}?search=${encodeURIComponent(referenceNumber)}`,
        { token: superadminToken, selectedOrgId: secondOrgId! },
      )
      expect(listRes.ok(), `${label}: ASN list lookup should succeed`).toBe(true)
      const listBody = await readJsonSafe<AsnListResponse>(listRes)
      const matchingAsns = (listBody?.items ?? []).filter((item) => item.reference_number === referenceNumber)
      expect(matchingAsns, `${label}: should persist exactly one ASN`).toHaveLength(1)
      expect(matchingAsns[0]?.id).toBe(asnId)
      expect(matchingAsns[0]?.organization_id).toBe(secondOrgId)

      const linesRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${linePath}?asnId=${encodeURIComponent(asnId)}`,
        { token: superadminToken, selectedOrgId: secondOrgId! },
      )
      expect(linesRes.ok(), `${label}: receiving lines lookup should succeed`).toBe(true)
      const linesBody = await readJsonSafe<ReceivingLineListResponse>(linesRes)
      expect(linesBody?.items ?? [], `${label}: should persist exactly one receiving line`).toHaveLength(1)
      expect(linesBody?.items?.[0]?.catalog_variant_id).toBe(catalogVariantId)

      const auditRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceKind=wms.asn&resourceId=${encodeURIComponent(asnId)}&organizationId=${encodeURIComponent(secondOrgId!)}&undoableOnly=true`,
        { token: superadminToken, selectedOrgId: secondOrgId! },
      )
      expect(auditRes.ok(), `${label}: audit log lookup should succeed`).toBe(true)
      const auditBody = await readJsonSafe<AuditActionsResponse>(auditRes)
      const createLog = (auditBody?.items ?? []).find((entry) => entry.resourceId === asnId)
      expect(createLog?.snapshotAfter, `${label}: audit log entry must include snapshotAfter`).toMatchObject({
        id: asnId,
        organizationId: secondOrgId,
        tenantId,
        warehouseId,
        referenceNumber,
      })

      if (!undoTestsDisabled() && operation) {
        const undoRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
          token: superadminToken,
          selectedOrgId: secondOrgId!,
          data: { undoToken: operation.undoToken },
        })
        const undoBody = await readJsonSafe<{ ok?: boolean }>(undoRes)
        expect(undoRes.ok(), `${label}: undo should succeed (status ${undoRes.status()}, body ${JSON.stringify(undoBody)})`).toBe(true)
        expect(undoBody?.ok, `${label}: undo response should report ok=true`).toBe(true)

        const afterUndoRes = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `${asnPath}?ids=${encodeURIComponent(asnId)}`,
          { token: superadminToken, selectedOrgId: secondOrgId! },
        )
        expect(afterUndoRes.ok()).toBe(true)
        const afterUndoBody = await readJsonSafe<AsnListResponse>(afterUndoRes)
        expect(afterUndoBody?.items ?? [], `${label}: undone ASN should no longer appear in active list`).toHaveLength(0)
      }
    }

    // 1. No om_selected_org cookie (credential-isolated context so no cookie jar entry leaks in).
    const noCookieRef = `TC13617-NO-COOKIE-${suffix}`
    const noCookieResult = await withCredentialIsolatedRequest(async (isolated) => {
      const response = await apiRequest(isolated, 'POST', asnPath, {
        token: superadminToken,
        data: buildPayload(noCookieRef),
      })
      const body = await readJsonSafe<AsnCreateResponse>(response)
      const operation = response.status() === 201 && !undoTestsDisabled()
        ? expectOperation(response, 'ASN create without om_selected_org cookie')
        : null
      return { status: response.status(), body, operation }
    })
    await verifyCreatedAndUndo(
      'no om_selected_org cookie',
      noCookieRef,
      noCookieResult.status,
      noCookieResult.body,
      noCookieResult.operation,
    )

    // 2. Explicit om_selected_org=__all__ cookie.
    const allOrgsRef = `TC13617-ALL-ORGS-${suffix}`
    const allOrgsResponse = await apiRequest(request, 'POST', asnPath, {
      token: superadminToken,
      headers: { Cookie: 'om_selected_org=__all__' },
      data: buildPayload(allOrgsRef),
    })
    const allOrgsBody = await readJsonSafe<AsnCreateResponse>(allOrgsResponse)
    const allOrgsOperation = allOrgsResponse.status() === 201 && !undoTestsDisabled()
      ? expectOperation(allOrgsResponse, 'ASN create with om_selected_org=__all__')
      : null
    await verifyCreatedAndUndo(
      'om_selected_org=__all__',
      allOrgsRef,
      allOrgsResponse.status(),
      allOrgsBody,
      allOrgsOperation,
    )

    // 3. A user who cannot access secondOrgId must still be refused with nothing saved.
    restrictedActor = await createMinimalRoleUser(request, {
      features: ['wms.view', 'wms.manage_asn'],
      label: `wms13617-${suffix}`,
      organizations: 'home',
    })
    const forbiddenRef = `TC13617-FORBIDDEN-${suffix}`
    const forbiddenResponse = await apiRequest(request, 'POST', asnPath, {
      token: restrictedActor.token,
      headers: { Cookie: 'om_selected_org=__all__' },
      data: buildPayload(forbiddenRef),
    })
    const forbiddenBody = await readJsonSafe<AsnCreateResponse>(forbiddenResponse)
    if (forbiddenBody?.id) createdAsnIds.push(forbiddenBody.id)
    expect(forbiddenResponse.status(), 'Unauthorized organization must be refused with 403').toBe(403)

    const verifyNothingSaved = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `${asnPath}?search=${encodeURIComponent(forbiddenRef)}`,
      { token: superadminToken, selectedOrgId: secondOrgId },
    )
    expect(verifyNothingSaved.ok()).toBe(true)
    const verifyNothingSavedBody = await readJsonSafe<AsnListResponse>(verifyNothingSaved)
    expect(verifyNothingSavedBody?.items ?? [], 'Refused ASN must not be persisted').toHaveLength(0)
  } finally {
    if (secondOrgId) {
      for (const id of createdAsnIds.reverse()) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `${asnPath}?id=${encodeURIComponent(id)}`, {
          token: superadminToken,
          selectedOrgId: secondOrgId,
        }).catch(() => undefined)
      }
      if (warehouseId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `${warehousesPath}?id=${encodeURIComponent(warehouseId)}`, {
          token: superadminToken,
          selectedOrgId: secondOrgId,
        }).catch(() => undefined)
      }
      if (productId) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `/api/catalog/products?id=${encodeURIComponent(productId)}`,
          { token: superadminToken, selectedOrgId: secondOrgId },
        ).catch(() => undefined)
      }
    }
    if (restrictedActor) {
      await restrictedActor.cleanup()
    }
    await deleteOrganizationIfExists(request, superadminToken, secondOrgId)
  }
})
