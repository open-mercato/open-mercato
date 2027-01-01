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
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customers', 'eudr'],
}

const ALL_ORGS = '__all__'
const COMPANIES_PATH = '/api/customers/companies'
const PLOTS_PATH = '/api/eudr/plots'
const PLOTS_IMPORT_PATH = '/api/eudr/plots/import'
const PRODUCT_MAPPINGS_PATH = '/api/eudr/product-mappings'
const SUGGESTIONS_APPLY_PATH = '/api/eudr/product-mappings/suggestions/apply'
const STATEMENTS_PATH = '/api/eudr/statements'
const RISK_ASSESSMENTS_PATH = '/api/eudr/risk-assessments'

type CleanupState = {
  superadminToken: string | null
  riskAssessments: Array<{ id: string; organizationId: string }>
  statements: Array<{ id: string; organizationId: string }>
  suppliers: Array<{ id: string; organizationId: string }>
  productIds: Array<{ productId: string; organizationId: string }>
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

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

function buildPlotImportPayload(
  supplierEntityId: string,
  plotName: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    supplierEntityId,
    defaultCountry: 'CI',
    featureCollection: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: plotName, Area: 1.5 },
          geometry: { type: 'Point', coordinates: [-3.987654, 5.123456] },
        },
      ],
    },
    ...extra,
  }
}

async function createCompanyInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  displayName: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', COMPANIES_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { displayName },
  })
  expect(res.status(), `create company in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(res)
  return expectId(body?.entityId ?? body?.id, 'created company id')
}

async function createScopedRecord(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', path, {
    token,
    selectedOrgId: organizationId,
    data,
  })
  expect(res.status(), `POST ${path} in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, `created ${path} id`)
}

async function listPlotsBySupplierInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  supplierEntityId: string,
): Promise<Array<{ id: string; name?: string | null }>> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${PLOTS_PATH}?supplierEntityId=${encodeURIComponent(supplierEntityId)}&pageSize=100`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id: string; name?: string | null }> }>(res)
  return body?.items ?? []
}

async function listMappingsByProductInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  productId: string,
): Promise<Array<{ id: string; productId?: string | null }>> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${PRODUCT_MAPPINGS_PATH}?productId=${encodeURIComponent(productId)}&pageSize=100`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id: string; productId?: string | null }> }>(res)
  return body?.items ?? []
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (cleanup.superadminToken) {
    for (const entry of [...cleanup.productIds].reverse()) {
      const mappings = await listMappingsByProductInOrg(
        request,
        cleanup.superadminToken,
        entry.organizationId,
        entry.productId,
      ).catch(() => [])
      for (const mapping of mappings) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `${PRODUCT_MAPPINGS_PATH}?id=${encodeURIComponent(mapping.id)}`,
          { token: cleanup.superadminToken, selectedOrgId: entry.organizationId },
        ).catch(() => undefined)
      }
    }
    for (const supplier of [...cleanup.suppliers].reverse()) {
      const plots = await listPlotsBySupplierInOrg(
        request,
        cleanup.superadminToken,
        supplier.organizationId,
        supplier.id,
      ).catch(() => [])
      for (const plot of plots) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `${PLOTS_PATH}?id=${encodeURIComponent(plot.id)}`,
          { token: cleanup.superadminToken, selectedOrgId: supplier.organizationId },
        ).catch(() => undefined)
      }
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${COMPANIES_PATH}?id=${encodeURIComponent(supplier.id)}`,
        { token: cleanup.superadminToken, selectedOrgId: supplier.organizationId },
      ).catch(() => undefined)
    }
    for (const risk of [...cleanup.riskAssessments].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${RISK_ASSESSMENTS_PATH}?id=${encodeURIComponent(risk.id)}`,
        { token: cleanup.superadminToken, selectedOrgId: risk.organizationId },
      ).catch(() => undefined)
    }
    for (const statement of [...cleanup.statements].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${STATEMENTS_PATH}?id=${encodeURIComponent(statement.id)}`,
        { token: cleanup.superadminToken, selectedOrgId: statement.organizationId },
      ).catch(() => undefined)
    }
  }
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const organizationId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

/**
 * TC-EUDR-AUTHORIZED-ORG-SCOPE: Enforce authorized organization scope on EUDR API routes.
 *
 * Verifies against the live app:
 * 1. Unauthenticated callers receive 401 on plots/import, product-mappings/suggestions/apply, and statements.
 * 2. A user whose home org is orgA but who holds EUDR permissions only in orgB can import plots,
 *    apply mapping suggestions, and read statements+latestRisk in orgB, and is denied (403) in orgA.
 * 3. Cross-org body organizationId/tenantId overrides are rejected with 403 on plots/import and suggestions/apply.
 * 4. Explicit om_selected_org=__all__ fails closed with 400 organization_scope_required (zero auth.orgId fallback).
 * 5. Stale/non-existent om_selected_org fails closed with 422 organization_selection_invalid without clearing
 *    the cookie on POST writes, while GET /api/eudr/statements returns 422 and expires the stale cookie.
 * 6. Explicitly empty organizations: [] scope fails closed with 403 across all three routes.
 */
test.describe('TC-EUDR-AUTHORIZED-ORG-SCOPE: EUDR authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces cross-org isolation, 422 stale selection, 403 empty/unauthorized/body-mismatch, and 400 __all__ rejection', async ({ request }) => {
    const cleanup: CleanupState = {
      superadminToken: null,
      riskAssessments: [],
      statements: [],
      suppliers: [],
      productIds: [],
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, 'superadmin'))
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)
      expectId(tenantId, 'Superadmin token should carry tenantId')

      const stamp = randomUUID().slice(0, 8)
      const searchMarker = `TCEUDRSCOPE-${stamp}`
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA EudrScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA EudrScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA EudrScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      const supplierA = await createCompanyInOrg(request, superadminToken, orgA, `QA EudrSupplierA ${stamp}`)
      cleanup.suppliers.push({ id: supplierA, organizationId: orgA })
      const supplierB = await createCompanyInOrg(request, superadminToken, orgB, `QA EudrSupplierB ${stamp}`)
      cleanup.suppliers.push({ id: supplierB, organizationId: orgB })

      const statementA = await createScopedRecord(request, superadminToken, orgA, STATEMENTS_PATH, {
        title: `${searchMarker} OrgA Statement`,
        commodity: 'cocoa',
        quantityKg: 10,
      })
      cleanup.statements.push({ id: statementA, organizationId: orgA })
      const riskA = await createScopedRecord(request, superadminToken, orgA, RISK_ASSESSMENTS_PATH, {
        statementId: statementA,
        criteria: {},
        conclusion: 'non_negligible',
      })
      cleanup.riskAssessments.push({ id: riskA, organizationId: orgA })

      const statementB = await createScopedRecord(request, superadminToken, orgB, STATEMENTS_PATH, {
        title: `${searchMarker} OrgB Statement`,
        commodity: 'coffee',
        quantityKg: 20,
      })
      cleanup.statements.push({ id: statementB, organizationId: orgB })
      const riskB = await createScopedRecord(request, superadminToken, orgB, RISK_ASSESSMENTS_PATH, {
        statementId: statementB,
        criteria: {},
        conclusion: 'non_negligible',
      })
      cleanup.riskAssessments.push({ id: riskB, organizationId: orgB })

      const productOrgB = randomUUID()
      const productDenied = randomUUID()
      cleanup.productIds.push(
        { productId: productOrgB, organizationId: orgB },
        { productId: productOrgB, organizationId: orgA },
        { productId: productDenied, organizationId: orgA },
        { productId: productDenied, organizationId: orgB },
      )

      const eudrFeatures = [
        'eudr.plots.view',
        'eudr.plots.manage',
        'eudr.mappings.view',
        'eudr.mappings.manage',
        'eudr.statements.view',
        'eudr.statements.manage',
        'eudr.risk.view',
      ]

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-eudr-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-eudr-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA EudrScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      const roleHomeNonEudr = await createScopedRole('home-noneudr', ['directory.organizations.view'], [orgA])
      const roleOrgBEudr = await createScopedRole('orgb-eudr', eudrFeatures, [orgB])
      const roleBothOrgsEudr = await createScopedRole('both-eudr', eudrFeatures, [orgA, orgB])
      const roleEmptyScope = await createScopedRole('empty-eudr', eudrFeatures, [])

      const userOrgBOnly = await createScopedUser('orgb-only', orgA, [roleHomeNonEudr, roleOrgBEudr])
      const userBothOrgs = await createScopedUser('both-orgs', orgA, [roleBothOrgsEudr])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])

      // 1. Unauthenticated callers receive 401.
      expect((await request.post(PLOTS_IMPORT_PATH, { data: buildPlotImportPayload(supplierA, `Unauth ${stamp}`) })).status()).toBe(401)
      expect(
        (await request.post(SUGGESTIONS_APPLY_PATH, {
          data: { items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801' }] },
        })).status(),
      ).toBe(401)
      expect((await request.get(STATEMENTS_PATH)).status()).toBe(401)

      // 2. Authorized orgB writes and reads succeed for user whose home org is orgA.
      const plotNameB = `QA PlotB ${stamp}`
      const importOrgB = await apiRequestWithSelectedOrg(request, 'POST', PLOTS_IMPORT_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: buildPlotImportPayload(supplierB, plotNameB),
      })
      expect(importOrgB.status(), 'plots/import in authorized orgB should return 200').toBe(200)
      expect(await readJsonSafe<{ created?: number; failed?: unknown[] }>(importOrgB)).toEqual({
        created: 1,
        failed: [],
      })
      const orgBPlots = await listPlotsBySupplierInOrg(request, superadminToken, orgB, supplierB)
      expect(orgBPlots.map((row) => row.name)).toContain(plotNameB)
      expect(await listPlotsBySupplierInOrg(request, superadminToken, orgA, supplierB)).toEqual([])

      const applyOrgB = await apiRequestWithSelectedOrg(request, 'POST', SUGGESTIONS_APPLY_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { items: [{ productId: productOrgB, commodity: 'cocoa', hsCode: '1801' }] },
      })
      expect(applyOrgB.status(), 'suggestions/apply in authorized orgB should return 200').toBe(200)
      expect(await readJsonSafe<{ created?: number; failed?: unknown[] }>(applyOrgB)).toEqual({
        created: 1,
        failed: [],
      })
      expect((await listMappingsByProductInOrg(request, superadminToken, orgB, productOrgB)).length).toBe(1)
      expect((await listMappingsByProductInOrg(request, superadminToken, orgA, productOrgB)).length).toBe(0)

      const statementsOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${STATEMENTS_PATH}?search=${encodeURIComponent(searchMarker)}`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(statementsOrgB.status()).toBe(200)
      const statementsOrgBBody = await readJsonSafe<{
        items?: Array<{ id?: string; latestRisk?: { conclusion?: string } | null }>
      }>(statementsOrgB)
      expect((statementsOrgBBody?.items ?? []).map((item) => item.id)).toEqual([statementB])
      expect(statementsOrgBBody?.items?.[0]?.latestRisk).toMatchObject({ conclusion: 'non_negligible' })

      // 3. Selecting unauthorized home orgA is denied (403) across all three routes.
      const importHomeOrgA = await apiRequestWithSelectedOrg(request, 'POST', PLOTS_IMPORT_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgA,
        data: buildPlotImportPayload(supplierA, `Denied HomeOrgA ${stamp}`),
      })
      expect(importHomeOrgA.status(), 'plots/import in unauthorized home orgA must be denied').toBe(403)
      expect(await listPlotsBySupplierInOrg(request, superadminToken, orgA, supplierA)).toEqual([])

      const applyHomeOrgA = await apiRequestWithSelectedOrg(request, 'POST', SUGGESTIONS_APPLY_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgA,
        data: { items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801' }] },
      })
      expect(applyHomeOrgA.status(), 'suggestions/apply in unauthorized home orgA must be denied').toBe(403)
      expect(await listMappingsByProductInOrg(request, superadminToken, orgA, productDenied)).toEqual([])

      const statementsHomeOrgA = await apiRequestWithSelectedOrg(request, 'GET', STATEMENTS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgA,
      })
      expect(statementsHomeOrgA.status(), 'statements in unauthorized home orgA must be denied').toBe(403)

      // 4. Cross-org body organizationId/tenantId override is rejected with 403.
      const importCrossOrgBody = await apiRequestWithSelectedOrg(request, 'POST', PLOTS_IMPORT_PATH, {
        token: userBothOrgs.token,
        selectedOrgId: orgB,
        data: buildPlotImportPayload(supplierA, `CrossOrg Body ${stamp}`, { organizationId: orgA }),
      })
      expect(importCrossOrgBody.status(), 'plots/import cross-org body override must return 403').toBe(403)
      expect(await listPlotsBySupplierInOrg(request, superadminToken, orgA, supplierA)).toEqual([])

      const applyCrossOrgBody = await apiRequestWithSelectedOrg(request, 'POST', SUGGESTIONS_APPLY_PATH, {
        token: userBothOrgs.token,
        selectedOrgId: orgB,
        data: {
          organizationId: orgA,
          items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801' }],
        },
      })
      expect(applyCrossOrgBody.status(), 'suggestions/apply cross-org body override must return 403').toBe(403)
      expect(await listMappingsByProductInOrg(request, superadminToken, orgA, productDenied)).toEqual([])

      const applyCrossOrgItemBody = await apiRequestWithSelectedOrg(request, 'POST', SUGGESTIONS_APPLY_PATH, {
        token: userBothOrgs.token,
        selectedOrgId: orgB,
        data: {
          items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801', organizationId: orgA }],
        },
      })
      expect(applyCrossOrgItemBody.status(), 'suggestions/apply item-level cross-org override must return 403').toBe(403)

      // 5. Explicit om_selected_org=__all__ fails closed with 400 organization_scope_required (zero auth.orgId fallback).
      for (const actor of [
        { label: 'userBothOrgs', token: userBothOrgs.token },
        { label: 'superadmin', token: superadminToken },
      ]) {
        const importAll = await apiRequestWithSelectedOrg(request, 'POST', PLOTS_IMPORT_PATH, {
          token: actor.token,
          selectedOrgId: ALL_ORGS,
          data: buildPlotImportPayload(supplierA, `AllOrgs ${actor.label} ${stamp}`),
        })
        expect(importAll.status(), `${actor.label} plots/import under __all__ must return 400`).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(importAll))?.code).toBe('organization_scope_required')

        const applyAll = await apiRequestWithSelectedOrg(request, 'POST', SUGGESTIONS_APPLY_PATH, {
          token: actor.token,
          selectedOrgId: ALL_ORGS,
          data: { items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801' }] },
        })
        expect(applyAll.status(), `${actor.label} suggestions/apply under __all__ must return 400`).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(applyAll))?.code).toBe('organization_scope_required')
      }
      expect(await listPlotsBySupplierInOrg(request, superadminToken, orgA, supplierA)).toEqual([])
      expect(await listMappingsByProductInOrg(request, superadminToken, orgA, productDenied)).toEqual([])

      // 6. Stale / non-existent selected org fails closed with 422 organization_selection_invalid.
      const staleOrgId = randomUUID()
      const importStale = await apiRequestWithSelectedOrg(request, 'POST', PLOTS_IMPORT_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: buildPlotImportPayload(supplierA, `Stale ${stamp}`),
      })
      expect(importStale.status(), 'plots/import with stale org selection must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(importStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(importStale), 'POST plots/import 422 must not clear om_selected_org cookie').toBe(false)

      const applyStale = await apiRequestWithSelectedOrg(request, 'POST', SUGGESTIONS_APPLY_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801' }] },
      })
      expect(applyStale.status(), 'suggestions/apply with stale org selection must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(applyStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(applyStale), 'POST suggestions/apply 422 must not clear om_selected_org cookie').toBe(false)

      const statementsStale = await apiRequestWithSelectedOrg(request, 'GET', STATEMENTS_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(statementsStale.status(), 'GET statements with stale org selection must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(statementsStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(statementsStale), 'GET statements 422 must expire stale om_selected_org cookie').toBe(true)

      // Out-of-scope orgC for userBothOrgs fails closed (403 or 422, never mutates orgA).
      const importOutOfScope = await apiRequestWithSelectedOrg(request, 'POST', PLOTS_IMPORT_PATH, {
        token: userBothOrgs.token,
        selectedOrgId: orgC,
        data: buildPlotImportPayload(supplierA, `OutOfScope ${stamp}`),
      })
      expect([403, 422]).toContain(importOutOfScope.status())
      expect(await listPlotsBySupplierInOrg(request, superadminToken, orgA, supplierA)).toEqual([])

      const applyOutOfScope = await apiRequestWithSelectedOrg(request, 'POST', SUGGESTIONS_APPLY_PATH, {
        token: userBothOrgs.token,
        selectedOrgId: orgC,
        data: { items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801' }] },
      })
      expect([403, 422]).toContain(applyOutOfScope.status())
      expect(await listMappingsByProductInOrg(request, superadminToken, orgA, productDenied)).toEqual([])

      // 7. Empty organizations: [] scope is denied with 403 across all three routes.
      const importEmpty = await apiRequest(request, 'POST', PLOTS_IMPORT_PATH, {
        token: userEmptyScope.token,
        data: buildPlotImportPayload(supplierA, `EmptyScope ${stamp}`),
      })
      expect(importEmpty.status(), 'plots/import with empty org scope must return 403').toBe(403)

      const applyEmpty = await apiRequest(request, 'POST', SUGGESTIONS_APPLY_PATH, {
        token: userEmptyScope.token,
        data: { items: [{ productId: productDenied, commodity: 'cocoa', hsCode: '1801' }] },
      })
      expect(applyEmpty.status(), 'suggestions/apply with empty org scope must return 403').toBe(403)

      const statementsEmpty = await apiRequest(request, 'GET', STATEMENTS_PATH, {
        token: userEmptyScope.token,
      })
      expect(statementsEmpty.status(), 'statements with empty org scope must return 403').toBe(403)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
