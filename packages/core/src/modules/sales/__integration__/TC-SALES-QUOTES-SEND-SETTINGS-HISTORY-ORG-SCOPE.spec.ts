import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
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
import {
  isChannelSeedingAvailable,
  seedSystemEmailChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/helpers/integration/externalEmailBudgetFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'sales'],
}

const ALL_ORGS = '__all__'

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

async function createOrderInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  stamp: string,
): Promise<string> {
  const created = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      currencyCode: 'USD',
      lines: [
        {
          currencyCode: 'USD',
          quantity: 1,
          name: `QA Org Scope Order Line ${stamp}`,
          unitPriceNet: 25,
          unitPriceGross: 30,
          taxRate: 20,
        },
      ],
    },
  })
  const createdBody = await readJsonSafe<{ id?: string; orderId?: string; error?: string }>(created)
  expect(
    created.status(),
    `POST /api/sales/orders in ${organizationId} failed: ${created.status()} ${JSON.stringify(createdBody)}`,
  ).toBe(201)
  const orderId = expectId(createdBody?.id ?? createdBody?.orderId, 'Created order id')

  const updated = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/orders', {
    token,
    selectedOrgId: organizationId,
    data: { id: orderId, comments: `QA history entry ${stamp}` },
  })
  expect(updated.ok(), `PUT /api/sales/orders failed: ${updated.status()}`).toBeTruthy()
  return orderId
}

async function createQuoteInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  customerEmail: string,
  stamp: string,
): Promise<string> {
  const created = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      currencyCode: 'USD',
      metadata: { customerEmail },
      lines: [
        {
          currencyCode: 'USD',
          quantity: 1,
          name: `QA Org Scope Quote Line ${stamp}`,
          unitPriceNet: 40,
          unitPriceGross: 48,
          taxRate: 20,
        },
      ],
    },
  })
  const createdBody = await readJsonSafe<{ id?: string; quoteId?: string; error?: string }>(created)
  expect(
    created.status(),
    `POST /api/sales/quotes in ${organizationId} failed: ${created.status()} ${JSON.stringify(createdBody)}`,
  ).toBe(201)
  return expectId(createdBody?.id ?? createdBody?.quoteId, 'Created quote id')
}

async function readQuoteStatus(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  quoteId: string,
): Promise<string | null> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/sales/quotes?id=${encodeURIComponent(quoteId)}`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ status?: string | null }> }>(res)
  return body?.items?.[0]?.status ?? null
}

async function loginAsUser(email: string, password: string): Promise<string> {
  return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
}

test.describe('TC-SALES-QUOTES-SEND-SETTINGS-HISTORY-ORG-SCOPE: Sales authorized organization scope', () => {
  useRaisedExternalEmailBudget()

  test('enforces authorized organization scope on quotes/send, settings/order-editing, and document-history', async ({ request }) => {
    const suffix = randomBytes(4).toString('hex')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { organizationId: orgA, tenantId } = getTokenScope(superadminToken)
    expectId(orgA, 'Superadmin home organization id')
    expectId(tenantId, 'Superadmin tenant id')

    let orgB: string | null = null
    let orgC: string | null = null
    let salesOrgBRoleId: string | null = null
    let unrelatedAllRoleId: string | null = null
    let emptyScopeRoleId: string | null = null
    let orgBOnlyUserId: string | null = null
    let dualRoleUserId: string | null = null
    let emptyScopeUserId: string | null = null
    let orderAId: string | null = null
    let orderBId: string | null = null
    let quoteAId: string | null = null
    let quoteBId: string | null = null
    let originalOrgAEditingSettings: {
      orderCustomerEditableStatuses: string[] | null
      orderAddressEditableStatuses: string[] | null
    } | null = null

    try {
      const seedingAvailable = await isChannelSeedingAvailable(request, superadminToken)
      if (seedingAvailable) {
        await seedSystemEmailChannel(request, superadminToken)
      }

      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA Sales QuoteSend Scope Org B ${suffix}`,
        tenantId,
      })
      orgC = await createOrganizationFixture(request, superadminToken, {
        name: `QA Sales QuoteSend Scope Org C ${suffix}`,
        tenantId,
      })

      // Snapshot orgA order-editing settings so cleanup restores them if anything changed.
      const orgASettingsRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        '/api/sales/settings/order-editing',
        { token: superadminToken, selectedOrgId: orgA },
      )
      expect(orgASettingsRes.status()).toBe(200)
      const orgASettingsBody = await readJsonSafe<{
        orderCustomerEditableStatuses?: string[] | null
        orderAddressEditableStatuses?: string[] | null
      }>(orgASettingsRes)
      originalOrgAEditingSettings = {
        orderCustomerEditableStatuses: orgASettingsBody?.orderCustomerEditableStatuses ?? null,
        orderAddressEditableStatuses: orgASettingsBody?.orderAddressEditableStatuses ?? null,
      }

      // Create fixtures in orgA (home org) and orgB (authorized org).
      orderAId = await createOrderInOrg(request, superadminToken, orgA, `orgA-${suffix}`)
      orderBId = await createOrderInOrg(request, superadminToken, orgB, `orgB-${suffix}`)

      quoteAId = await createQuoteInOrg(request, superadminToken, orgA, `qa-org-a-${suffix}@example.test`, `orgA-${suffix}`)
      quoteBId = await createQuoteInOrg(request, superadminToken, orgB, `qa-org-b-${suffix}@example.test`, `orgB-${suffix}`)

      // Roles:
      // 1) sales features restricted strictly to orgB
      // 2) unrelated read feature across all organizations (including orgA)
      // 3) sales features restricted to explicitly empty organization list []
      const salesOrgBRoleName = `qa-sales-qsh-orgb-${suffix}`
      salesOrgBRoleId = await createRoleFixture(request, superadminToken, {
        name: salesOrgBRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesOrgBRoleId,
        features: [
          'sales.orders.view',
          'sales.quotes.view',
          'sales.quotes.manage',
          'sales.settings.manage',
        ],
        organizations: [orgB],
      })

      const unrelatedAllRoleName = `qa-sales-qsh-unrelated-${suffix}`
      unrelatedAllRoleId = await createRoleFixture(request, superadminToken, {
        name: unrelatedAllRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrelatedAllRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const emptyScopeRoleName = `qa-sales-qsh-empty-${suffix}`
      emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: emptyScopeRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: [
          'sales.orders.view',
          'sales.quotes.view',
          'sales.quotes.manage',
          'sales.settings.manage',
        ],
        organizations: [],
      })

      const password = `QaSalesQsh!${suffix}9`

      // All three users have home organization orgA (raw auth.orgId === orgA),
      // while none of them holds sales permissions in orgA.
      const orgBOnlyEmail = `qa-sales-qsh-orgb-${suffix}@example.test`
      orgBOnlyUserId = await createUserFixture(request, superadminToken, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgA,
        roles: [salesOrgBRoleName],
      })
      const orgBOnlyToken = await loginAsUser(orgBOnlyEmail, password)

      const dualRoleEmail = `qa-sales-qsh-dual-${suffix}@example.test`
      dualRoleUserId = await createUserFixture(request, superadminToken, {
        email: dualRoleEmail,
        password,
        organizationId: orgA,
        roles: [salesOrgBRoleName, unrelatedAllRoleName],
      })
      const dualRoleToken = await loginAsUser(dualRoleEmail, password)

      const emptyScopeEmail = `qa-sales-qsh-empty-${suffix}@example.test`
      emptyScopeUserId = await createUserFixture(request, superadminToken, {
        email: emptyScopeEmail,
        password,
        organizationId: orgA,
        roles: [emptyScopeRoleName],
      })
      const emptyScopeToken = await loginAsUser(emptyScopeEmail, password)

      // 1. Unauthenticated requests return 401 across all 3 routes.
      await withCredentialIsolatedRequest(async (anon) => {
        const headers = { 'Content-Type': 'application/json' }
        expect((await anon.fetch('/api/sales/quotes/send', { method: 'POST', headers, data: { quoteId: quoteAId } })).status()).toBe(401)
        expect((await anon.fetch('/api/sales/settings/order-editing', { method: 'GET' })).status()).toBe(401)
        expect((await anon.fetch('/api/sales/settings/order-editing', {
          method: 'PUT',
          headers,
          data: { orderCustomerEditableStatuses: ['draft'] },
        })).status()).toBe(401)
        expect((await anon.fetch(`/api/sales/document-history?kind=order&id=${encodeURIComponent(orderAId!)}`, { method: 'GET' })).status()).toBe(401)
      })

      // 2. Cross-org feature-in-org-B user denied on orgA (home org) across all 3 routes.
      const sendDualOrgA = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/send', {
        token: dualRoleToken,
        selectedOrgId: orgA,
        data: { quoteId: quoteAId, validForDays: 14 },
      })
      expect(sendDualOrgA.status(), 'dualRoleUser quotes/send on unauthorized home orgA must be 403').toBe(403)
      expect(await readQuoteStatus(request, superadminToken, orgA, quoteAId)).not.toBe('sent')

      const getEditingDualOrgA = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/order-editing', {
        token: dualRoleToken,
        selectedOrgId: orgA,
      })
      expect(getEditingDualOrgA.status(), 'dualRoleUser GET settings/order-editing on orgA must be 403').toBe(403)

      const putEditingDualOrgA = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/order-editing', {
        token: dualRoleToken,
        selectedOrgId: orgA,
        data: { orderCustomerEditableStatuses: ['tampered'] },
      })
      expect(putEditingDualOrgA.status(), 'dualRoleUser PUT settings/order-editing on orgA must be 403').toBe(403)

      const historyDualOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderAId)}`,
        { token: dualRoleToken, selectedOrgId: orgA },
      )
      expect(historyDualOrgA.status(), 'dualRoleUser GET document-history on orgA must be 403').toBe(403)

      // 2b. dualRoleUser under __all__ must NOT read orgA document history, while orgB remains readable.
      const historyDualAllOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderAId)}`,
        { token: dualRoleToken, selectedOrgId: ALL_ORGS },
      )
      expect(historyDualAllOrgA.status(), 'dualRoleUser GET document-history for orgA order under __all__ must be 404').toBe(404)

      const historyDualAllOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderBId)}`,
        { token: dualRoleToken, selectedOrgId: ALL_ORGS },
      )
      expect(historyDualAllOrgB.status(), 'dualRoleUser GET document-history for orgB order under __all__ should succeed').toBe(200)

      // 2c. Body organizationId / tenantId forgery while scoped to orgB must be rejected with 403.
      const sendForgedOrg = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/send', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: { quoteId: quoteBId, validForDays: 14, organizationId: orgA },
      })
      expect(sendForgedOrg.status(), 'Forged body organizationId on quotes/send must be 403').toBe(403)

      const sendCrossOrgQuoteId = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/send', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: { quoteId: quoteAId, validForDays: 14 },
      })
      expect(sendCrossOrgQuoteId.status(), 'Sending orgA quote while scoped to orgB must be 403').toBe(403)
      expect(await readQuoteStatus(request, superadminToken, orgA, quoteAId)).not.toBe('sent')

      const putForgedOrg = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/order-editing', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: {
          organizationId: orgA,
          orderCustomerEditableStatuses: ['tampered'],
        },
      })
      expect(putForgedOrg.status(), 'Forged body organizationId on settings/order-editing PUT must be 403').toBe(403)

      const putForgedSnakeOrg = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/order-editing', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: {
          organization_id: orgA,
          orderCustomerEditableStatuses: ['tampered'],
        },
      })
      expect(putForgedSnakeOrg.status(), 'Forged body organization_id on settings/order-editing PUT must be 403').toBe(403)

      // 2d. Unselected request where home orgA is outside allowed org scope [orgB] must return 403 (#13898),
      // while explicit __all__ on single-org routes still returns 400 organization_scope_required.
      await withCredentialIsolatedRequest(async (isolated) => {
        const unselectedGetEditing = await apiRequest(isolated, 'GET', '/api/sales/settings/order-editing', {
          token: orgBOnlyToken,
        })
        expect(unselectedGetEditing.status(), 'Unselected GET settings/order-editing with home orgA outside [orgB] must be 403').toBe(403)

        const unselectedPutEditing = await apiRequest(isolated, 'PUT', '/api/sales/settings/order-editing', {
          token: orgBOnlyToken,
          data: { orderCustomerEditableStatuses: ['tampered'] },
        })
        expect(unselectedPutEditing.status(), 'Unselected PUT settings/order-editing with home orgA outside [orgB] must be 403').toBe(403)

        const unselectedQuoteSend = await apiRequest(isolated, 'POST', '/api/sales/quotes/send', {
          token: orgBOnlyToken,
          data: { quoteId: quoteAId, validForDays: 14 },
        })
        expect(unselectedQuoteSend.status(), 'Unselected POST quotes/send with home orgA outside [orgB] must be 403').toBe(403)
      })
      expect(await readQuoteStatus(request, superadminToken, orgA, quoteAId)).not.toBe('sent')

      const orgBOnlyAllGetEditing = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/order-editing', {
        token: orgBOnlyToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(orgBOnlyAllGetEditing.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(orgBOnlyAllGetEditing))?.code).toBe('organization_scope_required')

      const orgBOnlyAllSend = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/send', {
        token: orgBOnlyToken,
        selectedOrgId: ALL_ORGS,
        data: { quoteId: quoteBId, validForDays: 14 },
      })
      expect(orgBOnlyAllSend.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(orgBOnlyAllSend))?.code).toBe('organization_scope_required')

      // 3. Authorized orgB succeeds across all 3 routes.
      const getEditingOrgB = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/order-editing', {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(getEditingOrgB.status(), 'orgBOnlyUser GET settings/order-editing on orgB should succeed').toBe(200)

      const putEditingOrgB = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/order-editing', {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
        data: {
          orderCustomerEditableStatuses: ['draft'],
          orderAddressEditableStatuses: ['draft'],
        },
      })
      expect(putEditingOrgB.status(), 'orgBOnlyUser PUT settings/order-editing on orgB should succeed').toBe(200)
      const putEditingOrgBBody = await readJsonSafe<{ orderCustomerEditableStatuses?: string[] | null }>(putEditingOrgB)
      expect(putEditingOrgBBody?.orderCustomerEditableStatuses).toEqual(['draft'])

      // Verify orgA settings remained untouched.
      const verifyOrgASettings = await apiRequestWithSelectedOrg(
        request,
        'GET',
        '/api/sales/settings/order-editing',
        { token: superadminToken, selectedOrgId: orgA },
      )
      expect(verifyOrgASettings.status()).toBe(200)
      const verifyOrgABody = await readJsonSafe<{
        orderCustomerEditableStatuses?: string[] | null
        orderAddressEditableStatuses?: string[] | null
      }>(verifyOrgASettings)
      expect(verifyOrgABody?.orderCustomerEditableStatuses ?? null).toEqual(
        originalOrgAEditingSettings.orderCustomerEditableStatuses,
      )

      const historyOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderBId)}`,
        { token: orgBOnlyToken, selectedOrgId: orgB },
      )
      expect(historyOrgB.status(), 'orgBOnlyUser GET document-history on orgB should succeed').toBe(200)
      const historyOrgBBody = await readJsonSafe<{ items?: unknown[] }>(historyOrgB)
      expect((historyOrgBBody?.items ?? []).length).toBeGreaterThan(0)

      const historyOrgBReadingOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderAId)}`,
        { token: orgBOnlyToken, selectedOrgId: orgB },
      )
      expect(historyOrgBReadingOrgA.status(), 'orgBOnlyUser GET document-history for orgA order while on orgB must be 404').toBe(404)

      const sendOrgB = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/send', {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
        data: { quoteId: quoteBId, validForDays: 14 },
      })
      const sendOrgBBody = await readJsonSafe<{ ok?: boolean; quoteSent?: boolean; error?: string }>(sendOrgB)
      if (seedingAvailable) {
        expect(sendOrgB.status(), `orgBOnlyUser quotes/send on orgB failed: ${JSON.stringify(sendOrgBBody)}`).toBe(200)
      } else {
        expect(
          sendOrgB.status() === 200 || (sendOrgB.status() === 400 && sendOrgBBody?.quoteSent === true),
          `Unexpected orgB quotes/send status ${sendOrgB.status()}: ${JSON.stringify(sendOrgBBody)}`,
        ).toBe(true)
      }
      expect(await readQuoteStatus(request, superadminToken, orgB, quoteBId)).toBe('sent')

      // 4. __all__ on single-org routes returns 400 organization_scope_required.
      const sendAllOrgs = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/send', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { quoteId: quoteAId, validForDays: 14 },
      })
      expect(sendAllOrgs.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(sendAllOrgs))?.code).toBe('organization_scope_required')

      const getEditingAllOrgs = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/order-editing', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(getEditingAllOrgs.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(getEditingAllOrgs))?.code).toBe('organization_scope_required')

      const putEditingAllOrgs = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/order-editing', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { orderCustomerEditableStatuses: ['draft'] },
      })
      expect(putEditingAllOrgs.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(putEditingAllOrgs))?.code).toBe('organization_scope_required')

      // 5. Rejected / stale om_selected_org cookie returns 422 organization_selection_invalid;
      // GET responses clear the stale cookie, POST/PUT responses do not.
      const staleOrgId = randomUUID()

      const getEditingStale = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/order-editing', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(getEditingStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(getEditingStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(getEditingStale), 'GET settings/order-editing 422 must clear om_selected_org cookie').toBe(true)

      const historyStale = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderAId)}`,
        { token: superadminToken, selectedOrgId: staleOrgId },
      )
      expect(historyStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(historyStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(historyStale), 'GET document-history 422 must clear om_selected_org cookie').toBe(true)

      const putEditingStale = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/order-editing', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { orderCustomerEditableStatuses: ['draft'] },
      })
      expect(putEditingStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(putEditingStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(putEditingStale), 'PUT 422 must not clear om_selected_org cookie').toBe(false)

      const sendStale = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/send', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { quoteId: quoteAId, validForDays: 14 },
      })
      expect(sendStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(sendStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(sendStale), 'POST 422 must not clear om_selected_org cookie').toBe(false)

      // 5b. Non-superadmin selecting unauthorized existing orgC also returns 422 + cookie clear on GET.
      const historyOrgBOnlyOrgC = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderBId)}`,
        { token: orgBOnlyToken, selectedOrgId: orgC },
      )
      expect(historyOrgBOnlyOrgC.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(historyOrgBOnlyOrgC))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(historyOrgBOnlyOrgC)).toBe(true)

      // 6. Explicitly empty organizations: [] scope is denied with 403 across all 3 routes.
      await withCredentialIsolatedRequest(async (isolated) => {
        expect((await apiRequest(isolated, 'POST', '/api/sales/quotes/send', {
          token: emptyScopeToken,
          data: { quoteId: quoteAId, validForDays: 14 },
        })).status()).toBe(403)
        expect((await apiRequest(isolated, 'GET', '/api/sales/settings/order-editing', {
          token: emptyScopeToken,
        })).status()).toBe(403)
        expect((await apiRequest(isolated, 'PUT', '/api/sales/settings/order-editing', {
          token: emptyScopeToken,
          data: { orderCustomerEditableStatuses: ['draft'] },
        })).status()).toBe(403)
        expect((await apiRequest(
          isolated,
          'GET',
          `/api/sales/document-history?kind=order&id=${encodeURIComponent(orderAId!)}`,
          { token: emptyScopeToken },
        )).status()).toBe(403)
      })
    } finally {
      await deleteUserIfExists(request, superadminToken, orgBOnlyUserId)
      await deleteUserIfExists(request, superadminToken, dualRoleUserId)
      await deleteUserIfExists(request, superadminToken, emptyScopeUserId)
      await deleteRoleIfExists(request, superadminToken, salesOrgBRoleId)
      await deleteRoleIfExists(request, superadminToken, unrelatedAllRoleId)
      await deleteRoleIfExists(request, superadminToken, emptyScopeRoleId)

      if (originalOrgAEditingSettings) {
        await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/order-editing', {
          token: superadminToken,
          selectedOrgId: orgA,
          data: originalOrgAEditingSettings,
        }).catch(() => undefined)
      }

      if (quoteAId) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `/api/sales/quotes?id=${encodeURIComponent(quoteAId)}`,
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
        if (quoteBId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/sales/quotes?id=${encodeURIComponent(quoteBId)}`,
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
