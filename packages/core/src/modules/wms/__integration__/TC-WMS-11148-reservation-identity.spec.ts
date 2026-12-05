import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalancesAtLocation,
  fetchReservations,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type ReserveResponse = {
  reservationId: string
  allocatedBuckets: Array<{ locationId: string; lotId: string | null; quantity: string }>
}

for (const targetField of ['lotId', 'serialNumber'] as const) {
  test(`TC-WMS-11148 reserves and replays each explicit ${targetField} independently`, async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { organizationId, tenantId, userId } = getTokenScope(adminToken)
    const scope = { organizationId, tenantId }
    const suffix = randomUUID().slice(0, 8)
    const sourceId = randomUUID()
    const sku = `TCW11148-V-${suffix}`
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.manage_reservations',
      'wms.receive_inventory',
    ])
    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    const lotIds: string[] = []

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-11148 Product ${suffix}`,
        sku: `TCW11148-P-${suffix}`,
      })
      const catalogVariantId = await createVariantFixture(request, adminToken, {
        productId, name: `TC-WMS-11148 Variant ${suffix}`, sku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scope, name: `TC-WMS-11148 Warehouse ${suffix}`, code: `TCW48${suffix}`, isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scope, warehouseId, code: `BIN-${suffix}`, type: 'bin', isActive: true,
      })
      const targets: string[] = []
      for (const number of [`A-${suffix}`, `B-${suffix}`]) {
        let target = number
        if (targetField === 'lotId') {
          target = await createCrudFixture(request, adminToken, '/api/wms/lots', {
            ...scope, catalogVariantId, sku, lotNumber: number, status: 'available',
          })
          lotIds.push(target)
        }
        targets.push(target)
        await postAction(request, adminToken, '/api/wms/inventory/receive', {
          ...scope, warehouseId, locationId, catalogVariantId,
          [targetField]: target,
          quantity: 1,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: userId,
        })
      }

      const reserve = (target: string) => postAction<ReserveResponse>(
        request, adminToken, '/api/wms/inventory/reserve', {
          ...scope, warehouseId, catalogVariantId, [targetField]: target, quantity: 1, sourceType: 'manual', sourceId,
        },
      )
      const [first, retry] = await Promise.all([reserve(targets[0]), reserve(targets[0])])
      expect(retry).toEqual(first)
      const second = await reserve(targets[1])
      expect(second.reservationId).not.toBe(first.reservationId)
      expect(await reserve(targets[1])).toEqual(second)
      expect([first, second].map(({ allocatedBuckets }) => allocatedBuckets)).toEqual(
        targets.map((target) => [{ locationId, lotId: targetField === 'lotId' ? target : null, quantity: '1' }]),
      )

      const reservations = await fetchReservations(request, adminToken, { warehouseId, sourceId, status: 'active' })
      const targetColumn = targetField === 'lotId' ? 'lot_id' : 'serial_number'
      expect(reservations).toHaveLength(2)
      expect(reservations).toEqual(expect.arrayContaining(
        [first, second].map(({ reservationId }, index) => expect.objectContaining({
          id: reservationId,
          [targetColumn]: targets[index],
        })),
      ))
      const balances = await fetchBalancesAtLocation(request, adminToken, locationId)
      expect(balances.map((balance) => toNumber(balance.quantity_reserved))).toEqual([1, 1])
    } finally {
      try {
        if (warehouseId) {
          const reservations = await fetchReservations(request, adminToken, { warehouseId, sourceId, status: 'active' })
          for (const reservation of reservations) {
            await postAction(request, adminToken, '/api/wms/inventory/release', {
              ...scope, reservationId: reservation.id, reason: 'TC-WMS-11148 cleanup',
            })
          }
        }
        for (const lotId of lotIds) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
        }
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, adminToken, productId)
      } finally {
        await restoreAdminAcl()
      }
    }
  })
}
