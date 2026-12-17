import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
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
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalancesAtLocation,
  fetchReservations,
  type InventoryBalanceListResponse,
  type InventoryReservationListResponse,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'auth', 'directory'],
}

type ReserveResponse = {
  reservationId: string
  allocatedBuckets: Array<{ locationId: string; lotId: string | null; quantity: string }>
}

function cleanupAdjustment(performedBy: string) {
  return {
    delta: -1,
    reason: 'TC-WMS-11148 cleanup',
    referenceType: 'manual',
    referenceId: randomUUID(),
    performedBy,
  }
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
      'wms.adjust_inventory',
    ])
    let productId: string | null = null
    let catalogVariantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let warehouseDeleted: boolean | undefined
    const lotIds: string[] = []
    const targets: string[] = []

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-11148 Product ${suffix}`,
        sku: `TCW11148-P-${suffix}`,
      })
      catalogVariantId = await createVariantFixture(request, adminToken, {
        productId, name: `TC-WMS-11148 Variant ${suffix}`, sku,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scope, name: `TC-WMS-11148 Warehouse ${suffix}`, code: `TCW48${suffix}`, isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scope, warehouseId, code: `BIN-${suffix}`, type: 'bin', isActive: true,
      })
      for (const number of [`A-${suffix}`, `B-${suffix}`]) {
        let target = number
        if (targetField === 'lotId') {
          target = await createCrudFixture(request, adminToken, '/api/wms/lots', {
            ...scope, catalogVariantId, sku, lotNumber: number, status: 'available',
          })
          lotIds.push(target)
        }
        await postAction(request, adminToken, '/api/wms/inventory/receive', {
          ...scope, warehouseId, locationId, catalogVariantId,
          [targetField]: target,
          quantity: 1,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: userId,
        })
        targets.push(target)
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
          const reservations = await fetchReservations(request, adminToken, {
            warehouseId, sourceId, status: 'active',
          }).catch(() => [])
          for (const reservation of reservations) {
            await postAction(request, adminToken, '/api/wms/inventory/release', {
              ...scope, reservationId: reservation.id, reason: 'TC-WMS-11148 cleanup',
            }).catch(() => undefined)
          }
        }
        for (const target of targets) {
          await postAction(request, adminToken, '/api/wms/inventory/adjust', {
            ...scope, warehouseId, locationId, catalogVariantId, [targetField]: target, ...cleanupAdjustment(userId),
          }).catch(() => undefined)
        }
        for (const lotId of lotIds) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
        }
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
        if (warehouseId) {
          const deletion = await apiRequest(request, 'DELETE', `/api/wms/warehouses?id=${warehouseId}`, {
            token: adminToken,
          }).catch(() => null)
          warehouseDeleted = deletion?.ok()
        }
        await deleteCatalogProductIfExists(request, adminToken, productId)
      } finally {
        await restoreAdminAcl()
      }
    }
    expect(warehouseDeleted).toBe(true)
  })
}

test('TC-WMS-11148 rejects a reservation for a warehouse outside the operation scope', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId: homeOrganizationId, userId } = getTokenScope(superadminToken)
  const suffix = randomUUID().slice(0, 8)
  const sourceId = randomUUID()
  const foreignOrganizationId = await createOrganizationFixture(request, superadminToken, {
    name: `TC-WMS-11148 Foreign Org ${suffix}`, tenantId,
  })
  const homeAuth = { token: superadminToken, selectedOrgId: homeOrganizationId }
  const homeScope = { tenantId, organizationId: homeOrganizationId }
  const scope = { tenantId, organizationId: foreignOrganizationId }
  const foreignRequest = (method: string, path: string, data?: Record<string, unknown>) =>
    apiRequestWithSelectedOrg(request, method, path, { token: superadminToken, selectedOrgId: foreignOrganizationId, data })
  const createForeignFixture = async (path: string, data: Record<string, unknown>) => {
    const response = await foreignRequest('POST', path, { ...scope, ...data })
    await expect(response).toBeOK()
    const body = await readJsonSafe<{ id?: string }>(response)
    return expectId(body?.id, `Missing id in ${path} create response`)
  }
  let productId: string | null = null
  let warehouseId: string | null = null
  let locationId: string | null = null
  let receivedBucket: { warehouseId: string; locationId: string; catalogVariantId: string } | undefined
  let unexpectedReservationId: string | undefined
  let warehouseDeleted: boolean | undefined

  try {
<<<<<<< HEAD
    productId = await createProductFixture(request, adminToken, {
      title: `TC-WMS-11148 Product ${suffix}`, sku: `TCW11148-P-${suffix}`,
    })
    const catalogVariantId = await createVariantFixture(request, adminToken, {
=======
    productId = await createForeignFixture('/api/catalog/products', {
      title: `TC-WMS-11148 Product ${suffix}`,
      sku: `TCW11148-P-${suffix}`,
      description: 'Catalog fixture for the inventory created in the foreign organization.',
    })
    const catalogVariantId = await createForeignFixture('/api/catalog/variants', {
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
      productId, name: `TC-WMS-11148 Variant ${suffix}`, sku: `TCW11148-V-${suffix}`,
      isDefault: false, isActive: true,
    })
    warehouseId = await createForeignFixture('/api/wms/warehouses', {
      name: `TC-WMS-11148 Warehouse ${suffix}`, code: `TCW48${suffix}`, isActive: true,
    })
    locationId = await createForeignFixture('/api/wms/locations', {
      warehouseId, code: `BIN-${suffix}`, type: 'bin', isActive: true,
    })
    const bucket = { warehouseId, locationId, catalogVariantId }
    const receipt = await foreignRequest('POST', '/api/wms/inventory/receive', {
      ...scope, ...bucket, quantity: 1, referenceType: 'manual', referenceId: randomUUID(), performedBy: userId,
    })
    await expect(receipt).toBeOK()
    receivedBucket = bucket

    const reservation = await apiRequestWithSelectedOrg(request, 'POST', '/api/wms/inventory/reserve', {
      ...homeAuth,
      data: { ...homeScope, warehouseId, catalogVariantId, quantity: 1, sourceType: 'manual', sourceId },
    })
    if (reservation.ok()) unexpectedReservationId = (await readJsonSafe<ReserveResponse>(reservation))?.reservationId
    expect(reservation.status()).toBe(404)

    const reservations = await foreignRequest('GET',
      `/api/wms/inventory/reservations?warehouseId=${warehouseId}&sourceId=${sourceId}`,
    )
    await expect(reservations).toBeOK()
    expect((await readJsonSafe<InventoryReservationListResponse>(reservations))?.items).toEqual([])

    const balances = await foreignRequest('GET', `/api/wms/inventory/balances?locationId=${locationId}`)
    await expect(balances).toBeOK()
    const body = await readJsonSafe<InventoryBalanceListResponse>(balances)
    expect(body?.items).toHaveLength(1)
    const balance = body?.items?.[0]
    expect(balance).toMatchObject({ warehouse_id: warehouseId, location_id: locationId, catalog_variant_id: catalogVariantId })
    expect(Number(balance?.quantity_on_hand)).toBe(1)
    expect(Number(balance?.quantity_reserved ?? NaN)).toBe(0)
  } finally {
    if (unexpectedReservationId) {
      await apiRequestWithSelectedOrg(request, 'POST', '/api/wms/inventory/release', {
        ...homeAuth,
        data: { ...homeScope, reservationId: unexpectedReservationId, reason: 'TC-WMS-11148 cleanup' },
      }).catch(() => undefined)
    }
    if (receivedBucket) {
      await foreignRequest('POST', '/api/wms/inventory/adjust', {
        ...scope, ...receivedBucket, ...cleanupAdjustment(userId),
      }).catch(() => undefined)
    }
    if (locationId) await foreignRequest('DELETE', `/api/wms/locations?id=${locationId}`).catch(() => undefined)
    if (warehouseId) {
      const deletion = await foreignRequest('DELETE', `/api/wms/warehouses?id=${warehouseId}`).catch(() => null)
      warehouseDeleted = deletion?.ok()
    }
    await deleteCatalogProductIfExists(request, adminToken, productId)
    await deleteOrganizationIfExists(request, superadminToken, foreignOrganizationId)
  }
  expect(warehouseDeleted).toBe(true)
})
