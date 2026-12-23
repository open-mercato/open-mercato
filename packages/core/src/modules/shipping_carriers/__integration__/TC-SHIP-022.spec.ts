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
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteUserAclInDb } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteCarrierShipmentInDb, insertCarrierShipmentInDb } from './helpers/db'

type SummaryListResponse = {
  items: Array<{
    id: string
    orderId: string
    providerKey: string
    carrierShipmentId: string
    trackingNumber: string
    status: string
    createdAt: string
    updatedAt: string
  }>
  total: number
  page: number
  pageSize: number
  totalPages: number
}

test.describe('TC-SHIP-022: Scoped GET /api/shipping-carriers/shipments summaries', () => {
  test('enforces auth, RBAC, query validation, organization/deletion scoping, and deterministic pagination', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    if (!tenantId || !organizationId) throw new Error('[internal] Admin token missing tenant or organization scope')

    const superadminToken = await getAuthToken(request, 'superadmin')
    const orderId = randomUUID()
    const otherOrderId = randomUUID()
    const stamp = Date.now()
    const password = 'QaSecret123!'

    const createdShipmentIds: string[] = []
    let foreignOrgId: string | null = null
    let deniedRoleId: string | null = null
    let deniedUserId: string | null = null
    let manageOnlyRoleId: string | null = null
    let manageOnlyUserId: string | null = null

    try {
      foreignOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-SHIP-022 Foreign ${stamp}`,
        tenantId,
      })

      const olderId = randomUUID()
      const middleId = randomUUID()
      const newestId = randomUUID()
      const deletedId = randomUUID()
      const otherOrderShipmentId = randomUUID()
      const foreignOrgShipmentId = randomUUID()
      createdShipmentIds.push(olderId, middleId, newestId, deletedId, otherOrderShipmentId, foreignOrgShipmentId)

      await insertCarrierShipmentInDb({
        id: olderId,
        orderId,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-old-${stamp}`,
        trackingNumber: `TRK-OLD-${stamp}`,
        unifiedStatus: 'cancelled',
        organizationId,
        tenantId,
        createdAt: new Date('2026-11-01T10:00:00.000Z'),
      })
      await insertCarrierShipmentInDb({
        id: middleId,
        orderId,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-mid-${stamp}`,
        trackingNumber: `TRK-MID-${stamp}`,
        unifiedStatus: 'in_transit',
        organizationId,
        tenantId,
        createdAt: new Date('2026-11-02T10:00:00.000Z'),
      })
      await insertCarrierShipmentInDb({
        id: newestId,
        orderId,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-new-${stamp}`,
        trackingNumber: `TRK-NEW-${stamp}`,
        unifiedStatus: 'label_created',
        organizationId,
        tenantId,
        createdAt: new Date('2026-11-03T10:00:00.000Z'),
      })
      await insertCarrierShipmentInDb({
        id: deletedId,
        orderId,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-del-${stamp}`,
        trackingNumber: `TRK-DEL-${stamp}`,
        unifiedStatus: 'delivered',
        organizationId,
        tenantId,
        createdAt: new Date('2026-11-04T10:00:00.000Z'),
        deletedAt: new Date('2026-11-04T11:00:00.000Z'),
      })
      await insertCarrierShipmentInDb({
        id: otherOrderShipmentId,
        orderId: otherOrderId,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-other-${stamp}`,
        trackingNumber: `TRK-OTHER-${stamp}`,
        unifiedStatus: 'label_created',
        organizationId,
        tenantId,
      })
      await insertCarrierShipmentInDb({
        id: foreignOrgShipmentId,
        orderId,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-foreign-${stamp}`,
        trackingNumber: `TRK-FOREIGN-${stamp}`,
        unifiedStatus: 'label_created',
        organizationId: foreignOrgId,
        tenantId,
      })

      // Invalid queries -> 400
      for (const badQuery of [
        '',
        'orderId=not-a-uuid',
        `orderId=${orderId}&page=0`,
        `orderId=${orderId}&pageSize=101`,
      ]) {
        const res = await apiRequest(request, 'GET', `/api/shipping-carriers/shipments?${badQuery}`, {
          token: adminToken,
        })
        expect(res.status(), `Expected 400 for query "${badQuery}"`).toBe(400)
      }

      // Narrow user without shipping_carriers.view or manage -> 403
      deniedRoleId = await createRoleFixture(request, adminToken, { name: `TC-SHIP-022 Denied ${stamp}` })
      deniedUserId = await createUserFixture(request, adminToken, {
        email: `tc-ship-022-denied-${stamp}@example.com`,
        password,
        organizationId,
        roles: [deniedRoleId],
      })
      await setUserAclVisibility(request, adminToken, {
        userId: deniedUserId,
        features: ['sales.orders.view'],
        organizations: [organizationId],
      })
      const deniedToken = await getAuthToken(request, `tc-ship-022-denied-${stamp}@example.com`, password)
      const deniedRes = await apiRequest(request, 'GET', `/api/shipping-carriers/shipments?orderId=${orderId}`, {
        token: deniedToken,
      })
      expect(deniedRes.status()).toBe(403)

      // Narrow user with only shipping_carriers.manage -> 200
      manageOnlyRoleId = await createRoleFixture(request, adminToken, { name: `TC-SHIP-022 ManageOnly ${stamp}` })
      manageOnlyUserId = await createUserFixture(request, adminToken, {
        email: `tc-ship-022-manage-${stamp}@example.com`,
        password,
        organizationId,
        roles: [manageOnlyRoleId],
      })
      await setUserAclVisibility(request, adminToken, {
        userId: manageOnlyUserId,
        features: ['shipping_carriers.manage'],
        organizations: [organizationId],
      })
      const manageToken = await getAuthToken(request, `tc-ship-022-manage-${stamp}@example.com`, password)

      // Page 1 of size 2: newest, middle (excludes deleted, other order, foreign org; includes cancelled on page 2)
      const page1Res = await apiRequest(
        request,
        'GET',
        `/api/shipping-carriers/shipments?orderId=${orderId}&page=1&pageSize=2&organizationId=${foreignOrgId}`,
        { token: manageToken },
      )
      expect(page1Res.status()).toBe(200)
      const page1 = await readJsonSafe<SummaryListResponse>(page1Res)
      expect(page1?.total).toBe(3)
      expect(page1?.page).toBe(1)
      expect(page1?.pageSize).toBe(2)
      expect(page1?.totalPages).toBe(2)
      expect(page1?.items.map((item) => item.id)).toEqual([newestId, middleId])
      expect(Object.keys(page1!.items[0]).sort()).toEqual([
        'carrierShipmentId',
        'createdAt',
        'id',
        'orderId',
        'providerKey',
        'status',
        'trackingNumber',
        'updatedAt',
      ])

      // Page 2 of size 2: older cancelled shipment still visible
      const page2Res = await apiRequest(
        request,
        'GET',
        `/api/shipping-carriers/shipments?orderId=${orderId}&page=2&pageSize=2`,
        { token: adminToken },
      )
      expect(page2Res.status()).toBe(200)
      const page2 = await readJsonSafe<SummaryListResponse>(page2Res)
      expect(page2?.total).toBe(3)
      expect(page2?.items.map((item) => item.id)).toEqual([olderId])
      expect(page2?.items[0]?.status).toBe('cancelled')
    } finally {
      for (const id of createdShipmentIds) {
        await deleteCarrierShipmentInDb(id).catch(() => undefined)
      }
      if (deniedUserId) await deleteUserAclInDb(deniedUserId).catch(() => undefined)
      if (manageOnlyUserId) await deleteUserAclInDb(manageOnlyUserId).catch(() => undefined)
      await deleteUserIfExists(request, adminToken, deniedUserId)
      await deleteUserIfExists(request, adminToken, manageOnlyUserId)
      await deleteRoleIfExists(request, adminToken, deniedRoleId)
      await deleteRoleIfExists(request, adminToken, manageOnlyRoleId)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrgId)
    }
  })
})
