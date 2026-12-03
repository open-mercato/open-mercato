import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
import {
  createCrudFixture,
  ensureRoleFeatures,
  postAction,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type OperationalDashboardResponse = {
  kpis?: Array<{ id?: string; count?: number; sparkline?: number[] }>
}

type LotsListResponse = {
  items?: Array<{ id?: string }>
}

async function readExpiringSoonKpi(
  request: APIRequestContext,
  token: string,
  warehouseId: string | null,
): Promise<{ count: number; today: number }> {
  const query = warehouseId ? `?warehouseId=${encodeURIComponent(warehouseId)}` : ''
  const response = await apiRequest(request, 'GET', `/api/wms/dashboard/operational${query}`, { token })
  expect(response.ok(), `Expected 200 from dashboard API, got ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<OperationalDashboardResponse>(response)
  const kpi = body?.kpis?.find((entry) => entry.id === 'expiringSoon')
  const sparkline = kpi?.sparkline ?? []
  return { count: kpi?.count ?? -1, today: sparkline[sparkline.length - 1] ?? -1 }
}

async function readLotIds(request: APIRequestContext, token: string, query: string): Promise<string[]> {
  const response = await apiRequest(request, 'GET', `/api/wms/lots?${query}&page=1&pageSize=25`, { token })
  expect(response.ok(), `Expected 200 from lots API, got ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<LotsListResponse>(response)
  return (body?.items ?? []).map((item) => item.id ?? '').sort((left, right) => left.localeCompare(right))
}

test.describe('TC-WMS-DASHBOARD-003 expiring-soon sparkline and lots list use the KPI definition', () => {
  test('counts and lists only available lots with positive available stock', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let variantId: string | null = null
    const lotIds: string[] = []
    const stockedLotIds: string[] = []

    const adjust = async (lotId: string, delta: number) => {
      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        lotId,
        delta,
        reason: 'TC-WMS-DASHBOARD-003',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
    }

    const createLot = async (label: string, status: 'available' | 'hold', expiresInDays: number) => {
      const expiresAt = new Date()
      expiresAt.setUTCDate(expiresAt.getUTCDate() + expiresInDays)
      const lotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: variantId,
        sku: `TCD3-V-${suffix}`,
        lotNumber: `TCD3-${label}-${suffix}`,
        status,
        expiresAt: expiresAt.toISOString(),
      })
      lotIds.push(lotId)
      return lotId
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-DASHBOARD-003 ${suffix}`,
        sku: `TCD3-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-DASHBOARD-003 Variant ${suffix}`,
        sku: `TCD3-V-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-DASHBOARD-003 Warehouse ${suffix}`,
        code: `TCD3W${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-${suffix}`,
        type: 'bin',
        capacityUnits: 100,
        capacityWeight: 500,
        isActive: true,
      })

      const tenantBefore = await readExpiringSoonKpi(request, adminToken, null)

      const stockedLotId = await createLot('STOCKED', 'available', 3)
      await adjust(stockedLotId, 2)
      stockedLotIds.push(stockedLotId)

      const emptyLotId = await createLot('EMPTY', 'available', 3)

      const drainedLotId = await createLot('DRAINED', 'available', 3)
      await adjust(drainedLotId, 2)
      await adjust(drainedLotId, -2)

      const holdLotId = await createLot('HOLD', 'hold', 3)
      await adjust(holdLotId, 2)
      stockedLotIds.push(holdLotId)

      const pastDueHoldLotId = await createLot('PASTHOLD', 'hold', -3)
      await adjust(pastDueHoldLotId, 2)
      stockedLotIds.push(pastDueHoldLotId)

      const warehouseKpi = await readExpiringSoonKpi(request, adminToken, warehouseId)
      expect(warehouseKpi.count).toBe(1)
      expect(warehouseKpi.today).toBe(warehouseKpi.count)

      const tenantAfter = await readExpiringSoonKpi(request, adminToken, null)
      expect(tenantAfter.today - tenantBefore.today).toBe(tenantAfter.count - tenantBefore.count)
      expect(tenantAfter.today).toBe(tenantAfter.count)

      const search = encodeURIComponent(suffix)
      expect(await readLotIds(request, adminToken, `expiryWindow=expiringSoon&search=${search}`)).toEqual([
        stockedLotId,
      ])
      expect(
        await readLotIds(
          request,
          adminToken,
          `expiryWindow=expiringSoon&warehouseId=${encodeURIComponent(warehouseId)}&search=${search}`,
        ),
      ).toEqual([stockedLotId])
      expect(
        await readLotIds(
          request,
          adminToken,
          `expiryWindow=expiringSoon&ids=${encodeURIComponent([stockedLotId.toUpperCase(), emptyLotId].join(','))}`,
        ),
      ).toEqual([stockedLotId])
      expect(
        await readLotIds(request, adminToken, `expiryWindow=expiringSoon&status=hold&search=${search}`),
      ).toEqual([holdLotId])
      expect(await readLotIds(request, adminToken, `expiryWindow=pastDue&search=${search}`)).toEqual([])
    } finally {
      for (const lotId of stockedLotIds) {
        await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            locationId,
            catalogVariantId: variantId,
            lotId,
            delta: -2,
            reason: 'Test cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          },
        }).catch(() => undefined)
      }
      for (const lotId of lotIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
