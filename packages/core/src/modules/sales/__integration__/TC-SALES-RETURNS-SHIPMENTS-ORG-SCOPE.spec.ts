import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['sales'],
}

type ReturnListItem = {
  id: string
  order_id?: string
  total_net_amount?: number
  total_gross_amount?: number
}

type ShipmentListItem = {
  id: string
  order_id?: string
  items?: Array<{ id?: string; orderLineId?: string; orderLineName?: string | null; quantity?: number }>
}

type AddressListItem = {
  id: string
  address_line1?: string
}

async function createOrderWithLineInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  lineName: string,
): Promise<{ orderId: string; orderLineId: string }> {
  const orderResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      currencyCode: 'USD',
      lines: [
        {
          currencyCode: 'USD',
          quantity: 4,
          name: lineName,
          unitPriceNet: 25,
          unitPriceGross: 30,
          taxRate: 20,
        },
      ],
    },
  })
  const orderBody = await readJsonSafe<{ id?: string; orderId?: string; error?: string }>(orderResponse)
  expect(
    orderResponse.status(),
    `POST /api/sales/orders in org ${organizationId} failed: ${orderResponse.status()} ${JSON.stringify(orderBody)}`,
  ).toBe(201)
  const orderId = expectId(orderBody?.id ?? orderBody?.orderId, 'Created order id')

  const linesResponse = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=20`,
    { token, selectedOrgId: organizationId },
  )
  const linesBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(linesResponse)
  expect(linesResponse.status(), `GET /api/sales/order-lines failed: ${linesResponse.status()}`).toBe(200)
  const orderLineId = expectId(linesBody?.items?.[0]?.id, 'Created order line id')

  return { orderId, orderLineId }
}

async function createShipmentInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
  orderLineId: string,
  quantity: number,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/shipments', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      orderId,
      items: [{ orderLineId, quantity }],
    },
  })
  const body = await readJsonSafe<{ id?: string; error?: string }>(response)
  expect(
    response.status(),
    `POST /api/sales/shipments in org ${organizationId} failed: ${response.status()} ${JSON.stringify(body)}`,
  ).toBe(201)
  return expectId(body?.id, 'Created shipment id')
}

async function createReturnInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
  orderLineId: string,
  reason: string,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/returns', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      orderId,
      reason,
      lines: [{ orderLineId, quantity: 1 }],
    },
  })
  const body = await readJsonSafe<{ id?: string; error?: string }>(response)
  expect(
    response.status(),
    `POST /api/sales/returns in org ${organizationId} failed: ${response.status()} ${JSON.stringify(body)}`,
  ).toBe(201)
  return expectId(body?.id, 'Created return id')
}

async function createAddressInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
  addressLine1: string,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/document-addresses', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      documentId: orderId,
      documentKind: 'order',
      addressLine1,
    },
  })
  const body = await readJsonSafe<{ id?: string; error?: string }>(response)
  expect(
    response.status(),
    `POST /api/sales/document-addresses in org ${organizationId} failed: ${response.status()} ${JSON.stringify(body)}`,
  ).toBe(201)
  return expectId(body?.id, 'Created document address id')
}

/**
 * TC-SALES-RETURNS-SHIPMENTS-ORG-SCOPE:
 * Verifies that /api/sales/returns, /api/sales/returns/:id, /api/sales/shipments, and
 * /api/sales/document-addresses enforce authorized organization scope and never fall back
 * to raw home auth.orgId (org A) when sales permissions are granted only in org B.
 */
test.describe('TC-SALES-RETURNS-SHIPMENTS-ORG-SCOPE: sales returns, shipments & document-addresses org scope', () => {
  test('enforces authorized org B scope and blocks home org A fallback across returns, shipments, and document-addresses', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { organizationId: orgA, tenantId } = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const password = `QaPass1!${suffix}`

    let orgB: string | null = null
    let orgC: string | null = null
    let salesOrgBRoleId: string | null = null
    let unrelatedAllRoleId: string | null = null
    let emptyScopeRoleId: string | null = null
    let orgBUserId: string | null = null
    let dualRoleUserId: string | null = null
    let emptyScopeUserId: string | null = null

    let orderAId: string | null = null
    let shipmentAId: string | null = null
    let returnAId: string | null = null
    let addressAId: string | null = null

    let orderBId: string | null = null
    let shipmentBId: string | null = null
    let returnBId: string | null = null
    let addressBId: string | null = null

    try {
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `Sales Scope Org B ${suffix}`,
        tenantId,
      })
      orgC = await createOrganizationFixture(request, superadminToken, {
        name: `Sales Scope Org C ${suffix}`,
        tenantId,
      })

      // Seed Order, Shipment, Return, and Document Address in home org A and authorized org B
      const orderA = await createOrderWithLineInOrg(request, superadminToken, orgA, `OrgA Item ${suffix}`)
      orderAId = orderA.orderId
      shipmentAId = await createShipmentInOrg(request, superadminToken, orgA, orderA.orderId, orderA.orderLineId, 2)
      returnAId = await createReturnInOrg(request, superadminToken, orgA, orderA.orderId, orderA.orderLineId, `OrgA Return ${suffix}`)
      addressAId = await createAddressInOrg(request, superadminToken, orgA, orderA.orderId, `100 Home Org A St ${suffix}`)

      const orderB = await createOrderWithLineInOrg(request, superadminToken, orgB, `OrgB Item ${suffix}`)
      orderBId = orderB.orderId
      shipmentBId = await createShipmentInOrg(request, superadminToken, orgB, orderB.orderId, orderB.orderLineId, 2)
      returnBId = await createReturnInOrg(request, superadminToken, orgB, orderB.orderId, orderB.orderLineId, `OrgB Return ${suffix}`)
      addressBId = await createAddressInOrg(request, superadminToken, orgB, orderB.orderId, `200 Auth Org B Ave ${suffix}`)

      // Role with sales view features strictly scoped to org B
      salesOrgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-scope-b-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesOrgBRoleId,
        features: ['sales.orders.view', 'sales.returns.view'],
        organizations: [orgB],
      })

      // Unrelated role granting non-sales feature across org A and org B
      unrelatedAllRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-scope-unrel-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrelatedAllRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgA, orgB],
      })

      // Role with explicitly empty organizations list (deny-all)
      emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-scope-empty-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['sales.orders.view', 'sales.returns.view'],
        organizations: [],
      })

      // User 1: home org = org A, sales features ONLY in org B
      const orgBEmail = `qa-sales-orgb-${suffix}@acme.com`
      orgBUserId = await createUserFixture(request, superadminToken, {
        email: orgBEmail,
        password,
        organizationId: orgA,
        roles: [salesOrgBRoleId],
        name: `QA Sales OrgB ${suffix}`,
      })
      const orgBToken = await getAuthToken(request, orgBEmail, password)

      // User 2: home org = org A, dual-role (unrelated in org A+B, sales ONLY in org B)
      const dualEmail = `qa-sales-dual-${suffix}@acme.com`
      dualRoleUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgA,
        roles: [unrelatedAllRoleId, salesOrgBRoleId],
        name: `QA Sales Dual ${suffix}`,
      })
      const dualToken = await getAuthToken(request, dualEmail, password)

      // User 3: home org = org A, explicitly empty org scope
      const emptyEmail = `qa-sales-empty-${suffix}@acme.com`
      emptyScopeUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyScopeRoleId],
        name: `QA Sales Empty ${suffix}`,
      })
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      // 1. Authorized org B reads succeed and enrich totals / items / addresses properly
      const returnsListB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/returns?orderId=${encodeURIComponent(orderBId)}&page=1&pageSize=20`,
        { token: orgBToken, selectedOrgId: orgB },
      )
      expect(returnsListB.status(), 'org-B user listing org B returns must succeed').toBe(200)
      const returnsBBody = await readJsonSafe<{ items?: ReturnListItem[] }>(returnsListB)
      const returnBItem = returnsBBody?.items?.find((item) => item.id === returnBId)
      expect(returnBItem, 'org B return must be listed').toBeTruthy()
      expect(returnBItem?.total_net_amount).toBe(-25)
      expect(returnBItem?.total_gross_amount).toBe(-30)

      const returnDetailB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/returns/${encodeURIComponent(returnBId)}`,
        { token: orgBToken, selectedOrgId: orgB },
      )
      expect(returnDetailB.status(), 'org-B user reading org B return detail must succeed').toBe(200)
      const returnDetailBBody = await readJsonSafe<{ return?: { id?: string; totalNetAmount?: number; totalGrossAmount?: number }; lines?: unknown[] }>(returnDetailB)
      expect(returnDetailBBody?.return?.id).toBe(returnBId)
      expect(returnDetailBBody?.return?.totalNetAmount).toBe(-25)
      expect(returnDetailBBody?.return?.totalGrossAmount).toBe(-30)
      expect(returnDetailBBody?.lines).toHaveLength(1)

      const shipmentsListB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/shipments?orderId=${encodeURIComponent(orderBId)}&page=1&pageSize=20`,
        { token: orgBToken, selectedOrgId: orgB },
      )
      expect(shipmentsListB.status(), 'org-B user listing org B shipments must succeed').toBe(200)
      const shipmentsBBody = await readJsonSafe<{ items?: ShipmentListItem[] }>(shipmentsListB)
      const shipmentBItem = shipmentsBBody?.items?.find((item) => item.id === shipmentBId)
      expect(shipmentBItem, 'org B shipment must be listed').toBeTruthy()
      expect(shipmentBItem?.items?.length).toBe(1)

      const addressesListB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderBId)}&page=1&pageSize=20`,
        { token: orgBToken, selectedOrgId: orgB },
      )
      expect(addressesListB.status(), 'org-B user listing org B document addresses without documentKind must succeed').toBe(200)
      const addressesBBody = await readJsonSafe<{ items?: AddressListItem[] }>(addressesListB)
      expect(addressesBBody?.items?.some((item) => item.id === addressBId)).toBe(true)

      // 2. Without cookie (home org A in JWT) or with __all__, org-B-only user MUST NOT read home org A records
      //    and CAN still read authorized org B records (including document-addresses without documentKind).
      const addressesNoCookieB = await apiRequest(
        request,
        'GET',
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderBId)}&page=1&pageSize=20`,
        { token: orgBToken },
      )
      expect(addressesNoCookieB.status(), 'org-B-only user without cookie must resolve org B document addresses').toBe(200)
      expect((await readJsonSafe<{ items?: AddressListItem[] }>(addressesNoCookieB))?.items?.some((item) => item.id === addressBId)).toBe(true)

      const returnsListNoCookieA = await apiRequest(
        request,
        'GET',
        `/api/sales/returns?orderId=${encodeURIComponent(orderAId)}&page=1&pageSize=20`,
        { token: orgBToken },
      )
      expect(returnsListNoCookieA.status()).toBe(200)
      expect((await readJsonSafe<{ items?: ReturnListItem[] }>(returnsListNoCookieA))?.items ?? []).toEqual([])

      const returnDetailNoCookieA = await apiRequest(
        request,
        'GET',
        `/api/sales/returns/${encodeURIComponent(returnAId)}`,
        { token: orgBToken },
      )
      expect(returnDetailNoCookieA.status(), 'org-B-only user must not read home org A return detail').toBe(404)

      const shipmentsListNoCookieA = await apiRequest(
        request,
        'GET',
        `/api/sales/shipments?orderId=${encodeURIComponent(orderAId)}&page=1&pageSize=20`,
        { token: orgBToken },
      )
      expect(shipmentsListNoCookieA.status()).toBe(200)
      expect((await readJsonSafe<{ items?: ShipmentListItem[] }>(shipmentsListNoCookieA))?.items ?? []).toEqual([])

      const addressesNoCookieA = await apiRequest(
        request,
        'GET',
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderAId)}&page=1&pageSize=20`,
        { token: orgBToken },
      )
      expect(
        [200, 403],
        `org-B-only user without cookie must never receive org A document addresses (got ${addressesNoCookieA.status()})`,
      ).toContain(addressesNoCookieA.status())
      if (addressesNoCookieA.status() === 200) {
        expect((await readJsonSafe<{ items?: AddressListItem[] }>(addressesNoCookieA))?.items ?? []).toEqual([])
      }

      // 3. Dual-role user selecting home org A is denied across returns, shipments, and document-addresses
      for (const path of [
        `/api/sales/returns?orderId=${encodeURIComponent(orderAId)}`,
        `/api/sales/returns/${encodeURIComponent(returnAId)}`,
        `/api/sales/shipments?orderId=${encodeURIComponent(orderAId)}`,
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderAId)}&documentKind=order`,
      ]) {
        const res = await apiRequestWithSelectedOrg(request, 'GET', path, {
          token: dualToken,
          selectedOrgId: orgA,
        })
        expect(res.status(), `dual-role user selecting home org A must be denied on ${path}`).toBe(403)
      }

      // 4. Dual-role user with __all__ or without cookie must NOT see home org A records
      for (const selectedOrgId of [undefined, '__all__'] as const) {
        const dualAddressesA = selectedOrgId
          ? await apiRequestWithSelectedOrg(
              request,
              'GET',
              `/api/sales/document-addresses?documentId=${encodeURIComponent(orderAId)}&documentKind=order`,
              { token: dualToken, selectedOrgId },
            )
          : await apiRequest(
              request,
              'GET',
              `/api/sales/document-addresses?documentId=${encodeURIComponent(orderAId)}&documentKind=order`,
              { token: dualToken },
            )
        expect([200, 403]).toContain(dualAddressesA.status())
        if (dualAddressesA.status() === 200) {
          expect((await readJsonSafe<{ items?: AddressListItem[] }>(dualAddressesA))?.items ?? []).toEqual([])
        }

        const dualReturnsA = selectedOrgId
          ? await apiRequestWithSelectedOrg(
              request,
              'GET',
              `/api/sales/returns?orderId=${encodeURIComponent(orderAId)}`,
              { token: dualToken, selectedOrgId },
            )
          : await apiRequest(
              request,
              'GET',
              `/api/sales/returns?orderId=${encodeURIComponent(orderAId)}`,
              { token: dualToken },
            )
        expect([200, 403]).toContain(dualReturnsA.status())
        if (dualReturnsA.status() === 200) {
          expect((await readJsonSafe<{ items?: ReturnListItem[] }>(dualReturnsA))?.items ?? []).toEqual([])
        }

        const dualReturnDetailA = selectedOrgId
          ? await apiRequestWithSelectedOrg(
              request,
              'GET',
              `/api/sales/returns/${encodeURIComponent(returnAId)}`,
              { token: dualToken, selectedOrgId },
            )
          : await apiRequest(
              request,
              'GET',
              `/api/sales/returns/${encodeURIComponent(returnAId)}`,
              { token: dualToken },
            )
        expect([403, 404]).toContain(dualReturnDetailA.status())

        const dualShipmentsA = selectedOrgId
          ? await apiRequestWithSelectedOrg(
              request,
              'GET',
              `/api/sales/shipments?orderId=${encodeURIComponent(orderAId)}`,
              { token: dualToken, selectedOrgId },
            )
          : await apiRequest(
              request,
              'GET',
              `/api/sales/shipments?orderId=${encodeURIComponent(orderAId)}`,
              { token: dualToken },
            )
        expect([200, 403]).toContain(dualShipmentsA.status())
        if (dualShipmentsA.status() === 200) {
          expect((await readJsonSafe<{ items?: ShipmentListItem[] }>(dualShipmentsA))?.items ?? []).toEqual([])
        }
      }

      // 5. Selecting unauthorized org C fails closed (403 or 422 organization_selection_invalid)
      for (const path of [
        `/api/sales/returns?orderId=${encodeURIComponent(orderBId)}`,
        `/api/sales/returns/${encodeURIComponent(returnBId)}`,
        `/api/sales/shipments?orderId=${encodeURIComponent(orderBId)}`,
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderBId)}&documentKind=order`,
      ]) {
        const res = await apiRequestWithSelectedOrg(request, 'GET', path, {
          token: orgBToken,
          selectedOrgId: orgC,
        })
        expect([403, 422], `selecting unauthorized org C must fail closed on ${path}`).toContain(res.status())
      }

      // 6. Explicitly empty org scope fails closed (403 or empty items, never home org A data)
      const emptyReturns = await apiRequest(
        request,
        'GET',
        `/api/sales/returns?orderId=${encodeURIComponent(orderAId)}`,
        { token: emptyToken },
      )
      expect([200, 403]).toContain(emptyReturns.status())
      if (emptyReturns.status() === 200) {
        expect((await readJsonSafe<{ items?: ReturnListItem[] }>(emptyReturns))?.items ?? []).toEqual([])
      }

      const emptyReturnDetail = await apiRequest(
        request,
        'GET',
        `/api/sales/returns/${encodeURIComponent(returnAId)}`,
        { token: emptyToken },
      )
      expect([403, 404]).toContain(emptyReturnDetail.status())

      const emptyShipments = await apiRequest(
        request,
        'GET',
        `/api/sales/shipments?orderId=${encodeURIComponent(orderAId)}`,
        { token: emptyToken },
      )
      expect([200, 403]).toContain(emptyShipments.status())
      if (emptyShipments.status() === 200) {
        expect((await readJsonSafe<{ items?: ShipmentListItem[] }>(emptyShipments))?.items ?? []).toEqual([])
      }

      const emptyAddresses = await apiRequest(
        request,
        'GET',
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderAId)}&documentKind=order`,
        { token: emptyToken },
      )
      expect([200, 403]).toContain(emptyAddresses.status())
      if (emptyAddresses.status() === 200) {
        expect((await readJsonSafe<{ items?: AddressListItem[] }>(emptyAddresses))?.items ?? []).toEqual([])
      }

      // 7. Superadmin under All organizations can still view both org A and org B records
      const superAllReturns = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/returns?orderId=${encodeURIComponent(orderBId)}`,
        { token: superadminToken, selectedOrgId: '__all__' },
      )
      expect(superAllReturns.status(), 'superadmin All organizations returns list must succeed').toBe(200)
      const superReturnB = (await readJsonSafe<{ items?: ReturnListItem[] }>(superAllReturns))?.items?.find(
        (item) => item.id === returnBId,
      )
      expect(superReturnB?.total_net_amount).toBe(-25)
      expect(superReturnB?.total_gross_amount).toBe(-30)

      const superAllReturnDetail = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/returns/${encodeURIComponent(returnBId)}`,
        { token: superadminToken, selectedOrgId: '__all__' },
      )
      expect(superAllReturnDetail.status(), 'superadmin All organizations return detail must succeed').toBe(200)
      expect((await readJsonSafe<{ return?: { id?: string; totalNetAmount?: number } }>(superAllReturnDetail))?.return).toMatchObject({
        id: returnBId,
        totalNetAmount: -25,
      })

      const superAllShipments = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/shipments?orderId=${encodeURIComponent(orderBId)}`,
        { token: superadminToken, selectedOrgId: '__all__' },
      )
      expect(superAllShipments.status(), 'superadmin All organizations shipments list must succeed').toBe(200)
      const superShipmentB = (await readJsonSafe<{ items?: ShipmentListItem[] }>(superAllShipments))?.items?.find(
        (item) => item.id === shipmentBId,
      )
      expect(superShipmentB?.items?.length).toBe(1)

      const superAllAddresses = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderBId)}&documentKind=order`,
        { token: superadminToken, selectedOrgId: '__all__' },
      )
      expect(superAllAddresses.status(), 'superadmin All organizations document addresses list must succeed').toBe(200)
      expect((await readJsonSafe<{ items?: AddressListItem[] }>(superAllAddresses))?.items?.some((item) => item.id === addressBId)).toBe(true)
    } finally {
      await deleteUserIfExists(request, superadminToken, orgBUserId)
      await deleteUserIfExists(request, superadminToken, dualRoleUserId)
      await deleteUserIfExists(request, superadminToken, emptyScopeUserId)
      await deleteRoleIfExists(request, superadminToken, salesOrgBRoleId)
      await deleteRoleIfExists(request, superadminToken, unrelatedAllRoleId)
      await deleteRoleIfExists(request, superadminToken, emptyScopeRoleId)

      if (returnAId && orderAId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', '/api/sales/returns', {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { id: returnAId, orderId: orderAId },
        }).catch(() => undefined)
      }
      if (shipmentAId && orderAId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', '/api/sales/shipments', {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { id: shipmentAId, orderId: orderAId },
        }).catch(() => undefined)
      }
      if (addressAId && orderAId) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `/api/sales/document-addresses?id=${encodeURIComponent(addressAId)}&documentId=${encodeURIComponent(orderAId)}&documentKind=order`,
          { token: superadminToken, selectedOrgId: orgA },
        ).catch(() => undefined)
      }
      if (orderAId) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `/api/sales/orders?id=${encodeURIComponent(orderAId)}`,
          { token: superadminToken, selectedOrgId: orgA },
        ).catch(() => undefined)
      }

      if (orgB) {
        if (returnBId && orderBId) {
          await apiRequestWithSelectedOrg(request, 'DELETE', '/api/sales/returns', {
            token: superadminToken,
            selectedOrgId: orgB,
            data: { id: returnBId, orderId: orderBId },
          }).catch(() => undefined)
        }
        if (shipmentBId && orderBId) {
          await apiRequestWithSelectedOrg(request, 'DELETE', '/api/sales/shipments', {
            token: superadminToken,
            selectedOrgId: orgB,
            data: { id: shipmentBId, orderId: orderBId },
          }).catch(() => undefined)
        }
        if (addressBId && orderBId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/sales/document-addresses?id=${encodeURIComponent(addressBId)}&documentId=${encodeURIComponent(orderBId)}&documentKind=order`,
            { token: superadminToken, selectedOrgId: orgB },
          ).catch(() => undefined)
        }
        if (orderBId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/sales/orders?id=${encodeURIComponent(orderBId)}`,
            { token: superadminToken, selectedOrgId: orgB },
          ).catch(() => undefined)
        }
      }

      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteOrganizationIfExists(request, superadminToken, orgC)
    }
  })
})
