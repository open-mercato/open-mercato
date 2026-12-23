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

type LotListResponse = {
  items?: Array<{ id?: string; catalog_variant_id?: string | null }>
}

type ConflictBody = {
  code?: string
  error?: string
}

test.describe('TC-WMS-LOT-VARIANT-001: a lot keeps its variant once stock was recorded against it', () => {
  test('refuses to move a used lot to another variant, even after its stock returns to zero, and still moves an unused lot', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.receive_inventory',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let usedLotId: string | null = null
    let unusedLotId: string | null = null
    let stockOnHand = 0
    let variantAId = ''

    const readLotVariant = async (lotId: string) => {
      const response = await apiRequest(request, 'GET', `/api/wms/lots?ids=${lotId}&page=1&pageSize=1`, {
        token: adminToken,
      })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<LotListResponse>(response)
      return body?.items?.find((item) => item.id === lotId)?.catalog_variant_id ?? null
    }

    const adjustUsedLot = (delta: number) =>
      postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantAId,
        lotId: usedLotId,
        delta,
        reason: 'TC-WMS-LOT-VARIANT-001',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

    const expectVariantChangeRefused = async (variantBId: string) => {
      const response = await apiRequest(request, 'PUT', '/api/wms/lots', {
        token: adminToken,
        data: { id: usedLotId, catalogVariantId: variantBId },
      })
      expect(response.status()).toBe(409)
      const body = await readJsonSafe<ConflictBody>(response)
      expect(body?.code).toBe('lot_variant_in_use')
      expect(body?.error).toBeTruthy()
      expect(await readLotVariant(usedLotId as string)).toBe(variantAId)
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-LOT-VARIANT-001 ${suffix}`,
        sku: `TCLV-P-${suffix}`,
      })
      variantAId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOT-VARIANT-001 A ${suffix}`,
        sku: `TCLV-A-${suffix}`,
      })
      const variantBId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOT-VARIANT-001 B ${suffix}`,
        sku: `TCLV-B-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-LOT-VARIANT-001 ${suffix}`,
        code: `TCLV${suffix}`,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      usedLotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: variantAId,
        sku: `TCLV-A-${suffix}`,
        lotNumber: `TCLV-USED-${suffix}`,
        status: 'available',
      })
      unusedLotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: variantAId,
        sku: `TCLV-A-${suffix}`,
        lotNumber: `TCLV-FREE-${suffix}`,
        status: 'available',
      })

      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantAId,
        lotId: usedLotId,
        quantity: 5,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      stockOnHand = 5

      await expectVariantChangeRefused(variantBId)

      await adjustUsedLot(-5)
      stockOnHand = 0

      await expectVariantChangeRefused(variantBId)

      const moved = await apiRequest(request, 'PUT', '/api/wms/lots', {
        token: adminToken,
        data: { id: unusedLotId, catalogVariantId: variantBId },
      })
      expect(moved.status()).toBe(200)
      expect(await readLotVariant(unusedLotId)).toBe(variantBId)
    } finally {
      if (stockOnHand > 0) await adjustUsedLot(-stockOnHand).catch(() => undefined)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', unusedLotId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', usedLotId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
