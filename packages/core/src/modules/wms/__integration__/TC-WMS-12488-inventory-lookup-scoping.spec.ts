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
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalance,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'directory'],
}

type ImportValidationResponse = {
  ok?: boolean
  rows?: Array<{
    rowNumber?: number
    status?: string
    errors?: string[]
    resolved?: {
      warehouseId?: string
      locationId?: string
      catalogVariantId?: string
      lotId?: string
      currentOnHand?: number
      delta?: number
    }
  }>
}

type OperationalDashboardResponse = {
  warehouseId?: string | null
  kpis?: Array<{
    id?: string
    count?: number
    sparkline?: number[]
  }>
}

test.describe('TC-WMS-12488: WMS inventory lookup tenant and organization scoping', () => {
  test('isolates import validation, receive lot-number resolution, and dashboard Expiring Soon sparkline across organizations', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const orgAScope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const sharedLotNumber = `LOT-SCOPED-${suffix}`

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
        'wms.import',
      ],
    )

    let orgBId: string | null = null
    let orgBRoleId: string | null = null
    let orgBUserId: string | null = null
    let orgBToken: string | null = null

    let productAId: string | null = null
    let variantAId: string | null = null
    let warehouseAId: string | null = null
    let locationAId: string | null = null
    let lotAId: string | null = null

    let productBId: string | null = null
    let variantBId: string | null = null
    let warehouseBId: string | null = null
    let locationBId: string | null = null
    let lotBId: string | null = null

    try {
      // Set up a second organization within the same tenant
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-WMS-12488 Org B ${suffix}`,
        tenantId: orgAScope.tenantId,
      })
      orgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `TC-WMS-12488 Org B Operator ${suffix}`,
        tenantId: orgAScope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRoleId,
        features: [
          'wms.view',
          'wms.manage_warehouses',
          'wms.manage_locations',
          'wms.manage_inventory',
          'wms.receive_inventory',
          'wms.adjust_inventory',
          'wms.import',
          'catalog.products.view',
          'catalog.products.manage',
          'catalog.variants.view',
          'catalog.variants.manage',
        ],
        organizations: [orgBId],
      })
      const orgBEmail = `tc-wms-12488-${suffix}@example.com`
      const orgBPassword = `Scoped-12488-${randomUUID()}!`
      orgBUserId = await createUserFixture(request, superadminToken, {
        email: orgBEmail,
        password: orgBPassword,
        organizationId: orgBId,
        roles: [orgBRoleId],
      })
      orgBToken = await getAuthToken(request, orgBEmail, orgBPassword)
      const orgBScope = getTokenScope(orgBToken)
      expect(orgBScope.organizationId).toBe(orgBId)

      // Seed Org A warehouse, location, variant, expiring lot, and stock
      const warehouseACode = `TC12488A${suffix}`
      const locationACode = `BINA-${suffix}`
      const skuA = `TC12488-VA-${suffix}`
      productAId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-12488 Org A Product ${suffix}`,
        sku: `TC12488-PA-${suffix}`,
      })
      variantAId = await createVariantFixture(request, adminToken, {
        productId: productAId,
        name: `TC-WMS-12488 Org A Variant ${suffix}`,
        sku: skuA,
      })
      warehouseAId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        name: `TC-WMS-12488 Org A Warehouse ${suffix}`,
        code: warehouseACode,
        city: 'Krakow',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationAId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        code: locationACode,
        type: 'bin',
        isActive: true,
      })
      const expiresSoon = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString()
      lotAId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        catalogVariantId: variantAId,
        sku: skuA,
        lotNumber: sharedLotNumber,
        status: 'available',
        expiresAt: expiresSoon,
      })
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: orgAScope.organizationId,
        tenantId: orgAScope.tenantId,
        warehouseId: warehouseAId,
        locationId: locationAId,
        catalogVariantId: variantAId,
        lotId: lotAId,
        quantity: 10,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: orgAScope.userId,
      })

      // Seed Org B warehouse, location, variant, and receive with the SAME lotNumber
      const warehouseBCode = `TC12488B${suffix}`
      const locationBCode = `BINB-${suffix}`
      const skuB = `TC12488-VB-${suffix}`
      productBId = await createProductFixture(request, orgBToken, {
        title: `TC-WMS-12488 Org B Product ${suffix}`,
        sku: `TC12488-PB-${suffix}`,
      })
      variantBId = await createVariantFixture(request, orgBToken, {
        productId: productBId,
        name: `TC-WMS-12488 Org B Variant ${suffix}`,
        sku: skuB,
      })
      warehouseBId = await createCrudFixture(request, orgBToken, '/api/wms/warehouses', {
        organizationId: orgBScope.organizationId,
        tenantId: orgBScope.tenantId,
        name: `TC-WMS-12488 Org B Warehouse ${suffix}`,
        code: warehouseBCode,
        city: 'Warsaw',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationBId = await createCrudFixture(request, orgBToken, '/api/wms/locations', {
        organizationId: orgBScope.organizationId,
        tenantId: orgBScope.tenantId,
        warehouseId: warehouseBId,
        code: locationBCode,
        type: 'bin',
        isActive: true,
      })
      await postAction(request, orgBToken, '/api/wms/inventory/receive', {
        organizationId: orgBScope.organizationId,
        tenantId: orgBScope.tenantId,
        warehouseId: warehouseBId,
        locationId: locationBId,
        catalogVariantId: variantBId,
        lotNumber: sharedLotNumber,
        quantity: 5,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: orgBScope.userId,
      })

      // 1. Import validation in Org B must reject Org A warehouse (by code and by id),
      //    Org A location (by id), and Org A lot (by id), while resolving Org B's own records.
      const importValidateResponse = await apiRequest(
        request,
        'POST',
        '/api/wms/inventory/import/validate',
        {
          token: orgBToken,
          data: {
            organizationId: orgBScope.organizationId,
            tenantId: orgBScope.tenantId,
            mode: 'reconcile',
            rows: [
              { warehouseCode: warehouseACode, locationCode: locationACode, sku: skuB, quantity: '7' },
              { warehouseId: warehouseAId, locationId: locationAId, sku: skuB, quantity: '7' },
              { warehouseId: warehouseBId, locationId: locationAId, sku: skuB, quantity: '7' },
              { warehouseId: warehouseBId, locationId: locationBId, sku: skuB, lotId: lotAId, quantity: '7' },
              {
                warehouseCode: warehouseBCode,
                locationCode: locationBCode,
                sku: skuB,
                lotNumber: sharedLotNumber,
                quantity: '8',
              },
            ],
          },
        },
      )
      expect(
        importValidateResponse.ok(),
        `Expected 200 from import validate, got ${importValidateResponse.status()}`,
      ).toBeTruthy()
      const importBody = await readJsonSafe<ImportValidationResponse>(importValidateResponse)
      expect(importBody?.ok).toBe(false)
      expect(importBody?.rows?.[0]?.errors).toContain('warehouse_not_found')
      expect(importBody?.rows?.[1]?.errors).toContain('warehouse_not_found')
      expect(importBody?.rows?.[2]?.errors).toContain('location_not_found')
      expect(importBody?.rows?.[3]?.errors).toContain('lot_not_found')

      const validRow = importBody?.rows?.[4]
      expect(validRow?.errors).toEqual([])
      expect(validRow?.resolved?.warehouseId).toBe(warehouseBId)
      expect(validRow?.resolved?.locationId).toBe(locationBId)
      expect(validRow?.resolved?.lotId).toBeTruthy()
      expect(validRow?.resolved?.lotId).not.toBe(lotAId)
      expect(validRow?.resolved?.currentOnHand).toBe(5)
      expect(validRow?.resolved?.delta).toBe(3)
      lotBId = validRow?.resolved?.lotId ?? null

      // Org A's balance remains untouched at 10
      const orgABalance = await fetchBalance(request, adminToken, warehouseAId, variantAId)
      expect(toNumber(orgABalance?.quantity_on_hand)).toBe(10)

      // 2. Warehouse-filtered Operational Dashboard Expiring Soon sparkline stays org-scoped
      const orgADashboardResponse = await apiRequest(
        request,
        'GET',
        `/api/wms/dashboard/operational?warehouseId=${encodeURIComponent(warehouseAId)}`,
        { token: adminToken },
      )
      expect(orgADashboardResponse.ok()).toBeTruthy()
      const orgADashboard = await readJsonSafe<OperationalDashboardResponse>(orgADashboardResponse)
      const orgAExpiring = orgADashboard?.kpis?.find((kpi) => kpi.id === 'expiringSoon')
      expect(orgAExpiring?.count).toBeGreaterThanOrEqual(1)
      expect(Math.max(...(orgAExpiring?.sparkline ?? [0]))).toBeGreaterThanOrEqual(1)

      const crossOrgDashboardResponse = await apiRequest(
        request,
        'GET',
        `/api/wms/dashboard/operational?warehouseId=${encodeURIComponent(warehouseAId)}`,
        { token: orgBToken },
      )
      expect(crossOrgDashboardResponse.status()).toBe(404)

      const orgBDashboardResponse = await apiRequest(
        request,
        'GET',
        `/api/wms/dashboard/operational?warehouseId=${encodeURIComponent(warehouseBId)}`,
        { token: orgBToken },
      )
      expect(orgBDashboardResponse.ok()).toBeTruthy()
      const orgBDashboard = await readJsonSafe<OperationalDashboardResponse>(orgBDashboardResponse)
      const orgBExpiring = orgBDashboard?.kpis?.find((kpi) => kpi.id === 'expiringSoon')
      expect(orgBExpiring?.count).toBe(0)
      expect((orgBExpiring?.sparkline ?? []).every((value) => value === 0)).toBe(true)
    } finally {
      try {
        if (warehouseAId && locationAId && variantAId && lotAId) {
          await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
            token: adminToken,
            data: {
              organizationId: orgAScope.organizationId,
              tenantId: orgAScope.tenantId,
              warehouseId: warehouseAId,
              locationId: locationAId,
              catalogVariantId: variantAId,
              lotId: lotAId,
              delta: -10,
              reason: 'TC-WMS-12488 cleanup',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: orgAScope.userId,
            },
          }).catch(() => undefined)
        }
        if (orgBToken && orgBId && warehouseBId && locationBId && variantBId && lotBId) {
          const orgBScope = getTokenScope(orgBToken)
          await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
            token: orgBToken,
            data: {
              organizationId: orgBScope.organizationId,
              tenantId: orgBScope.tenantId,
              warehouseId: warehouseBId,
              locationId: locationBId,
              catalogVariantId: variantBId,
              lotId: lotBId,
              delta: -5,
              reason: 'TC-WMS-12488 cleanup',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: orgBScope.userId,
            },
          }).catch(() => undefined)
        }
      } finally {
        try {
          if (orgBToken) {
            await deleteGeneralEntityIfExists(request, orgBToken, '/api/wms/lots', lotBId)
            await deleteGeneralEntityIfExists(request, orgBToken, '/api/wms/locations', locationBId)
            await deleteGeneralEntityIfExists(request, orgBToken, '/api/wms/warehouses', warehouseBId)
            await deleteCatalogProductIfExists(request, orgBToken, productBId)
          }
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotAId)
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationAId)
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseAId)
          await deleteCatalogProductIfExists(request, adminToken, productAId)
          await deleteUserIfExists(request, superadminToken, orgBUserId)
          await deleteRoleIfExists(request, superadminToken, orgBRoleId)
          await deleteOrganizationIfExists(request, superadminToken, orgBId)
        } finally {
          await restoreAdminAcl()
        }
      }
    }
  })
})
