import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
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
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'documents'],
}

/**
 * TC-DOCUMENTS-ORG-SCOPE: Authorized organization scope enforcement in /api/documents
 *
 * Verifies:
 * 1. Org-restricted caller (home Org A unauthorized, granted Org B only):
 *    - Selected Org B is authorized for GET and POST; sees only Org B documents.
 *    - Request with no org cookie resolves to authorized Org B and never leaks Org A documents.
 *    - Explicit home Org A or stale/nonexistent `om_selected_org` fails closed with 422
 *      (`organization_selection_invalid`), clears stale cookie on GET, and does not set cookie on POST.
 * 2. Explicitly empty organization scope (`organizations: []`) fails closed with 403 on GET and POST.
 * 3. Tenant-wide non-superadmin selecting `__all__` fails closed with 400
 *    (`organization_scope_required`) instead of falling back to home `auth.orgId`.
 * 4. Superadmin viewing a foreign tenant with `om_selected_org=__all__` fails closed with 400
 *    (`organization_scope_required`), succeeds when selecting a valid foreign org, and fails closed
 *    with 422 (`organization_selection_invalid`) on a nonexistent org selection.
 */

const BASE_URL = process.env.BASE_URL?.trim() || null
const DOCUMENTS_PATH = '/api/documents'
const ALL_ORGS = '__all__'
const DOCUMENT_FEATURES = [
  'documents.view',
  'documents.create',
  'documents.edit',
  'documents.delete',
]

function resolveUrl(path: string): string {
  return BASE_URL ? `${BASE_URL}${path}` : path
}

type CreatedDoc = { id: string; updatedAt: string; organizationId: string; tenantId?: string }

type Cleanup = {
  superadminToken: string | null
  documents: CreatedDoc[]
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
  tenantIds: string[]
}

async function createTenantFixture(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token,
    data: { name },
  })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  return expectId(body?.id, 'tenant id')
}

async function createScopedUser(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: {
    label: string
    tenantId: string
    homeOrganizationId: string
    aclOrganizations: string[] | null
  },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const roleId = await createRoleFixture(request, superadminToken, {
    name: `TC-DOC-SCOPE ${input.label} ${stamp}`,
    tenantId: input.tenantId,
  })
  cleanup.roleIds.push(roleId)
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: DOCUMENT_FEATURES,
    organizations: input.aclOrganizations,
  })
  const email = `tc-doc-org-scope-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(16).toString('hex')}`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: [roleId],
    name: `TC Doc Scope ${input.label}`,
  })
  cleanup.userIds.push(userId)
  const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
  return { userId, token }
}

async function createDocInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  title: string,
): Promise<CreatedDoc> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', DOCUMENTS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { title, folderId: null },
  })
  const body = await readJsonSafe<{ id?: string; updatedAt?: string }>(response)
  expect(response.status(), `POST ${DOCUMENTS_PATH} in org ${organizationId} should return 201`).toBe(201)
  return {
    id: expectId(body?.id, 'document id'),
    updatedAt: expectId(body?.updatedAt, 'document updatedAt'),
    organizationId,
  }
}

async function deleteDocIfExists(
  request: APIRequestContext,
  superadminToken: string | null,
  doc: CreatedDoc,
): Promise<void> {
  if (!superadminToken) return
  const cookies = [
    ...(doc.tenantId ? [`om_selected_tenant=${doc.tenantId}`] : []),
    `om_selected_org=${doc.organizationId}`,
  ].join('; ')
  await request.fetch(resolveUrl(`${DOCUMENTS_PATH}/${encodeURIComponent(doc.id)}`), {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${superadminToken}`,
      Cookie: cookies,
      [OPTIMISTIC_LOCK_HEADER_NAME]: doc.updatedAt,
    },
  }).catch(() => undefined)
}

test.describe('TC-DOCUMENTS-ORG-SCOPE: authorized organization scope in documents API', () => {
  test('enforces authorized organization scope and blocks home-org bypass across GET and POST', async ({ request }) => {
    const stamp = randomUUID().slice(0, 8)
    const cleanup: Cleanup = {
      superadminToken: null,
      documents: [],
      userIds: [],
      roleIds: [],
      organizationIds: [],
      tenantIds: [],
    }

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)

      const orgAId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-DOC-SCOPE Org A ${stamp}`,
      })
      cleanup.organizationIds.push(orgAId)
      const orgBId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-DOC-SCOPE Org B ${stamp}`,
      })
      cleanup.organizationIds.push(orgBId)

      const foreignTenantId = await createTenantFixture(request, superadminToken, `TC-DOC-SCOPE Foreign ${stamp}`)
      cleanup.tenantIds.push(foreignTenantId)
      const foreignOrgId = await createOrganizationFixture(request, superadminToken, {
        tenantId: foreignTenantId,
        name: `TC-DOC-SCOPE Foreign Org ${stamp}`,
      })
      cleanup.organizationIds.push(foreignOrgId)

      // Seed one document in Org A and one in Org B as superadmin with explicit org selection.
      const orgADoc = await createDocInOrg(request, superadminToken, orgAId, `Org A Secret ${stamp}`)
      cleanup.documents.push(orgADoc)
      const orgBDoc = await createDocInOrg(request, superadminToken, orgBId, `Org B Shared ${stamp}`)
      cleanup.documents.push(orgBDoc)

      // 1. Restricted user: home org is Org A, ACL grants ONLY Org B.
      const restrictedUser = await createScopedUser(request, superadminToken, cleanup, {
        label: 'restricted',
        tenantId,
        homeOrganizationId: orgAId,
        aclOrganizations: [orgBId],
      })

      // 1a. Selected Org B is authorized for GET and POST; never exposes Org A doc.
      const orgBListRes = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: restrictedUser.token,
        selectedOrgId: orgBId,
      })
      expect(orgBListRes.status(), 'GET with authorized Org B should succeed').toBe(200)
      const orgBListBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(orgBListRes)
      const orgBIds = (orgBListBody?.items ?? []).map((item) => item.id)
      expect(orgBIds).not.toContain(orgADoc.id)

      const createdInOrgB = await createDocInOrg(
        request,
        restrictedUser.token,
        orgBId,
        `Restricted Created Org B ${stamp}`,
      )
      cleanup.documents.push(createdInOrgB)

      // Verify the newly created doc appears in Org B and NOT in Org A.
      const orgBVerifyRes = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: restrictedUser.token,
        selectedOrgId: orgBId,
      })
      expect(orgBVerifyRes.status()).toBe(200)
      const orgBVerifyBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(orgBVerifyRes)
      expect((orgBVerifyBody?.items ?? []).map((item) => item.id)).toContain(createdInOrgB.id)

      const orgASuperadminList = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: superadminToken,
        selectedOrgId: orgAId,
      })
      expect(orgASuperadminList.status()).toBe(200)
      const orgASuperadminBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(orgASuperadminList)
      expect((orgASuperadminBody?.items ?? []).map((item) => item.id)).not.toContain(createdInOrgB.id)

      // 1b. No org cookie: must resolve to authorized Org B, NEVER home Org A.
      const noCookieListRes = await apiRequest(request, 'GET', DOCUMENTS_PATH, {
        token: restrictedUser.token,
        headers: { Cookie: '' },
      })
      expect(noCookieListRes.status(), 'GET with no cookie resolves within authorized Org B').toBe(200)
      const noCookieListBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(noCookieListRes)
      const noCookieIds = (noCookieListBody?.items ?? []).map((item) => item.id)
      expect(noCookieIds).toContain(createdInOrgB.id)
      expect(noCookieIds).not.toContain(orgADoc.id)

      const crossOrgReadRes = await apiRequest(request, 'GET', `${DOCUMENTS_PATH}/${encodeURIComponent(orgADoc.id)}`, {
        token: restrictedUser.token,
        headers: { Cookie: '' },
      })
      expect([403, 404], 'cross-org detail read of home Org A doc must be denied').toContain(crossOrgReadRes.status())

      // 1c. Explicit home Org A selection (unauthorized): 422 organization_selection_invalid + cookie clear on GET only.
      const homeOrgGetRes = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: restrictedUser.token,
        selectedOrgId: orgAId,
      })
      expect(homeOrgGetRes.status(), 'GET selecting unauthorized home Org A must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(homeOrgGetRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(homeOrgGetRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const homeOrgPostRes = await apiRequestWithSelectedOrg(request, 'POST', DOCUMENTS_PATH, {
        token: restrictedUser.token,
        selectedOrgId: orgAId,
        data: { title: `Should Fail Org A ${stamp}`, folderId: null },
      })
      expect(homeOrgPostRes.status(), 'POST selecting unauthorized home Org A must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(homeOrgPostRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(homeOrgPostRes.headers()['set-cookie']).toBeUndefined()

      // 1d. Stale/nonexistent org cookie: 422 organization_selection_invalid + cookie clear on GET only.
      const nonexistentOrgId = randomUUID()
      const staleGetRes = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: restrictedUser.token,
        selectedOrgId: nonexistentOrgId,
      })
      expect(staleGetRes.status(), 'GET with nonexistent org cookie must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(staleGetRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(staleGetRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const stalePostRes = await apiRequestWithSelectedOrg(request, 'POST', DOCUMENTS_PATH, {
        token: restrictedUser.token,
        selectedOrgId: nonexistentOrgId,
        data: { title: `Should Fail Stale ${stamp}`, folderId: null },
      })
      expect(stalePostRes.status(), 'POST with nonexistent org cookie must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(stalePostRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(stalePostRes.headers()['set-cookie']).toBeUndefined()

      // 2. Empty org scope (`organizations: []`): 403 Forbidden on GET and POST.
      const emptyScopeUser = await createScopedUser(request, superadminToken, cleanup, {
        label: 'empty',
        tenantId,
        homeOrganizationId: orgAId,
        aclOrganizations: [],
      })

      const emptyGetNoCookie = await apiRequest(request, 'GET', DOCUMENTS_PATH, {
        token: emptyScopeUser.token,
        headers: { Cookie: '' },
      })
      expect(emptyGetNoCookie.status(), 'empty org scope GET must return 403').toBe(403)

      const emptyGetWithCookie = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: emptyScopeUser.token,
        selectedOrgId: orgAId,
      })
      expect(emptyGetWithCookie.status(), 'empty org scope GET with cookie must return 403').toBe(403)

      const emptyPostRes = await apiRequest(request, 'POST', DOCUMENTS_PATH, {
        token: emptyScopeUser.token,
        headers: { Cookie: '' },
        data: { title: `Should Fail Empty ${stamp}`, folderId: null },
      })
      expect(emptyPostRes.status(), 'empty org scope POST must return 403').toBe(403)

      // 3. Unrestricted non-superadmin selecting __all__: 400 organization_scope_required (no home-org fallback).
      const tenantWideUser = await createScopedUser(request, superadminToken, cleanup, {
        label: 'tenant-wide',
        tenantId,
        homeOrganizationId: orgAId,
        aclOrganizations: null,
      })

      const tenantWideAllGet = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: tenantWideUser.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(tenantWideAllGet.status(), 'unrestricted non-superadmin __all__ GET must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(tenantWideAllGet)).toMatchObject({
        code: 'organization_scope_required',
      })

      const tenantWideAllPost = await apiRequestWithSelectedOrg(request, 'POST', DOCUMENTS_PATH, {
        token: tenantWideUser.token,
        selectedOrgId: ALL_ORGS,
        data: { title: `Should Fail All ${stamp}`, folderId: null },
      })
      expect(tenantWideAllPost.status(), 'unrestricted non-superadmin __all__ POST must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(tenantWideAllPost)).toMatchObject({
        code: 'organization_scope_required',
      })

      // 4. Superadmin All-Organizations 400 on foreign tenant, 200 on selected foreign org, 422 on stale selection.
      const foreignAllHeaders = {
        Cookie: `om_selected_tenant=${foreignTenantId}; om_selected_org=${ALL_ORGS}`,
      }
      const superadminForeignAllGet = await apiRequest(request, 'GET', DOCUMENTS_PATH, {
        token: superadminToken,
        headers: foreignAllHeaders,
      })
      expect(superadminForeignAllGet.status(), 'superadmin foreign tenant __all__ GET must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(superadminForeignAllGet)).toMatchObject({
        code: 'organization_scope_required',
      })

      const superadminForeignAllPost = await apiRequest(request, 'POST', DOCUMENTS_PATH, {
        token: superadminToken,
        headers: foreignAllHeaders,
        data: { title: `Should Fail Foreign All ${stamp}`, folderId: null },
      })
      expect(superadminForeignAllPost.status(), 'superadmin foreign tenant __all__ POST must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(superadminForeignAllPost)).toMatchObject({
        code: 'organization_scope_required',
      })

      const superadminForeignSelectedGet = await apiRequest(request, 'GET', DOCUMENTS_PATH, {
        token: superadminToken,
        headers: {
          Cookie: `om_selected_tenant=${foreignTenantId}; om_selected_org=${foreignOrgId}`,
        },
      })
      expect(superadminForeignSelectedGet.status(), 'superadmin foreign tenant selected org GET must return 200').toBe(200)

      const superadminStaleGet = await apiRequestWithSelectedOrg(request, 'GET', DOCUMENTS_PATH, {
        token: superadminToken,
        selectedOrgId: nonexistentOrgId,
      })
      expect(superadminStaleGet.status(), 'superadmin nonexistent org GET must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(superadminStaleGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(superadminStaleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const superadminStalePost = await apiRequestWithSelectedOrg(request, 'POST', DOCUMENTS_PATH, {
        token: superadminToken,
        selectedOrgId: nonexistentOrgId,
        data: { title: `Should Fail Superadmin Stale ${stamp}`, folderId: null },
      })
      expect(superadminStalePost.status(), 'superadmin nonexistent org POST must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(superadminStalePost)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(superadminStalePost.headers()['set-cookie']).toBeUndefined()

      // 5. Unauthenticated GET and POST must fail with 401.
      await withCredentialIsolatedRequest(async (anonymous) => {
        const anonGet = await anonymous.get(resolveUrl(DOCUMENTS_PATH))
        expect(anonGet.status(), 'unauthenticated GET must return 401').toBe(401)
        const anonPost = await anonymous.post(resolveUrl(DOCUMENTS_PATH), {
          data: { title: `Anon ${stamp}`, folderId: null },
        })
        expect(anonPost.status(), 'unauthenticated POST must return 401').toBe(401)
      })
    } finally {
      for (const doc of [...cleanup.documents].reverse()) {
        await deleteDocIfExists(request, cleanup.superadminToken, doc)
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
      for (const tenantId of [...cleanup.tenantIds].reverse()) {
        await deleteGeneralEntityIfExists(request, cleanup.superadminToken, '/api/directory/tenants', tenantId)
      }
    }
  })
})
