import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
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
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchMovements,
  postAction,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'api_keys'],
}

type MovementResult = { ok?: boolean; movementId?: string }
type AsnCreateResponse = { id?: string; lineIds?: string[] }
type AsnReceiveResponse = { ok?: boolean; movementIds?: string[]; putawayTaskIds?: string[] }

function resolveBaseUrl(): string {
  return process.env.BASE_URL?.trim() || 'http://localhost:3000'
}

async function postJson(
  send: (path: string, data: Record<string, unknown>) => Promise<APIResponse>,
  path: string,
  data: Record<string, unknown>,
  label: string,
): Promise<Record<string, unknown>> {
  const response = await send(path, data)
  expect(response.status(), `${label} (${path}) should succeed`).toBe(200)
  return ((await readJsonSafe<Record<string, unknown>>(response)) ?? {}) as Record<string, unknown>
}

/**
 * TC-WMS-13187: Inventory write routes stamp the authenticated actor on the movement ledger.
 *
 * Verifies end-to-end against real HTTP routes, auth middleware, RBAC, command bus, and
 * PostgreSQL `wms_inventory_movements` that:
 * 1. Authenticated staff writes across all seven inventory-write routes persist the staff
 *    user's UUID as `performed_by`, ignoring a spoofed `performedBy` UUID in the body.
 * 2. Authenticated API-key writes across all seven inventory-write routes persist the API
 *    key's UUID as `performed_by`, ignoring a spoofed staff UUID in the body.
 * 3. Unauthorized (`wms.view`-only) callers are rejected with 403 on all seven routes and
 *    leave the movement ledger completely unchanged.
 */
test.describe('TC-WMS-13187: WMS inventory write audit actor attribution', () => {
  test('stamps authenticated staff and API-key actors on the movement ledger and leaves ledger unchanged on denied writes', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const stagingCode = `ACT-STG-${suffix}`
    const binACode = `ACT-BINA-${suffix}`
    const binBCode = `ACT-BINB-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.manage_asn',
      'wms.manage_putaway',
      'wms.receive_inventory',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let binAId: string | null = null
    let binBId: string | null = null
    let profileId: string | null = null
    let staffActor: ScopedActor | null = null
    let viewOnlyActor: ScopedActor | null = null
    let apiKeyRoleId: string | null = null
    let apiKeyId: string | null = null
    let apiKeyContext: APIRequestContext | null = null
    const createdAsnIds: string[] = []
    const createdPutawayTaskIds: string[] = []

    const createTwoLineAsn = async (variantId: string, label: string) => {
      const response = await apiRequest(request, 'POST', '/api/wms/asns', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN-ACT-${label}-${suffix}`,
          lines: [
            { catalogVariantId: variantId, expectedQty: 4 },
            { catalogVariantId: variantId, expectedQty: 4 },
          ],
        },
      })
      expect(response.ok(), `POST /api/wms/asns (${label}) failed: ${response.status()}`).toBeTruthy()
      const created = await readJsonSafe<AsnCreateResponse>(response)
      const asnId = expectId(created?.id, `Missing ASN id (${label})`)
      const line1Id = expectId(created?.lineIds?.[0], `Missing ASN line 1 id (${label})`)
      const line2Id = expectId(created?.lineIds?.[1], `Missing ASN line 2 id (${label})`)
      createdAsnIds.push(asnId)
      return { asnId, line1Id, line2Id }
    }

    const exerciseAllSevenRoutes = async (
      send: (path: string, data: Record<string, unknown>) => Promise<APIResponse>,
      variantId: string,
      spoofedPerformedBy: string,
      label: string,
    ): Promise<string[]> => {
      const { asnId, line1Id, line2Id } = await createTwoLineAsn(variantId, label)
      const movementIds: string[] = []

      // 1. POST /api/wms/inventory/receive
      const received = (await postJson(
        send,
        '/api/wms/inventory/receive',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId: binAId,
          catalogVariantId: variantId,
          quantity: 5,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: spoofedPerformedBy,
        },
        `${label} inventory/receive`,
      )) as MovementResult
      movementIds.push(expectId(received.movementId, `${label} receive movementId`))

      // 2. POST /api/wms/inventory/adjust
      const adjusted = (await postJson(
        send,
        '/api/wms/inventory/adjust',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId: binAId,
          catalogVariantId: variantId,
          delta: 2,
          reason: `Audit actor adjust (${label})`,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: spoofedPerformedBy,
        },
        `${label} inventory/adjust`,
      )) as MovementResult
      movementIds.push(expectId(adjusted.movementId, `${label} adjust movementId`))

      // 3. POST /api/wms/inventory/move
      const moved = (await postJson(
        send,
        '/api/wms/inventory/move',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          fromLocationId: binAId,
          toLocationId: binBId,
          catalogVariantId: variantId,
          quantity: 1,
          reason: `Audit actor move (${label})`,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: spoofedPerformedBy,
        },
        `${label} inventory/move`,
      )) as MovementResult
      movementIds.push(expectId(moved.movementId, `${label} move movementId`))

      // 4. POST /api/wms/asns/:id/receive
      const asnReceived = (await postJson(
        send,
        `/api/wms/asns/${asnId}/receive`,
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          lineId: line1Id,
          receivedQty: 2,
          targetReceivedQty: 2,
          targetStagingLocationId: stagingId,
          qcStatus: 'passed',
          performedBy: spoofedPerformedBy,
        },
        `${label} asns/:id/receive`,
      )) as AsnReceiveResponse
      movementIds.push(expectId(asnReceived.movementIds?.[0], `${label} asn receive movementId`))
      const putawayTask1Id = expectId(asnReceived.putawayTaskIds?.[0], `${label} asn receive putawayTaskId`)
      createdPutawayTaskIds.push(putawayTask1Id)

      // 5. POST /api/wms/putaway-tasks/:id/complete
      const putawayDone = (await postJson(
        send,
        `/api/wms/putaway-tasks/${putawayTask1Id}/complete`,
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          confirmedQuantity: 2,
          targetLocationId: binAId,
          performedBy: spoofedPerformedBy,
        },
        `${label} putaway-tasks/:id/complete`,
      )) as MovementResult
      movementIds.push(expectId(putawayDone.movementId, `${label} putaway complete movementId`))

      // 6. POST /api/wms/scan/receive
      const scanReceived = (await postJson(
        send,
        '/api/wms/scan/receive',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          asnId,
          lineId: line2Id,
          locationCode: stagingCode,
          receivedQty: 2,
          targetReceivedQty: 2,
          qcStatus: 'passed',
          performedBy: spoofedPerformedBy,
        },
        `${label} scan/receive`,
      )) as AsnReceiveResponse
      movementIds.push(expectId(scanReceived.movementIds?.[0], `${label} scan receive movementId`))
      const putawayTask2Id = expectId(scanReceived.putawayTaskIds?.[0], `${label} scan receive putawayTaskId`)
      createdPutawayTaskIds.push(putawayTask2Id)

      // 7. POST /api/wms/scan/putaway
      const scanPutawayDone = (await postJson(
        send,
        '/api/wms/scan/putaway',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          taskId: putawayTask2Id,
          targetLocationCode: binBCode,
          confirmedQuantity: 2,
          performedBy: spoofedPerformedBy,
        },
        `${label} scan/putaway`,
      )) as MovementResult
      movementIds.push(expectId(scanPutawayDone.movementId, `${label} scan putaway movementId`))

      return movementIds
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-13187 Actor ${suffix}`,
        sku: `TCW13187-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-13187 Variant ${suffix}`,
        sku: `TCW13187-V-${suffix}`,
        isDefault: true,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-13187 WH ${suffix}`,
        code: `ACTWH${suffix}`,
        city: 'Warsaw',
        country: 'PL',
        timezone: 'UTC',
        isActive: true,
      })

      stagingId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: stagingCode,
        type: 'staging',
        capacityUnits: 500,
        isActive: true,
      })

      binAId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: binACode,
        type: 'bin',
        capacityUnits: 500,
        isActive: true,
      })

      binBId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: binBCode,
        type: 'bin',
        capacityUnits: 500,
        isActive: true,
      })

      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })

      const writeFeatures = [
        'wms.view',
        'wms.receive_inventory',
        'wms.adjust_inventory',
        'wms.manage_putaway',
      ]

      // Create dedicated staff user and view-only user
      staffActor = await createMinimalRoleUser(request, {
        label: `wms-actor-staff-${suffix}`,
        features: writeFeatures,
      })
      viewOnlyActor = await createMinimalRoleUser(request, {
        label: `wms-actor-view-${suffix}`,
        features: ['wms.view'],
      })

      // 1. Staff writes across all 7 routes with a spoofed performedBy UUID
      const spoofedStaffTarget = randomUUID()
      const staffMovementIds = await exerciseAllSevenRoutes(
        (path, data) => apiRequest(request, 'POST', path, { token: staffActor!.token, data }),
        variantId,
        spoofedStaffTarget,
        'staff',
      )

      // 2. API-key writes across all 7 routes with performedBy spoofing staffActor.userId
      apiKeyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-wms-actor-apikey-role-${suffix}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: apiKeyRoleId,
        features: writeFeatures,
        organizations: [scope.organizationId],
      })
      const keyCreateRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: superadminToken,
        data: {
          name: `qa-wms-actor-key-${suffix}`,
          roles: [apiKeyRoleId],
          organizationId: scope.organizationId,
        },
      })
      expect(keyCreateRes.status(), 'POST /api/api_keys/keys should return 201').toBe(201)
      const keyBody = await readJsonSafe<{ id?: string; secret?: string }>(keyCreateRes)
      apiKeyId = expectId(keyBody?.id, 'API key create response missing id')
      const apiKeySecret = expectId(keyBody?.secret, 'API key create response missing secret')

      // Use a fresh cookie-free request context so no staff auth_token cookie leaks into API-key calls.
      apiKeyContext = await playwrightRequest.newContext({
        baseURL: resolveBaseUrl(),
        extraHTTPHeaders: {
          'x-api-key': apiKeySecret,
          'content-type': 'application/json',
        },
      })
      const apiKeyMovementIds = await exerciseAllSevenRoutes(
        (path, data) => retryApiKeyVerification(() => apiKeyContext!.post(path, { data })),
        variantId,
        staffActor.userId,
        'api-key',
      )

      // Verify all 14 persisted ledger movements carry the real authenticated actor
      const movementsBeforeDenied = await fetchMovements(request, adminToken, {
        warehouseId,
        catalogVariantId: variantId,
      })
      const movementById = new Map(
        movementsBeforeDenied
          .filter((row): row is typeof row & { id: string } => typeof row.id === 'string')
          .map((row) => [row.id, row]),
      )

      for (const movementId of staffMovementIds) {
        const row = movementById.get(movementId)
        expect(row, `Expected staff movement ${movementId} in ledger`).toBeTruthy()
        expect(row?.performed_by).toBe(staffActor.userId)
        expect(row?.performed_by).not.toBe(spoofedStaffTarget)
      }

      for (const movementId of apiKeyMovementIds) {
        const row = movementById.get(movementId)
        expect(row, `Expected API-key movement ${movementId} in ledger`).toBeTruthy()
        expect(row?.performed_by).toBe(apiKeyId)
        expect(row?.performed_by).not.toBe(staffActor.userId)
      }

      // 3. Denied writes by view-only user must return 403 and leave the ledger unchanged
      const deniedAsn = await createTwoLineAsn(variantId, 'denied')
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId: stagingId,
        catalogVariantId: variantId,
        quantity: 1,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      const openPutawayTaskId = await createCrudFixture(request, adminToken, '/api/wms/putaway-tasks', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        sourceLocationId: stagingId,
        catalogVariantId: variantId,
        quantity: 1,
      })
      createdPutawayTaskIds.push(openPutawayTaskId)

      const movementsAtDeniedBaseline = await fetchMovements(request, adminToken, {
        warehouseId,
        catalogVariantId: variantId,
      })
      const ledgerIdsBeforeDenied = new Set(
        movementsAtDeniedBaseline
          .map((row) => row.id)
          .filter((id): id is string => typeof id === 'string'),
      )
      const deniedRequests: Array<{ label: string; path: string; data: Record<string, unknown> }> = [
        {
          label: 'denied inventory/receive',
          path: '/api/wms/inventory/receive',
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            locationId: binAId,
            catalogVariantId: variantId,
            quantity: 1,
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: staffActor.userId,
          },
        },
        {
          label: 'denied inventory/adjust',
          path: '/api/wms/inventory/adjust',
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            locationId: binAId,
            catalogVariantId: variantId,
            delta: 1,
            reason: 'Unauthorized adjust',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: staffActor.userId,
          },
        },
        {
          label: 'denied inventory/move',
          path: '/api/wms/inventory/move',
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            fromLocationId: binAId,
            toLocationId: binBId,
            catalogVariantId: variantId,
            quantity: 1,
            reason: 'Unauthorized move',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: staffActor.userId,
          },
        },
        {
          label: 'denied asns/:id/receive',
          path: `/api/wms/asns/${deniedAsn.asnId}/receive`,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            lineId: deniedAsn.line1Id,
            receivedQty: 1,
            targetReceivedQty: 1,
            targetStagingLocationId: stagingId,
            qcStatus: 'passed',
            performedBy: staffActor.userId,
          },
        },
        {
          label: 'denied putaway-tasks/:id/complete',
          path: `/api/wms/putaway-tasks/${openPutawayTaskId}/complete`,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            confirmedQuantity: 1,
            targetLocationId: binAId,
            performedBy: staffActor.userId,
          },
        },
        {
          label: 'denied scan/receive',
          path: '/api/wms/scan/receive',
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            asnId: deniedAsn.asnId,
            lineId: deniedAsn.line2Id,
            locationCode: stagingCode,
            receivedQty: 1,
            targetReceivedQty: 1,
            qcStatus: 'passed',
            performedBy: staffActor.userId,
          },
        },
        {
          label: 'denied scan/putaway',
          path: '/api/wms/scan/putaway',
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            taskId: openPutawayTaskId,
            targetLocationCode: binACode,
            confirmedQuantity: 1,
            performedBy: staffActor.userId,
          },
        },
      ]

      for (const deniedCase of deniedRequests) {
        const res = await apiRequest(request, 'POST', deniedCase.path, {
          token: viewOnlyActor.token,
          data: deniedCase.data,
        })
        expect(res.status(), `${deniedCase.label} should be rejected with 403`).toBe(403)
      }

      const movementsAfterDenied = await fetchMovements(request, adminToken, {
        warehouseId,
        catalogVariantId: variantId,
      })
      const ledgerIdsAfterDenied = new Set(
        movementsAfterDenied
          .map((row) => row.id)
          .filter((id): id is string => typeof id === 'string'),
      )
      expect(ledgerIdsAfterDenied.size).toBe(ledgerIdsBeforeDenied.size)
      expect([...ledgerIdsAfterDenied].sort()).toEqual([...ledgerIdsBeforeDenied].sort())
    } finally {
      if (apiKeyContext) await apiKeyContext.dispose().catch(() => undefined)
      if (apiKeyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(apiKeyId)}`, {
          token: superadminToken,
        }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, superadminToken, apiKeyRoleId)
      if (viewOnlyActor) await viewOnlyActor.cleanup()
      if (staffActor) await staffActor.cleanup()
      for (const taskId of createdPutawayTaskIds) {
        await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${taskId}/cancel`, {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
          },
        }).catch(() => undefined)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/putaway-tasks', taskId)
      }
      for (const asnId of createdAsnIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/asns', asnId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binBId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binAId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
