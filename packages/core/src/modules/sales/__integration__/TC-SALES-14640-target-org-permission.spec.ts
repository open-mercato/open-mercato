import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['sales'],
}

type NoteListItem = {
  id?: string
  body?: string
  organization_id?: string
}

type AddressListItem = {
  id?: string
  address_line1?: string
  organization_id?: string
}

async function createOrderInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  label: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/orders', {
    token,
    headers: { Cookie: `om_selected_org=${encodeURIComponent(organizationId)}` },
    data: {
      organizationId,
      currencyCode: 'USD',
      lines: [
        {
          currencyCode: 'USD',
          quantity: 1,
          name: label,
          unitPriceNet: 10,
          unitPriceGross: 10,
        },
      ],
    },
  })
  const text = await response.text()
  expect(response.status(), `POST /api/sales/orders in org ${organizationId} failed: ${response.status()} ${text.slice(0, 400)}`).toBe(201)
  const parsed = JSON.parse(text) as { id?: string; orderId?: string }
  const id = parsed.id ?? parsed.orderId ?? null
  expect(id, 'Order creation response must include id').toBeTruthy()
  return id!
}

async function createNoteInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
  body: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/notes', {
    token,
    headers: { Cookie: `om_selected_org=${encodeURIComponent(organizationId)}` },
    data: {
      organizationId,
      contextType: 'order',
      contextId: orderId,
      orderId,
      body,
    },
  })
  const text = await response.text()
  expect(response.status(), `POST /api/sales/notes failed: ${response.status()} ${text.slice(0, 400)}`).toBe(201)
  const parsed = JSON.parse(text) as { id?: string }
  expect(parsed.id, 'Note creation response must include id').toBeTruthy()
  return parsed.id!
}

async function createAddressInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
  addressLine1: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/document-addresses', {
    token,
    headers: { Cookie: `om_selected_org=${encodeURIComponent(organizationId)}` },
    data: {
      organizationId,
      documentId: orderId,
      documentKind: 'order',
      addressLine1,
    },
  })
  const text = await response.text()
  expect(response.status(), `POST /api/sales/document-addresses failed: ${response.status()} ${text.slice(0, 400)}`).toBe(201)
  const parsed = JSON.parse(text) as { id?: string }
  expect(parsed.id, 'Address creation response must include id').toBeTruthy()
  return parsed.id!
}

async function listOrderNotes(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
): Promise<NoteListItem[]> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/sales/notes?contextType=order&contextId=${encodeURIComponent(orderId)}&page=1&pageSize=100`,
    {
      token,
      headers: { Cookie: `om_selected_org=${encodeURIComponent(organizationId)}` },
    },
  )
  expect(response.ok(), `GET /api/sales/notes failed: ${response.status()}`).toBe(true)
  const body = await readJsonSafe<{ items?: NoteListItem[] }>(response)
  return body?.items ?? []
}

async function listOrderAddresses(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
): Promise<AddressListItem[]> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/sales/document-addresses?documentId=${encodeURIComponent(orderId)}&documentKind=order&page=1&pageSize=100`,
    {
      token,
      headers: { Cookie: `om_selected_org=${encodeURIComponent(organizationId)}` },
    },
  )
  expect(response.ok(), `GET /api/sales/document-addresses failed: ${response.status()}`).toBe(true)
  const body = await readJsonSafe<{ items?: AddressListItem[] }>(response)
  return body?.items ?? []
}

/**
 * TC-SALES-14640: Target-organization permission enforcement on sales note and
 * document address write routes.
 *
 * Setup:
 * - Org A (default seeded org) has Order A, two notes on Order A, and one document address.
 * - Org B (fresh sibling org) has Order B, one note, and one document address.
 * - Role `unrelatedOrgA` grants an unrelated non-sales feature (`directory.organizations.view`)
 *   across Org A and Org B so Org A is in the user's `allowedIds`.
 * - Role `salesManagerB` grants `sales.orders.view` + `sales.orders.manage` LIMITED TO Org B.
 *
 * Verifies:
 * 1. Dual-role user (`unrelatedOrgA` + `salesManagerB`) with Org B selected:
 *    - POST /api/sales/notes with organizationId=Org A -> 403
 *    - PUT /api/sales/notes targeting Note A1 -> 403
 *    - DELETE /api/sales/notes targeting Note A2 -> 403
 *    - POST /api/sales/document-addresses with organizationId=Org A -> 403
 *    - PUT /api/sales/document-addresses targeting Address A with organizationId=Org A -> 403
 *    - Read back as superadmin in Org A: both notes and address are unchanged, no extra records added.
 * 2. Negative controls:
 *    - Dual-role user with Org A selected -> 403 on Org A note & address writes.
 *    - User with ONLY `salesManagerB` and Org B selected -> 403 on Org A note & address writes.
 *    - User with ONLY `unrelatedOrgA` and Org A selected -> 403 on Org A note & address writes.
 * 3. Positive control:
 *    - Dual-role user with Org B selected CAN POST/PUT/DELETE notes and document addresses on Order B.
 */
test.describe('TC-SALES-14640: Sales note and document address target-organization permission checks', () => {
  test('denies cross-org note and document address writes when sales permission is limited to selected org B', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const orgA = scope.organizationId
    const tenantId = scope.tenantId
    const suffix = randomUUID().slice(0, 8)

    let orgB: string | null = null
    let unrelatedRoleId: string | null = null
    let salesManagerBRoleId: string | null = null
    let dualRoleUserId: string | null = null
    let bOnlyUserId: string | null = null
    let aOnlyUserId: string | null = null
    let orderAId: string | null = null
    let orderBId: string | null = null
    let noteA1Id: string | null = null
    let noteA2Id: string | null = null
    let noteBId: string | null = null
    let addressAId: string | null = null
    let addressBId: string | null = null

    try {
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `Sales Target Org B ${suffix}`,
        tenantId,
      })

      // Seed fixtures in Org A
      const originalNoteA1Body = `Org A Note 1 ${suffix}`
      const originalNoteA2Body = `Org A Note 2 ${suffix}`
      const originalAddressALine1 = `100 Org A Street ${suffix}`

      orderAId = await createOrderInOrg(request, superadminToken, orgA, `Order A Line ${suffix}`)
      noteA1Id = await createNoteInOrg(request, superadminToken, orgA, orderAId, originalNoteA1Body)
      noteA2Id = await createNoteInOrg(request, superadminToken, orgA, orderAId, originalNoteA2Body)
      addressAId = await createAddressInOrg(request, superadminToken, orgA, orderAId, originalAddressALine1)

      // Seed fixtures in Org B
      orderBId = await createOrderInOrg(request, superadminToken, orgB, `Order B Line ${suffix}`)
      noteBId = await createNoteInOrg(request, superadminToken, orgB, orderBId, `Org B Note ${suffix}`)
      addressBId = await createAddressInOrg(request, superadminToken, orgB, orderBId, `200 Org B Avenue ${suffix}`)

      // Roles matching issue #14640
      unrelatedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-14640-unrelated-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrelatedRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgA, orgB],
      })

      salesManagerBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-14640-sales-b-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesManagerBRoleId,
        features: ['sales.orders.view', 'sales.orders.manage'],
        organizations: [orgB],
      })

      const password = `QaPass!${suffix}`

      const dualEmail = `qa-14640-dual-${suffix}@acme.com`
      dualRoleUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgB,
        roles: [unrelatedRoleId, salesManagerBRoleId],
        name: `QA 14640 Dual ${suffix}`,
      })
      const dualToken = await getAuthToken(request, dualEmail, password)

      const bOnlyEmail = `qa-14640-bonly-${suffix}@acme.com`
      bOnlyUserId = await createUserFixture(request, superadminToken, {
        email: bOnlyEmail,
        password,
        organizationId: orgB,
        roles: [salesManagerBRoleId],
        name: `QA 14640 B-Only ${suffix}`,
      })
      const bOnlyToken = await getAuthToken(request, bOnlyEmail, password)

      const aOnlyEmail = `qa-14640-aonly-${suffix}@acme.com`
      aOnlyUserId = await createUserFixture(request, superadminToken, {
        email: aOnlyEmail,
        password,
        organizationId: orgA,
        roles: [unrelatedRoleId],
        name: `QA 14640 A-Only ${suffix}`,
      })
      const aOnlyToken = await getAuthToken(request, aOnlyEmail, password)

      const selectA = { Cookie: `om_selected_org=${encodeURIComponent(orgA)}` }
      const selectB = { Cookie: `om_selected_org=${encodeURIComponent(orgB)}` }

      // 1. Primary attack scenarios (issue #14640): dual-role user with Org B selected targets Org A records
      const updateNoteARes = await apiRequest(request, 'PUT', '/api/sales/notes', {
        token: dualToken,
        headers: selectB,
        data: { id: noteA1Id, body: 'Cross-org tampered note' },
      })
      expect(updateNoteARes.status(), 'PUT /api/sales/notes targeting Org A note with B selected must return 403').toBe(403)

      const deleteNoteARes = await apiRequest(
        request,
        'DELETE',
        `/api/sales/notes?id=${encodeURIComponent(noteA2Id!)}`,
        { token: dualToken, headers: selectB },
      )
      expect(deleteNoteARes.status(), 'DELETE /api/sales/notes targeting Org A note with B selected must return 403').toBe(403)

      const createNoteARes = await apiRequest(request, 'POST', '/api/sales/notes', {
        token: dualToken,
        headers: selectB,
        data: {
          organizationId: orgA,
          contextType: 'order',
          contextId: orderAId,
          body: 'Cross-org injected note',
        },
      })
      expect(createNoteARes.status(), 'POST /api/sales/notes targeting Org A with B selected must return 403').toBe(403)

      const updateAddressARes = await apiRequest(request, 'PUT', '/api/sales/document-addresses', {
        token: dualToken,
        headers: selectB,
        data: {
          id: addressAId,
          organizationId: orgA,
          documentId: orderAId,
          documentKind: 'order',
          addressLine1: '999 Tampered Street',
        },
      })
      expect(updateAddressARes.status(), 'PUT /api/sales/document-addresses targeting Org A with B selected must return 403').toBe(403)

      const createAddressARes = await apiRequest(request, 'POST', '/api/sales/document-addresses', {
        token: dualToken,
        headers: selectB,
        data: {
          organizationId: orgA,
          documentId: orderAId,
          documentKind: 'order',
          addressLine1: '888 Injected Street',
        },
      })
      expect(createAddressARes.status(), 'POST /api/sales/document-addresses targeting Org A with B selected must return 403').toBe(403)

      // Read back as superadmin with Org A selected: all Org A records must remain intact
      const notesAAfter = await listOrderNotes(request, superadminToken, orgA, orderAId!)
      expect(notesAAfter).toHaveLength(2)
      expect(notesAAfter.find((note) => note.id === noteA1Id)?.body).toBe(originalNoteA1Body)
      expect(notesAAfter.find((note) => note.id === noteA2Id)?.body).toBe(originalNoteA2Body)

      const addressesAAfter = await listOrderAddresses(request, superadminToken, orgA, orderAId!)
      expect(addressesAAfter).toHaveLength(1)
      expect(addressesAAfter[0]?.id).toBe(addressAId)
      expect(addressesAAfter[0]?.address_line1).toBe(originalAddressALine1)

      // 2. Negative controls
      // Dual-role user with Org A selected -> 403
      const controlASelectedNotePut = await apiRequest(request, 'PUT', '/api/sales/notes', {
        token: dualToken,
        headers: selectA,
        data: { id: noteA1Id, body: 'Control A selected' },
      })
      expect(controlASelectedNotePut.status(), 'Dual user with Org A selected PUT note must return 403').toBe(403)

      const controlASelectedAddrPut = await apiRequest(request, 'PUT', '/api/sales/document-addresses', {
        token: dualToken,
        headers: selectA,
        data: {
          id: addressAId,
          organizationId: orgA,
          documentId: orderAId,
          documentKind: 'order',
          addressLine1: 'Control A selected',
        },
      })
      expect(controlASelectedAddrPut.status(), 'Dual user with Org A selected PUT address must return 403').toBe(403)

      // B-only user with Org B selected -> 403 on Org A
      const controlBOnlyNotePut = await apiRequest(request, 'PUT', '/api/sales/notes', {
        token: bOnlyToken,
        headers: selectB,
        data: { id: noteA1Id, body: 'Control B only' },
      })
      expect(controlBOnlyNotePut.status(), 'B-only user PUT Org A note must return 403').toBe(403)

      const controlBOnlyAddrPut = await apiRequest(request, 'PUT', '/api/sales/document-addresses', {
        token: bOnlyToken,
        headers: selectB,
        data: {
          id: addressAId,
          organizationId: orgA,
          documentId: orderAId,
          documentKind: 'order',
          addressLine1: 'Control B only',
        },
      })
      expect(controlBOnlyAddrPut.status(), 'B-only user PUT Org A address must return 403').toBe(403)

      // A-only user with Org A selected -> 403
      const controlAOnlyNotePut = await apiRequest(request, 'PUT', '/api/sales/notes', {
        token: aOnlyToken,
        headers: selectA,
        data: { id: noteA1Id, body: 'Control A only' },
      })
      expect(controlAOnlyNotePut.status(), 'A-only user PUT Org A note must return 403').toBe(403)

      // 3. Positive controls: dual-role user with Org B selected can manage notes & addresses in Org B
      const createNoteBRes = await apiRequest(request, 'POST', '/api/sales/notes', {
        token: dualToken,
        headers: selectB,
        data: {
          organizationId: orgB,
          contextType: 'order',
          contextId: orderBId,
          body: `Permitted B note ${suffix}`,
        },
      })
      expect(createNoteBRes.status(), 'Dual user POST note in Org B must return 201').toBe(201)
      const createdNoteBId = (await readJsonSafe<{ id?: string }>(createNoteBRes))?.id ?? null
      expect(createdNoteBId).toBeTruthy()

      const updateNoteBRes = await apiRequest(request, 'PUT', '/api/sales/notes', {
        token: dualToken,
        headers: selectB,
        data: { id: createdNoteBId, body: `Updated B note ${suffix}` },
      })
      expect(updateNoteBRes.status(), 'Dual user PUT note in Org B must return 200').toBe(200)

      const deleteNoteBRes = await apiRequest(
        request,
        'DELETE',
        `/api/sales/notes?id=${encodeURIComponent(createdNoteBId!)}`,
        { token: dualToken, headers: selectB },
      )
      expect(deleteNoteBRes.status(), 'Dual user DELETE note in Org B must return 200').toBe(200)

      const createAddressBRes = await apiRequest(request, 'POST', '/api/sales/document-addresses', {
        token: dualToken,
        headers: selectB,
        data: {
          organizationId: orgB,
          documentId: orderBId,
          documentKind: 'order',
          addressLine1: `300 Permitted B Blvd ${suffix}`,
        },
      })
      expect(createAddressBRes.status(), 'Dual user POST address in Org B must return 201').toBe(201)
      const createdAddressBId = (await readJsonSafe<{ id?: string }>(createAddressBRes))?.id ?? null
      expect(createdAddressBId).toBeTruthy()

      const updateAddressBRes = await apiRequest(request, 'PUT', '/api/sales/document-addresses', {
        token: dualToken,
        headers: selectB,
        data: {
          id: createdAddressBId,
          organizationId: orgB,
          documentId: orderBId,
          documentKind: 'order',
          addressLine1: `301 Updated B Blvd ${suffix}`,
        },
      })
      expect(updateAddressBRes.status(), 'Dual user PUT address in Org B must return 200').toBe(200)

      const deleteAddressBRes = await apiRequest(
        request,
        'DELETE',
        `/api/sales/document-addresses?id=${encodeURIComponent(createdAddressBId!)}&documentId=${encodeURIComponent(orderBId!)}&documentKind=order`,
        { token: dualToken, headers: selectB },
      )
      expect(deleteAddressBRes.status(), 'Dual user DELETE address in Org B must return 200').toBe(200)
    } finally {
      await deleteUserIfExists(request, superadminToken, dualRoleUserId)
      await deleteUserIfExists(request, superadminToken, bOnlyUserId)
      await deleteUserIfExists(request, superadminToken, aOnlyUserId)
      await deleteRoleIfExists(request, superadminToken, unrelatedRoleId)
      await deleteRoleIfExists(request, superadminToken, salesManagerBRoleId)
      if (noteA1Id) {
        await apiRequest(request, 'DELETE', `/api/sales/notes?id=${encodeURIComponent(noteA1Id)}`, {
          token: superadminToken,
          headers: { Cookie: `om_selected_org=${encodeURIComponent(orgA)}` },
        }).catch(() => undefined)
      }
      if (noteA2Id) {
        await apiRequest(request, 'DELETE', `/api/sales/notes?id=${encodeURIComponent(noteA2Id)}`, {
          token: superadminToken,
          headers: { Cookie: `om_selected_org=${encodeURIComponent(orgA)}` },
        }).catch(() => undefined)
      }
      if (noteBId && orgB) {
        await apiRequest(request, 'DELETE', `/api/sales/notes?id=${encodeURIComponent(noteBId)}`, {
          token: superadminToken,
          headers: { Cookie: `om_selected_org=${encodeURIComponent(orgB)}` },
        }).catch(() => undefined)
      }
      if (addressAId && orderAId) {
        await apiRequest(
          request,
          'DELETE',
          `/api/sales/document-addresses?id=${encodeURIComponent(addressAId)}&documentId=${encodeURIComponent(orderAId)}&documentKind=order`,
          {
            token: superadminToken,
            headers: { Cookie: `om_selected_org=${encodeURIComponent(orgA)}` },
          },
        ).catch(() => undefined)
      }
      if (addressBId && orderBId && orgB) {
        await apiRequest(
          request,
          'DELETE',
          `/api/sales/document-addresses?id=${encodeURIComponent(addressBId)}&documentId=${encodeURIComponent(orderBId)}&documentKind=order`,
          {
            token: superadminToken,
            headers: { Cookie: `om_selected_org=${encodeURIComponent(orgB)}` },
          },
        ).catch(() => undefined)
      }
      if (orderAId) {
        await apiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderAId)}`, {
          token: superadminToken,
          headers: { Cookie: `om_selected_org=${encodeURIComponent(orgA)}` },
        }).catch(() => undefined)
      }
      if (orderBId && orgB) {
        await apiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderBId)}`, {
          token: superadminToken,
          headers: { Cookie: `om_selected_org=${encodeURIComponent(orgB)}` },
        }).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, superadminToken, orgB)
    }
  })
})
