import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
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
    test.slow()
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

  test('resolves a second authorized organization order under All organizations for a non-superadmin and enforces per-org RBAC', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId: homeOrgId } = getTokenContext(adminToken)
    if (!tenantId || !homeOrgId) throw new Error('[internal] Admin token missing tenant or organization scope')

    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = Date.now()
    const password = 'QaSecret123!'

    let secondOrgId: string | null = null
    let secondOrgOrderId: string | null = null
    let secondOrgShipmentId: string | null = null
    let multiOrgRoleId: string | null = null
    let multiOrgUserId: string | null = null
    let homeOnlyShippingRoleId: string | null = null
    let secondOrgSalesOnlyRoleId: string | null = null
    let splitAccessUserId: string | null = null

    try {
      secondOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-SHIP-022 Second Org ${stamp}`,
        tenantId,
      })

      // Create a real sales order in the second organization
      const createOrderRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        selectedOrgId: secondOrgId,
        data: {
          currencyCode: 'USD',
          lines: [
            {
              currencyCode: 'USD',
              quantity: 1,
              name: `Second-org item ${stamp}`,
              unitPriceNet: 10,
              unitPriceGross: 12,
            },
          ],
        },
      })
      expect(createOrderRes.status(), 'Expected 201 creating order in second organization').toBe(201)
      const createdOrder = await readJsonSafe<{ id?: string; orderId?: string }>(createOrderRes)
      secondOrgOrderId = createdOrder?.id ?? createdOrder?.orderId ?? null
      expect(secondOrgOrderId).toBeTruthy()

      secondOrgShipmentId = randomUUID()
      await insertCarrierShipmentInDb({
        id: secondOrgShipmentId,
        orderId: secondOrgOrderId!,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-org2-${stamp}`,
        trackingNumber: `TRK-ORG2-${stamp}`,
        unifiedStatus: 'label_created',
        organizationId: secondOrgId,
        tenantId,
      })

      // Non-superadmin user with homeOrgId as home org and All-organizations visibility + shipping_carriers.view
      multiOrgRoleId = await createRoleFixture(request, adminToken, { name: `TC-SHIP-022 MultiOrg ${stamp}` })
      await setRoleAclFeatures(request, adminToken, {
        roleId: multiOrgRoleId,
        features: ['sales.orders.view', 'shipping_carriers.view'],
        organizations: null,
      })
      multiOrgUserId = await createUserFixture(request, adminToken, {
        email: `tc-ship-022-multiorg-${stamp}@example.com`,
        password,
        organizationId: homeOrgId,
        roles: [multiOrgRoleId],
      })
      const multiOrgToken = await getAuthToken(request, `tc-ship-022-multiorg-${stamp}@example.com`, password)

      // Confirm Sales can load the second-org order while switcher is set to All organizations
      const orderReadRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/orders?id=${secondOrgOrderId}`,
        { token: multiOrgToken, selectedOrgId: '__all__' },
      )
      expect(orderReadRes.status()).toBe(200)
      const orderReadBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(orderReadRes)
      expect(orderReadBody?.items?.map((item) => item.id)).toContain(secondOrgOrderId)

      // Shipment history MUST resolve the order's second organization instead of falling back to homeOrgId
      const allOrgsShipmentsRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/shipping-carriers/shipments?orderId=${secondOrgOrderId}`,
        { token: multiOrgToken, selectedOrgId: '__all__' },
      )
      expect(allOrgsShipmentsRes.status()).toBe(200)
      const allOrgsShipments = await readJsonSafe<SummaryListResponse>(allOrgsShipmentsRes)
      expect(allOrgsShipments?.total).toBe(1)
      expect(allOrgsShipments?.items.map((item) => item.id)).toEqual([secondOrgShipmentId])
      expect(allOrgsShipments?.items[0]?.trackingNumber).toBe(`TRK-ORG2-${stamp}`)

      // When explicitly narrowed to homeOrgId, the second-org shipment must NOT appear
      const homeOrgShipmentsRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/shipping-carriers/shipments?orderId=${secondOrgOrderId}`,
        { token: multiOrgToken, selectedOrgId: homeOrgId },
      )
      expect(homeOrgShipmentsRes.status()).toBe(200)
      const homeOrgShipments = await readJsonSafe<SummaryListResponse>(homeOrgShipmentsRes)
      expect(homeOrgShipments?.total).toBe(0)
      expect(homeOrgShipments?.items).toEqual([])

      // Non-superadmin user with shipping_carriers.view ONLY in homeOrgId and sales.orders.view across all organizations
      homeOnlyShippingRoleId = await createRoleFixture(request, adminToken, { name: `TC-SHIP-022 HomeShip ${stamp}` })
      await setRoleAclFeatures(request, adminToken, {
        roleId: homeOnlyShippingRoleId,
        features: ['shipping_carriers.view'],
        organizations: [homeOrgId],
      })
      secondOrgSalesOnlyRoleId = await createRoleFixture(request, adminToken, { name: `TC-SHIP-022 AllOrgSalesOnly ${stamp}` })
      await setRoleAclFeatures(request, adminToken, {
        roleId: secondOrgSalesOnlyRoleId,
        features: ['sales.orders.view'],
        organizations: null,
      })
      splitAccessUserId = await createUserFixture(request, adminToken, {
        email: `tc-ship-022-split-${stamp}@example.com`,
        password,
        organizationId: homeOrgId,
        roles: [homeOnlyShippingRoleId, secondOrgSalesOnlyRoleId],
      })
      const splitToken = await getAuthToken(request, `tc-ship-022-split-${stamp}@example.com`, password)

      // Confirm split-access user can load secondOrgOrderId via Sales under All organizations
      const splitOrderReadRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/orders?id=${secondOrgOrderId}`,
        { token: splitToken, selectedOrgId: '__all__' },
      )
      expect(splitOrderReadRes.status()).toBe(200)

      // Must be denied (403) for secondOrgOrderId under All organizations because shipment read is not granted in secondOrgId
      const splitRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/shipping-carriers/shipments?orderId=${secondOrgOrderId}`,
        { token: splitToken, selectedOrgId: '__all__' },
      )
      expect(splitRes.status()).toBe(403)
    } finally {
      if (secondOrgShipmentId) await deleteCarrierShipmentInDb(secondOrgShipmentId).catch(() => undefined)
      if (secondOrgOrderId && secondOrgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(secondOrgOrderId)}`, {
          token: adminToken,
          selectedOrgId: secondOrgId,
        }).catch(() => undefined)
      }
      if (splitAccessUserId) await deleteUserAclInDb(splitAccessUserId).catch(() => undefined)
      if (multiOrgUserId) await deleteUserAclInDb(multiOrgUserId).catch(() => undefined)
      await deleteUserIfExists(request, adminToken, splitAccessUserId)
      await deleteUserIfExists(request, adminToken, multiOrgUserId)
      await deleteRoleIfExists(request, adminToken, homeOnlyShippingRoleId)
      await deleteRoleIfExists(request, adminToken, secondOrgSalesOnlyRoleId)
      await deleteRoleIfExists(request, adminToken, multiOrgRoleId)
      await deleteOrganizationIfExists(request, superadminToken, secondOrgId)
    }
  })
})
