import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { createOrganizationInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalancesAtLocation,
  fetchMovements,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'directory'],
}

test.describe('TC-WMS-12644: explicit lot-ID isolation on inventory mutations', () => {
  test('allows owned lot and rejects foreign-organization, foreign-tenant, and deleted lot IDs across receive, adjust, move, and cycle count', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const orgAScope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      orgAScope.tenantId,
      'admin',
      [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.receive_inventory',
        'wms.adjust_inventory',
        'wms.cycle_count',
      ],
    )

    let orgBId: string | null = null
    let orgBRoleId: string | null = null
    let orgBUserId: string | null = null
    let orgBToken: string | null = null

    let productAId: string | null = null
    let variantAId: string | null = null
    let warehouseAId: string | null = null
    let locationA1Id: string | null = null
    let locationA2Id: string | null = null
    let ownLotId: string | null = null
    let deletedLotId: string | null = null

    let productBId: string | null = null
    let variantBId: string | null = null
    let foreignOrgLotId: string | null = null

    let foreignTenantId: string | null = null
    let foreignTenantOrgId: string | null = null
    let foreignTenantLotId: string | null = null

    try {
      // Seed Org A warehouse, two locations, variant, owned lot, and a soft-deleted lot
      const skuA = `TC12644-VA-${suffix}`
      productAId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-12644 Org A Product ${suffix}`,
        sku: `TC12644-PA-${suffix}`,
      })
      variantAId = await createVariantFixture(request, adminToken, {
        productId: productAId,
        name: `TC-WMS-12644 Org A Variant ${suffix}`,
        sku: skuA,
      })
      warehouseAId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        name: `TC-WMS-12644 Org A Warehouse ${suffix}`,
        code: `TC12644A${suffix}`,
        city: 'Krakow',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationA1Id = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        code: `BINA1-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      locationA2Id = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        code: `BINA2-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      ownLotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        catalogVariantId: variantAId,
        sku: skuA,
        lotNumber: `LOT-OWN-${suffix}`,
        status: 'available',
      })
      deletedLotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        catalogVariantId: variantAId,
        sku: skuA,
        lotNumber: `LOT-DEL-${suffix}`,
        status: 'available',
      })
      const deleteLotResp = await apiRequest(
        request,
        'DELETE',
        `/api/wms/lots?id=${encodeURIComponent(deletedLotId)}`,
        { token: adminToken },
      )
      expect(deleteLotResp.ok(), `Failed deleting fixture lot: ${deleteLotResp.status()}`).toBeTruthy()

      // Seed a second organization in the same tenant with its own lot
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-WMS-12644 Org B ${suffix}`,
        tenantId: orgAScope.tenantId,
      })
      orgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `TC-WMS-12644 Org B Operator ${suffix}`,
        tenantId: orgAScope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRoleId,
        features: [
          'wms.view',
          'wms.manage_inventory',
          'catalog.products.view',
          'catalog.products.manage',
          'catalog.variants.view',
          'catalog.variants.manage',
        ],
        organizations: [orgBId],
      })
      const orgBEmail = `tc-wms-12644-${suffix}@example.com`
      const orgBPassword = `Scoped-12644-${randomUUID()}!`
      orgBUserId = await createUserFixture(request, superadminToken, {
        email: orgBEmail,
        password: orgBPassword,
        organizationId: orgBId,
        roles: [orgBRoleId],
      })
      orgBToken = await getAuthToken(request, orgBEmail, orgBPassword)
      const skuB = `TC12644-VB-${suffix}`
      productBId = await createProductFixture(request, orgBToken, {
        title: `TC-WMS-12644 Org B Product ${suffix}`,
        sku: `TC12644-PB-${suffix}`,
      })
      variantBId = await createVariantFixture(request, orgBToken, {
        productId: productBId,
        name: `TC-WMS-12644 Org B Variant ${suffix}`,
        sku: skuB,
      })
      foreignOrgLotId = await createCrudFixture(request, orgBToken, '/api/wms/lots', {
        organizationId: orgBId,
        tenantId: orgAScope.tenantId,
        catalogVariantId: variantBId,
        sku: skuB,
        lotNumber: `LOT-FORG-${suffix}`,
        status: 'available',
      })

      // Seed a foreign-tenant lot directly in PostgreSQL
      foreignTenantId = randomUUID()
      await withClient((client) =>
        client.query(
          'insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())',
          [foreignTenantId, `TC-WMS-12644 Foreign Tenant ${suffix}`],
        ),
      )
      foreignTenantOrgId = await createOrganizationInDb({
        name: `TC-WMS-12644 Foreign Tenant Org ${suffix}`,
        tenantId: foreignTenantId,
      })
      foreignTenantLotId = randomUUID()
      await withClient((client) =>
        client.query(
          `insert into wms_inventory_lots
             (id, organization_id, tenant_id, catalog_variant_id, sku, lot_number, status, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, 'available', now(), now())`,
          [foreignTenantLotId, foreignTenantOrgId, foreignTenantId, variantAId, skuA, `LOT-FTEN-${suffix}`],
        ),
      )

      // 1. Own lot succeeds through receive, adjust, move, and cycle count
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        locationId: locationA1Id,
        catalogVariantId: variantAId,
        lotId: ownLotId,
        quantity: 10,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: orgAScope.userId,
      })
      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        locationId: locationA1Id,
        catalogVariantId: variantAId,
        lotId: ownLotId,
        delta: 2,
        reason: 'Own lot adjust',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: orgAScope.userId,
      })
      await postAction(request, adminToken, '/api/wms/inventory/move', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        fromLocationId: locationA1Id,
        toLocationId: locationA2Id,
        catalogVariantId: variantAId,
        lotId: ownLotId,
        quantity: 3,
        reason: 'Own lot move',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: orgAScope.userId,
      })
      await postAction(request, adminToken, '/api/wms/inventory/cycle-count', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        locationId: locationA1Id,
        catalogVariantId: variantAId,
        lotId: ownLotId,
        countedQuantity: 8,
        autoAdjust: true,
        reason: 'Own lot cycle count',
        referenceId: randomUUID(),
        performedBy: orgAScope.userId,
      })

      const snapshotState = async () => {
        const [loc1Balances, loc2Balances, movements] = await Promise.all([
          fetchBalancesAtLocation(request, adminToken, locationA1Id!),
          fetchBalancesAtLocation(request, adminToken, locationA2Id!),
          fetchMovements(request, adminToken, { warehouseId: warehouseAId!, catalogVariantId: variantAId! }),
        ])
        return {
          loc1Total: loc1Balances.reduce((sum, b) => sum + toNumber(b.quantity_on_hand), 0),
          loc2Total: loc2Balances.reduce((sum, b) => sum + toNumber(b.quantity_on_hand), 0),
          loc1Count: loc1Balances.length,
          loc2Count: loc2Balances.length,
          movementIds: movements.map((m) => m.id).sort(),
        }
      }

      const baseline = await snapshotState()
      expect(baseline.loc1Total).toBe(8)
      expect(baseline.loc2Total).toBe(3)
      expect(baseline.movementIds.length).toBe(4)

      // 2. Rejected lot IDs (foreign org, foreign tenant, soft-deleted) must fail with 404 across all 4 mutations
      const forbiddenLots = [
        { label: 'foreign-organization', lotId: foreignOrgLotId! },
        { label: 'foreign-tenant', lotId: foreignTenantLotId! },
        { label: 'deleted', lotId: deletedLotId! },
      ]

      for (const { label, lotId } of forbiddenLots) {
        const mutations: Array<{ name: string; path: string; data: Record<string, unknown> }> = [
          {
            name: 'receive',
            path: '/api/wms/inventory/receive',
            data: {
              organizationId: orgAScope.organizationId,
              tenantId: orgAScope.tenantId,
              warehouseId: warehouseAId,
              locationId: locationA1Id,
              catalogVariantId: variantAId,
              lotId,
              quantity: 5,
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: orgAScope.userId,
            },
          },
          {
            name: 'adjust',
            path: '/api/wms/inventory/adjust',
            data: {
              organizationId: orgAScope.organizationId,
              tenantId: orgAScope.tenantId,
              warehouseId: warehouseAId,
              locationId: locationA1Id,
              catalogVariantId: variantAId,
              lotId,
              delta: 2,
              reason: `Reject ${label} lot adjust`,
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: orgAScope.userId,
            },
          },
          {
            name: 'move',
            path: '/api/wms/inventory/move',
            data: {
              organizationId: orgAScope.organizationId,
              tenantId: orgAScope.tenantId,
              warehouseId: warehouseAId,
              fromLocationId: locationA1Id,
              toLocationId: locationA2Id,
              catalogVariantId: variantAId,
              lotId,
              quantity: 1,
              reason: `Reject ${label} lot move`,
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: orgAScope.userId,
            },
          },
          {
            name: 'cycle-count',
            path: '/api/wms/inventory/cycle-count',
            data: {
              organizationId: orgAScope.organizationId,
              tenantId: orgAScope.tenantId,
              warehouseId: warehouseAId,
              locationId: locationA1Id,
              catalogVariantId: variantAId,
              lotId,
              countedQuantity: 99,
              autoAdjust: true,
              reason: `Reject ${label} lot cycle count`,
              referenceId: randomUUID(),
              performedBy: orgAScope.userId,
            },
          },
        ]

        for (const mutation of mutations) {
          const resp = await apiRequest(request, 'POST', mutation.path, {
            token: adminToken,
            data: mutation.data,
          })
          expect(
            resp.status(),
            `${mutation.name} must reject ${label} lotId with 404`,
          ).toBe(404)
          expect(await snapshotState()).toEqual(baseline)
        }
      }
    } finally {
      if (warehouseAId && variantAId && ownLotId) {
        for (const locId of [locationA1Id, locationA2Id]) {
          if (!locId) continue
          const balances = await fetchBalancesAtLocation(request, adminToken, locId).catch(() => [])
          const total = balances.reduce((sum, b) => sum + toNumber(b.quantity_on_hand), 0)
          if (total > 0) {
            await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
              token: adminToken,
              data: {
                organizationId: orgAScope.organizationId,
                tenantId: orgAScope.tenantId,
                warehouseId: warehouseAId,
                locationId: locId,
                catalogVariantId: variantAId,
                lotId: ownLotId,
                delta: -total,
                reason: 'Clean up TC-WMS-12644 stock',
                referenceType: 'manual',
                referenceId: randomUUID(),
                performedBy: orgAScope.userId,
              },
            }).catch(() => undefined)
          }
        }
      }
      if (foreignTenantLotId) {
        await withClient((client) =>
          client.query('delete from wms_inventory_lots where id = $1', [foreignTenantLotId]),
        ).catch(() => undefined)
      }
      if (foreignTenantOrgId) {
        await withClient((client) =>
          client.query('delete from organizations where id = $1', [foreignTenantOrgId]),
        ).catch(() => undefined)
      }
      if (foreignTenantId) {
        await withClient((client) =>
          client.query('delete from tenants where id = $1', [foreignTenantId]),
        ).catch(() => undefined)
      }
      if (orgBToken) {
        await deleteGeneralEntityIfExists(request, orgBToken, '/api/wms/lots', foreignOrgLotId)
        await deleteCatalogProductIfExists(request, orgBToken, productBId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', ownLotId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationA2Id)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationA1Id)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseAId)
      await deleteCatalogProductIfExists(request, adminToken, productAId)
      await deleteUserIfExists(request, superadminToken, orgBUserId)
      await deleteRoleIfExists(request, superadminToken, orgBRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await restoreAdminAcl()
    }
  })
})
