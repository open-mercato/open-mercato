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
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const RACE_ROUNDS = 4

type ImportValidationResponse = {
  ok?: boolean
  summary?: { errorRows?: number; skipRows?: number; warningRows?: number }
  rows?: Array<{
    rowNumber?: number
    status?: string
    errors?: string[]
    warnings?: string[]
    resolved?: { delta?: number }
  }>
}

test.describe('TC-WMS-LOCATION-INTEGRITY-001: WMS location archive guard, lock ordering, and inactive CSV import validation', () => {
  test('refuses archiving a location with live child locations and allows archiving once children are removed (#11902)', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
    ])

    let warehouseId: string | null = null
    let parentId: string | null = null
    let childId: string | null = null

    try {
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-LOC-CHILD WH ${suffix}`,
        code: `TCLC${suffix}`,
        isActive: true,
      })
      parentId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `RACK-${suffix}`,
        type: 'rack',
        isActive: true,
      })
      childId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        parentId,
        code: `BIN-${suffix}`,
        type: 'bin',
        isActive: true,
      })

      const blockedDelete = await apiRequest(
        request,
        'DELETE',
        `/api/wms/locations?id=${encodeURIComponent(parentId)}`,
        { token: adminToken },
      )
      expect(blockedDelete.status()).toBe(409)
      const blockedBody = await readJsonSafe<{ code?: string }>(blockedDelete)
      expect(blockedBody?.code).toBe('location_has_children')

      const deleteChild = await apiRequest(
        request,
        'DELETE',
        `/api/wms/locations?id=${encodeURIComponent(childId)}`,
        { token: adminToken },
      )
      expect(deleteChild.ok()).toBeTruthy()
      childId = null

      const deleteParent = await apiRequest(
        request,
        'DELETE',
        `/api/wms/locations?id=${encodeURIComponent(parentId)}`,
        { token: adminToken },
      )
      expect(deleteParent.ok()).toBeTruthy()
      parentId = null
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', childId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', parentId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await restoreAcl()
    }
  })

  test('serializes concurrent child creation with parent archive and concurrent move with archive without deadlock (#11902, #11903, #11989)', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
    ])

    let whA: string | null = null
    let whB: string | null = null

    try {
      whA = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-LOC-LOCK A ${suffix}`,
        code: `TCLLA${suffix}`,
        isActive: true,
      })
      whB = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-LOC-LOCK B ${suffix}`,
        code: `TCLLB${suffix}`,
        isActive: true,
      })

      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const parentId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId: whA,
          code: `PAR-${suffix}-${round}`,
          type: 'rack',
          isActive: true,
        })

        let createdChildId: string | null = null
        try {
          const [deleteRes, childRes] = await Promise.all([
            apiRequest(request, 'DELETE', `/api/wms/locations?id=${encodeURIComponent(parentId)}`, {
              token: adminToken,
            }),
            apiRequest(request, 'POST', '/api/wms/locations', {
              token: adminToken,
              data: {
                organizationId: scope.organizationId,
                tenantId: scope.tenantId,
                warehouseId: whA,
                parentId,
                code: `CHD-${suffix}-${round}`,
                type: 'bin',
                isActive: true,
              },
            }),
          ])

          const archiveWon = deleteRes.status() === 200
          const childWon = childRes.status() === 201
          expect(
            archiveWon !== childWon,
            `round ${round}: parent archive (${deleteRes.status()}) and child create (${childRes.status()}) must not both win or both fail`,
          ).toBe(true)

          if (childWon) {
            const childBody = await readJsonSafe<{ id?: string }>(childRes)
            createdChildId = childBody?.id ?? null
            const deleteBody = await readJsonSafe<{ code?: string }>(deleteRes)
            expect(deleteRes.status()).toBe(409)
            expect(deleteBody?.code).toBe('location_has_children')
          } else {
            expect(childRes.status()).toBe(404)
          }
        } finally {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', createdChildId)
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', parentId)
        }

        // Concurrent move and archive must serialize without PostgreSQL deadlock (no 500).
        const locId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId: whB,
          code: `MV-${suffix}-${round}`,
          type: 'bin',
          isActive: true,
        })
        try {
          const [moveRes, deleteRes] = await Promise.all([
            apiRequest(request, 'PUT', '/api/wms/locations', {
              token: adminToken,
              data: { id: locId, warehouseId: whA },
            }),
            apiRequest(request, 'DELETE', `/api/wms/locations?id=${encodeURIComponent(locId)}`, {
              token: adminToken,
            }),
          ])

          expect(moveRes.status(), `round ${round}: move must not deadlock/500`).toBeLessThan(500)
          expect(deleteRes.status(), `round ${round}: delete must not deadlock/500`).toBeLessThan(500)
          expect([200, 404, 409]).toContain(moveRes.status())
          expect([200, 404, 409]).toContain(deleteRes.status())
        } finally {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locId)
        }
      }
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', whA)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', whB)
      await restoreAcl()
    }
  })

  test('flags CSV import rows that add stock to an inactive location while allowing zero-delta and reconcile reductions (#12067)', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.adjust_inventory',
      'wms.import',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let inactiveLocationId: string | null = null
    const warehouseCode = `TCIMPW${suffix}`
    const inactiveCode = `INACT-${suffix}`
    const sku = `TCIMP-INACT-${suffix}`

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-IMPORT-INACT ${suffix}`,
        sku: `TCIMP-INACT-P-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-IMPORT-INACT Variant ${suffix}`,
        sku,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-IMPORT-INACT WH ${suffix}`,
        code: warehouseCode,
        isActive: true,
      })
      inactiveLocationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: inactiveCode,
        type: 'bin',
        isActive: true,
      })

      // Seed stock while active, then deactivate the location to test reconcile up vs down.
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId: inactiveLocationId,
        catalogVariantId: variantId,
        quantity: 10,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      const deactivateRes = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: inactiveLocationId, isActive: false },
      })
      expect(deactivateRes.ok()).toBeTruthy()

      const additivePositive = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          mode: 'additive',
          rows: [
            { warehouseCode, locationCode: inactiveCode, sku, quantity: '5' },
            { warehouseCode, locationCode: inactiveCode, sku, quantity: '0' },
          ],
        },
      })
      expect(additivePositive.ok()).toBeTruthy()
      const additiveBody = await readJsonSafe<ImportValidationResponse>(additivePositive)
      expect(additiveBody?.ok).toBe(false)
      expect(additiveBody?.rows?.[0]?.status).toBe('error')
      expect(additiveBody?.rows?.[0]?.errors).toContain('inactive_location')
      expect(additiveBody?.rows?.[1]?.status).toBe('skip')

      const reconcileRaise = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          mode: 'reconcile',
          rows: [{ warehouseCode, locationCode: inactiveCode, sku, quantity: '15' }],
        },
      })
      expect(reconcileRaise.ok()).toBeTruthy()
      const raiseBody = await readJsonSafe<ImportValidationResponse>(reconcileRaise)
      expect(raiseBody?.ok).toBe(false)
      expect(raiseBody?.rows?.[0]?.status).toBe('error')
      expect(raiseBody?.rows?.[0]?.errors).toContain('inactive_location')

      const reconcileDrain = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          mode: 'reconcile',
          rows: [{ warehouseCode, locationCode: inactiveCode, sku, quantity: '4' }],
        },
      })
      expect(reconcileDrain.ok()).toBeTruthy()
      const drainBody = await readJsonSafe<ImportValidationResponse>(reconcileDrain)
      expect(drainBody?.ok).toBe(true)
      expect(drainBody?.rows?.[0]?.status).toBe('warning')
      expect(drainBody?.rows?.[0]?.resolved?.delta).toBe(-6)

      // Zero out stock before archiving fixtures.
      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId: inactiveLocationId,
        catalogVariantId: variantId,
        delta: -10,
        reason: 'TC-WMS-LOCATION-INTEGRITY cleanup',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', inactiveLocationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAcl()
    }
  })
})
