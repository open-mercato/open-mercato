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
  lineName: string,
): Promise<{ orderId: string; orderLineId: string }> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      currencyCode: 'USD',
      lines: [
        {
          currencyCode: 'USD',
          quantity: 2,
          name: lineName,
          unitPriceNet: 20,
          unitPriceGross: 24,
          taxRate: 20,
        },
      ],
    },
  })
  const body = await readJsonSafe<{ id?: string; orderId?: string; error?: string }>(response)
  expect(
    response.status(),
    `POST /api/sales/orders in ${organizationId} failed: ${response.status()} ${JSON.stringify(body)}`,
  ).toBe(201)
  const orderId = expectId(body?.id ?? body?.orderId, 'Created order id')

  const linesRes = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=20`,
    { token, selectedOrgId: organizationId },
  )
  const linesBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(linesRes)
  expect(linesRes.status()).toBe(200)
  const orderLineId = expectId(linesBody?.items?.[0]?.id, 'Created order line id')

  return { orderId, orderLineId }
}

async function createQuoteInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  lineName: string,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes', {
    token,
    selectedOrgId: organizationId,
    data: {
      organizationId,
      currencyCode: 'USD',
      lines: [
        {
          currencyCode: 'USD',
          quantity: 1,
          name: lineName,
          unitPriceNet: 50,
          unitPriceGross: 60,
          taxRate: 20,
        },
      ],
    },
  })
  const body = await readJsonSafe<{ id?: string; quoteId?: string; error?: string }>(response)
  expect(
    response.status(),
    `POST /api/sales/quotes in ${organizationId} failed: ${response.status()} ${JSON.stringify(body)}`,
  ).toBe(201)
  return expectId(body?.id ?? body?.quoteId, 'Created quote id')
}

async function listOrderLineNames(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  orderId: string,
): Promise<string[]> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=50`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ name?: string | null }> }>(res)
  return (body?.items ?? [])
    .map((item) => (typeof item.name === 'string' ? item.name : ''))
    .filter((name) => name.length > 0)
}

async function loginAsUser(email: string, password: string): Promise<string> {
  return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
}

test.describe('TC-SALES-BATCH-CONVERT-DOC-NUMBERS-ORG-SCOPE: Sales authorized organization scope', () => {
  test('enforces authorized organization scope across order-lines/batch, quotes/convert, document-numbers, and settings/document-numbers', async ({ request }) => {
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
    let convertedOrderBId: string | null = null
    let originalOrgASettings: { orderNumberFormat: string; quoteNumberFormat: string } | null = null

    try {
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA Sales Scope Org B ${suffix}`,
        tenantId,
      })
      orgC = await createOrganizationFixture(request, superadminToken, {
        name: `QA Sales Scope Org C ${suffix}`,
        tenantId,
      })

      // Snapshot orgA document-number settings so cleanup restores them if anything changed.
      const orgASettingsRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        '/api/sales/settings/document-numbers',
        { token: superadminToken, selectedOrgId: orgA },
      )
      expect(orgASettingsRes.status()).toBe(200)
      const orgASettingsBody = await readJsonSafe<{ orderNumberFormat?: string; quoteNumberFormat?: string }>(orgASettingsRes)
      if (orgASettingsBody?.orderNumberFormat && orgASettingsBody?.quoteNumberFormat) {
        originalOrgASettings = {
          orderNumberFormat: orgASettingsBody.orderNumberFormat,
          quoteNumberFormat: orgASettingsBody.quoteNumberFormat,
        }
      }

      // Create fixtures in orgA (home org) and orgB (authorized org).
      const orderA = await createOrderInOrg(request, superadminToken, orgA, `OrgA Line ${suffix}`)
      orderAId = orderA.orderId
      const orderB = await createOrderInOrg(request, superadminToken, orgB, `OrgB Line ${suffix}`)
      orderBId = orderB.orderId

      quoteAId = await createQuoteInOrg(request, superadminToken, orgA, `OrgA Quote Line ${suffix}`)
      quoteBId = await createQuoteInOrg(request, superadminToken, orgB, `OrgB Quote Line ${suffix}`)

      // Roles:
      // 1) sales features restricted strictly to orgB
      // 2) unrelated read feature across all organizations (including orgA)
      // 3) sales features restricted to explicitly empty organization list []
      const salesOrgBRoleName = `qa-sales-orgb-${suffix}`
      salesOrgBRoleId = await createRoleFixture(request, superadminToken, {
        name: salesOrgBRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesOrgBRoleId,
        features: [
          'sales.orders.manage',
          'sales.quotes.manage',
          'sales.settings.manage',
          'sales.documents.number.edit',
        ],
        organizations: [orgB],
      })

      const unrelatedAllRoleName = `qa-sales-unrelated-${suffix}`
      unrelatedAllRoleId = await createRoleFixture(request, superadminToken, {
        name: unrelatedAllRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrelatedAllRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const emptyScopeRoleName = `qa-sales-empty-${suffix}`
      emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: emptyScopeRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: [
          'sales.orders.manage',
          'sales.quotes.manage',
          'sales.settings.manage',
          'sales.documents.number.edit',
        ],
        organizations: [],
      })

      const password = `QaSalesScope!${suffix}9`

      // All three users have home organization orgA (so raw auth.orgId === orgA),
      // while none of them holds sales permissions in orgA.
      const orgBOnlyEmail = `qa-sales-orgb-${suffix}@example.test`
      orgBOnlyUserId = await createUserFixture(request, superadminToken, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgA,
        roles: [salesOrgBRoleName],
      })
      const orgBOnlyToken = await loginAsUser(orgBOnlyEmail, password)

      const dualRoleEmail = `qa-sales-dual-${suffix}@example.test`
      dualRoleUserId = await createUserFixture(request, superadminToken, {
        email: dualRoleEmail,
        password,
        organizationId: orgA,
        roles: [salesOrgBRoleName, unrelatedAllRoleName],
      })
      const dualRoleToken = await loginAsUser(dualRoleEmail, password)

      const emptyScopeEmail = `qa-sales-empty-${suffix}@example.test`
      emptyScopeUserId = await createUserFixture(request, superadminToken, {
        email: emptyScopeEmail,
        password,
        organizationId: orgA,
        roles: [emptyScopeRoleName],
      })
      const emptyScopeToken = await loginAsUser(emptyScopeEmail, password)

      // 1. Unauthenticated requests return 401 across all 4 routes (isolated context with empty cookie jar).
      await withCredentialIsolatedRequest(async (anon) => {
        const headers = { 'Content-Type': 'application/json' }
        expect((await anon.fetch('/api/sales/order-lines/batch', { method: 'POST', headers, data: { orderId: orderAId, lines: [] } })).status()).toBe(401)
        expect((await anon.fetch('/api/sales/quotes/convert', { method: 'POST', headers, data: { quoteId: quoteAId } })).status()).toBe(401)
        expect((await anon.fetch('/api/sales/document-numbers', { method: 'POST', headers, data: { kind: 'order' } })).status()).toBe(401)
        expect((await anon.fetch('/api/sales/settings/document-numbers', { method: 'GET' })).status()).toBe(401)
        expect((await anon.fetch('/api/sales/settings/document-numbers', { method: 'PUT', headers, data: { orderNumberFormat: 'X-{seq}', quoteNumberFormat: 'Q-{seq}' } })).status()).toBe(401)
      })

      // 2a. dualRoleUser holds unrelated access in orgA (home org) and sales features only in orgB:
      // selecting orgA must be rejected with 403 across all 4 routes.
      const batchDualOrgA = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: dualRoleToken,
        selectedOrgId: orgA,
        data: {
          orderId: orderAId,
          lines: [{ name: `Tampered ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
        },
      })
      expect(batchDualOrgA.status(), 'dualRoleUser batch on unauthorized home orgA must be 403').toBe(403)

      const convertDualOrgA = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/convert', {
        token: dualRoleToken,
        selectedOrgId: orgA,
        data: { quoteId: quoteAId },
      })
      expect(convertDualOrgA.status(), 'dualRoleUser convert on unauthorized home orgA must be 403').toBe(403)

      const docNumDualOrgA = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgA,
        data: { kind: 'order' },
      })
      expect(docNumDualOrgA.status(), 'dualRoleUser document-numbers on unauthorized home orgA must be 403').toBe(403)

      const getSettingsDualOrgA = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgA,
      })
      expect(getSettingsDualOrgA.status(), 'dualRoleUser GET settings/document-numbers on unauthorized home orgA must be 403').toBe(403)

      const putSettingsDualOrgA = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgA,
        data: { orderNumberFormat: `HACK-${suffix}-{seq}`, quoteNumberFormat: `HACKQ-${suffix}-{seq}` },
      })
      expect(putSettingsDualOrgA.status(), 'dualRoleUser PUT settings/document-numbers on unauthorized home orgA must be 403').toBe(403)

      // 2b. orgBOnlyUser (home orgA, allowed only orgB):
      // - Explicit selection of out-of-scope home orgA fails closed (403 or 422), never mutating orgA.
      // - Omitting om_selected_org cookie fails closed with 400 organization_scope_required (or 403), never falling back to raw auth.orgId (orgA).
      const batchOrgBOnlyOrgA = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: orgBOnlyToken,
        selectedOrgId: orgA,
        data: {
          orderId: orderAId,
          lines: [{ name: `TamperedOrgBOnly ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
        },
      })
      expect([403, 422]).toContain(batchOrgBOnlyOrgA.status())

      const convertOrgBOnlyOrgA = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/convert', {
        token: orgBOnlyToken,
        selectedOrgId: orgA,
        data: { quoteId: quoteAId },
      })
      expect([403, 422]).toContain(convertOrgBOnlyOrgA.status())

      const docNumOrgBOnlyOrgA = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/document-numbers', {
        token: orgBOnlyToken,
        selectedOrgId: orgA,
        data: { kind: 'order' },
      })
      expect([403, 422]).toContain(docNumOrgBOnlyOrgA.status())

      const getSettingsOrgBOnlyOrgA = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/document-numbers', {
        token: orgBOnlyToken,
        selectedOrgId: orgA,
      })
      expect([403, 422]).toContain(getSettingsOrgBOnlyOrgA.status())

      const putSettingsOrgBOnlyOrgA = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/document-numbers', {
        token: orgBOnlyToken,
        selectedOrgId: orgA,
        data: { orderNumberFormat: `HACK-${suffix}-{seq}`, quoteNumberFormat: `HACKQ-${suffix}-{seq}` },
      })
      expect([403, 422]).toContain(putSettingsOrgBOnlyOrgA.status())

      await withCredentialIsolatedRequest(async (isolated) => {
        const batchNoCookie = await apiRequest(isolated, 'POST', '/api/sales/order-lines/batch', {
          token: orgBOnlyToken,
          data: {
            orderId: orderAId,
            lines: [{ name: `NoCookie ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
          },
        })
        expect([400, 403]).toContain(batchNoCookie.status())
        if (batchNoCookie.status() === 400) {
          expect((await readJsonSafe<{ code?: string }>(batchNoCookie))?.code).toBe('organization_scope_required')
        }

        const convertNoCookie = await apiRequest(isolated, 'POST', '/api/sales/quotes/convert', {
          token: orgBOnlyToken,
          data: { quoteId: quoteAId },
        })
        expect([400, 403]).toContain(convertNoCookie.status())
        if (convertNoCookie.status() === 400) {
          expect((await readJsonSafe<{ code?: string }>(convertNoCookie))?.code).toBe('organization_scope_required')
        }

        const docNumNoCookie = await apiRequest(isolated, 'POST', '/api/sales/document-numbers', {
          token: orgBOnlyToken,
          data: { kind: 'order' },
        })
        expect(docNumNoCookie.status()).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(docNumNoCookie))?.code).toBe('organization_scope_required')

        const getSettingsNoCookie = await apiRequest(isolated, 'GET', '/api/sales/settings/document-numbers', {
          token: orgBOnlyToken,
        })
        expect([400, 403]).toContain(getSettingsNoCookie.status())
        if (getSettingsNoCookie.status() === 400) {
          expect((await readJsonSafe<{ code?: string }>(getSettingsNoCookie))?.code).toBe('organization_scope_required')
        }

        const putSettingsNoCookie = await apiRequest(isolated, 'PUT', '/api/sales/settings/document-numbers', {
          token: orgBOnlyToken,
          data: { orderNumberFormat: `NOC-${suffix}-{seq}`, quoteNumberFormat: `QNOC-${suffix}-{seq}` },
        })
        expect([400, 403]).toContain(putSettingsNoCookie.status())
        if (putSettingsNoCookie.status() === 400) {
          expect((await readJsonSafe<{ code?: string }>(putSettingsNoCookie))?.code).toBe('organization_scope_required')
        }
      })

      // 3. Selecting authorized orgB with mismatched body organizationId (orgA) or targeting orgA entities is denied.
      const batchBodyMismatch = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: {
          orderId: orderBId,
          organizationId: orgA,
          lines: [{ name: `Mismatch ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
        },
      })
      expect(batchBodyMismatch.status(), 'batch with mismatched body organizationId must return 403').toBe(403)

      const batchCrossOrder = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: {
          orderId: orderAId,
          lines: [{ name: `CrossOrder ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
        },
      })
      expect([403, 404]).toContain(batchCrossOrder.status())

      const convertBodyMismatch = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/convert', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: { quoteId: quoteBId, organizationId: orgA },
      })
      expect(convertBodyMismatch.status(), 'convert with mismatched body organizationId must return 403').toBe(403)

      const convertCrossQuote = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/convert', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: { quoteId: quoteAId },
      })
      expect([403, 404]).toContain(convertCrossQuote.status())

      const docNumCrossOrg = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: { kind: 'order', organizationId: orgA },
      })
      expect(docNumCrossOrg.status(), 'document-numbers targeting unauthorized orgA from orgB must return 403').toBe(403)

      const putSettingsMismatch = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: {
          organizationId: orgA,
          orderNumberFormat: `HACK-${suffix}-{seq}`,
          quoteNumberFormat: `HACKQ-${suffix}-{seq}`,
        },
      })
      expect(putSettingsMismatch.status(), 'PUT settings with mismatched body organizationId must return 403').toBe(403)

      // Confirm orgA order lines remain untouched.
      const orgALinesAfterDenials = await listOrderLineNames(request, superadminToken, orgA, orderAId)
      expect(orgALinesAfterDenials).toEqual([`OrgA Line ${suffix}`])

      // 4. Authorized orgB operations succeed for dualRoleUser (whose raw auth.orgId is orgA).
      const batchOrgB = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: {
          orderId: orderBId,
          lines: [{ name: `OrgB Batch Line ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 15, unitPriceGross: 18 }],
        },
      })
      expect(batchOrgB.status(), 'batch on authorized orgB should succeed').toBe(200)

      const docNumOrgB = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: { kind: 'order' },
      })
      expect(docNumOrgB.status(), 'document-numbers on authorized orgB should succeed').toBe(200)

      const getSettingsOrgB = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgB,
      })
      expect(getSettingsOrgB.status(), 'GET settings/document-numbers on authorized orgB should succeed').toBe(200)

      const putSettingsOrgB = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/document-numbers', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: {
          orderNumberFormat: `ORGB-${suffix}-{seq}`,
          quoteNumberFormat: `QORGB-${suffix}-{seq}`,
        },
      })
      expect(putSettingsOrgB.status(), 'PUT settings/document-numbers on authorized orgB should succeed').toBe(200)

      const convertOrgB = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/convert', {
        token: dualRoleToken,
        selectedOrgId: orgB,
        data: { quoteId: quoteBId },
      })
      expect(convertOrgB.status(), 'convert quote on authorized orgB should succeed').toBe(200)
      const convertedBody = await readJsonSafe<{ orderId?: string }>(convertOrgB)
      convertedOrderBId = expectId(convertedBody?.orderId, 'Converted order id in orgB')
      quoteBId = null

      // 5. Explicit __all__ fails closed with 400 organization_scope_required (never falls back to home org).
      const batchAll = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: {
          orderId: orderAId,
          lines: [{ name: `AllOrg ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
        },
      })
      expect(batchAll.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(batchAll))?.code).toBe('organization_scope_required')

      const convertAll = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/convert', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { quoteId: quoteAId },
      })
      expect(convertAll.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(convertAll))?.code).toBe('organization_scope_required')

      const docNumAll = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/document-numbers', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { kind: 'order' },
      })
      expect(docNumAll.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(docNumAll))?.code).toBe('organization_scope_required')

      const getSettingsAll = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/document-numbers', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(getSettingsAll.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(getSettingsAll))?.code).toBe('organization_scope_required')

      const putSettingsAll = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/document-numbers', {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { orderNumberFormat: 'ALL-{seq}', quoteNumberFormat: 'QALL-{seq}' },
      })
      expect(putSettingsAll.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(putSettingsAll))?.code).toBe('organization_scope_required')

      // 6. Stale / non-existent selected org returns 422 organization_selection_invalid; only GET expires cookie.
      const staleOrgId = randomUUID()
      const getSettingsStale = await apiRequestWithSelectedOrg(request, 'GET', '/api/sales/settings/document-numbers', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(getSettingsStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(getSettingsStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(getSettingsStale), 'GET 422 must expire stale om_selected_org cookie').toBe(true)

      const putSettingsStale = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/document-numbers', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { orderNumberFormat: 'STALE-{seq}', quoteNumberFormat: 'QSTALE-{seq}' },
      })
      expect(putSettingsStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(putSettingsStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(putSettingsStale), 'PUT 422 must not clear om_selected_org cookie').toBe(false)

      const batchStale = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: {
          orderId: orderAId,
          lines: [{ name: `Stale ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
        },
      })
      expect(batchStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(batchStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(batchStale), 'POST 422 must not clear om_selected_org cookie').toBe(false)

      const convertStale = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes/convert', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { quoteId: quoteAId },
      })
      expect(convertStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(convertStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(convertStale), 'POST 422 must not clear om_selected_org cookie').toBe(false)

      const docNumStale = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/document-numbers', {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { kind: 'order' },
      })
      expect(docNumStale.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(docNumStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(docNumStale), 'POST 422 must not clear om_selected_org cookie').toBe(false)

      // 7. Out-of-scope orgC for dualRoleUser fails closed (403 or 422).
      const batchOrgC = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: dualRoleToken,
        selectedOrgId: orgC,
        data: {
          orderId: orderAId,
          lines: [{ name: `OrgC ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
        },
      })
      expect([403, 422]).toContain(batchOrgC.status())

      // 8. Explicitly empty organizations: [] scope is denied with 403 across all 4 routes.
      await withCredentialIsolatedRequest(async (isolated) => {
        expect((await apiRequest(isolated, 'POST', '/api/sales/order-lines/batch', {
          token: emptyScopeToken,
          data: {
            orderId: orderAId,
            lines: [{ name: `Empty ${suffix}`, currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
          },
        })).status()).toBe(403)
        expect((await apiRequest(isolated, 'POST', '/api/sales/quotes/convert', {
          token: emptyScopeToken,
          data: { quoteId: quoteAId },
        })).status()).toBe(403)
        expect((await apiRequest(isolated, 'POST', '/api/sales/document-numbers', {
          token: emptyScopeToken,
          data: { kind: 'order' },
        })).status()).toBe(403)
        expect((await apiRequest(isolated, 'GET', '/api/sales/settings/document-numbers', {
          token: emptyScopeToken,
        })).status()).toBe(403)
        expect((await apiRequest(isolated, 'PUT', '/api/sales/settings/document-numbers', {
          token: emptyScopeToken,
          data: { orderNumberFormat: 'EMPTY-{seq}', quoteNumberFormat: 'QEMPTY-{seq}' },
        })).status()).toBe(403)
      })
    } finally {
      await deleteUserIfExists(request, superadminToken, orgBOnlyUserId)
      await deleteUserIfExists(request, superadminToken, dualRoleUserId)
      await deleteUserIfExists(request, superadminToken, emptyScopeUserId)
      await deleteRoleIfExists(request, superadminToken, salesOrgBRoleId)
      await deleteRoleIfExists(request, superadminToken, unrelatedAllRoleId)
      await deleteRoleIfExists(request, superadminToken, emptyScopeRoleId)

      if (originalOrgASettings) {
        await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/settings/document-numbers', {
          token: superadminToken,
          selectedOrgId: orgA,
          data: originalOrgASettings,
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
        if (convertedOrderBId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/sales/orders?id=${encodeURIComponent(convertedOrderBId)}`,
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
