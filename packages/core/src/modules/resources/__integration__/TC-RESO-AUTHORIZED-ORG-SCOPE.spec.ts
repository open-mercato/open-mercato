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
  dependsOnModules: ['auth', 'directory', 'resources'],
}

const ALL_ORGS = '__all__'

type CleanupState = {
  superadminToken: string | null
  resources: Array<{ id: string; organizationId: string }>
  resourceTypes: Array<{ id: string; organizationId: string }>
  tags: Array<{ id: string; organizationId: string }>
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

async function createResourceInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  name: string,
  resourceTypeId?: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/resources/resources', {
    token,
    selectedOrgId: organizationId,
    data: { name, ...(resourceTypeId ? { resourceTypeId } : {}) },
  })
  expect(res.status(), `create resource in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  expectId(body?.id, 'created resource id')
  return body!.id!
}

async function createResourceTypeInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  name: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/resources/resource-types', {
    token,
    selectedOrgId: organizationId,
    data: { name },
  })
  expect(res.status(), `create resource type in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  expectId(body?.id, 'created resource type id')
  return body!.id!
}

async function createTagInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  label: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/resources/tags', {
    token,
    selectedOrgId: organizationId,
    data: { label },
  })
  expect(res.status(), `create tag in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  expectId(body?.id, 'created tag id')
  return body!.id!
}

async function readResourceTagIds(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  resourceId: string,
): Promise<string[]> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/resources/resources?ids=${encodeURIComponent(resourceId)}`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; tags?: Array<{ id?: string }> }> }>(res)
  const item = (body?.items ?? []).find((entry) => entry.id === resourceId)
  const tags = Array.isArray(item?.tags) ? item!.tags : []
  return tags
    .map((tag) => (typeof tag?.id === 'string' ? tag.id : null))
    .filter((id): id is string => typeof id === 'string')
    .sort((a, b) => a.localeCompare(b))
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (cleanup.superadminToken) {
    for (const tag of [...cleanup.tags].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/resources/tags?id=${encodeURIComponent(tag.id)}`,
        { token: cleanup.superadminToken, selectedOrgId: tag.organizationId },
      ).catch(() => undefined)
    }
    for (const resource of [...cleanup.resources].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/resources/resources?id=${encodeURIComponent(resource.id)}`,
        { token: cleanup.superadminToken, selectedOrgId: resource.organizationId },
      ).catch(() => undefined)
    }
    for (const resourceType of [...cleanup.resourceTypes].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/resources/resource-types?id=${encodeURIComponent(resourceType.id)}`,
        { token: cleanup.superadminToken, selectedOrgId: resourceType.organizationId },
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
 * TC-RESO-AUTHORIZED-ORG-SCOPE: Enforce authorized organization scope on resources API routes.
 *
 * Verifies against the live app:
 * 1. A user whose home org is orgA but who holds resources.manage_resources only in orgB
 *    can assign/unassign tags on orgB resources when orgB is selected, and is denied (403)
 *    when targeting home orgA or overriding body organizationId to orgA.
 * 2. Under om_selected_org=__all__, tag assign and unassign fail closed with 400
 *    organization_scope_required rather than falling back to home auth.orgId.
 * 3. A stale/non-existent or out-of-scope om_selected_org fails closed with 422
 *    organization_selection_invalid on tag assign/unassign (never clearing cookie on POST)
 *    and clears the stale cookie on GET /api/resources/resources.
 * 4. A user with explicitly empty organizations: [] scope is denied with 403 across
 *    resource tag assign/unassign and resource list routes.
 */
test.describe('TC-RESO-AUTHORIZED-ORG-SCOPE: resources authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces cross-org isolation, 422 stale selection, 403 empty/unauthorized scope, and 400 __all__ rejection', async ({ request }) => {
    const cleanup: CleanupState = {
      superadminToken: null,
      resources: [],
      resourceTypes: [],
      tags: [],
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
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA ResScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA ResScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA ResScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      // Seed resource types, resources, and tags in orgA and orgB.
      const typeA = await createResourceTypeInOrg(request, superadminToken, orgA, `QA TypeA ${stamp}`)
      cleanup.resourceTypes.push({ id: typeA, organizationId: orgA })
      const resourceA = await createResourceInOrg(request, superadminToken, orgA, `QA ResA ${stamp}`, typeA)
      cleanup.resources.push({ id: resourceA, organizationId: orgA })
      const tagA = await createTagInOrg(request, superadminToken, orgA, `QA TagA ${stamp}`)
      cleanup.tags.push({ id: tagA, organizationId: orgA })

      const typeB = await createResourceTypeInOrg(request, superadminToken, orgB, `QA TypeB ${stamp}`)
      cleanup.resourceTypes.push({ id: typeB, organizationId: orgB })
      const resourceB = await createResourceInOrg(request, superadminToken, orgB, `QA ResB ${stamp}`, typeB)
      cleanup.resources.push({ id: resourceB, organizationId: orgB })
      const tagB = await createTagInOrg(request, superadminToken, orgB, `QA TagB ${stamp}`)
      cleanup.tags.push({ id: tagB, organizationId: orgB })

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-res-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-res-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA ResScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      const roleHomeNonResources = await createScopedRole('home-nonres', ['directory.organizations.view'], [orgA])
      const roleOrgBResources = await createScopedRole(
        'orgb-res',
        ['resources.view', 'resources.manage_resources'],
        [orgB],
      )
      const roleBothOrgsResources = await createScopedRole(
        'both-res',
        ['resources.view', 'resources.manage_resources'],
        [orgA, orgB],
      )
      const roleEmptyScope = await createScopedRole(
        'empty-res',
        ['resources.view', 'resources.manage_resources'],
        [],
      )

      const userOrgBOnly = await createScopedUser('orgb-only', orgA, [roleHomeNonResources, roleOrgBResources])
      const userBothOrgs = await createScopedUser('both-orgs', orgA, [roleBothOrgsResources])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])

      // 1. Authorized orgB write succeeds for user whose home org is orgA.
      const assignOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: { resourceId: resourceB, tagId: tagB },
        },
      )
      expect(assignOrgB.status(), 'assign in authorized orgB should succeed').toBe(201)
      expect(await readResourceTagIds(request, superadminToken, orgB, resourceB)).toEqual([tagB])

      // 2. Selecting home orgA where userOrgBOnly lacks resources.manage_resources is denied (403) on assign and unassign.
      const assignHomeOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: userOrgBOnly.token,
          selectedOrgId: orgA,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(assignHomeOrgA.status(), 'assign in unauthorized home orgA must be denied').toBe(403)
      expect(await readResourceTagIds(request, superadminToken, orgA, resourceA)).toEqual([])

      const unassignHomeOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/unassign',
        {
          token: userOrgBOnly.token,
          selectedOrgId: orgA,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(unassignHomeOrgA.status(), 'unassign in unauthorized home orgA must be denied').toBe(403)

      // 3. Cross-org body override (selecting orgB while passing organizationId: orgA) is rejected (403) on assign and unassign.
      const crossOrgBodyOverride = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: userBothOrgs.token,
          selectedOrgId: orgB,
          data: { resourceId: resourceA, tagId: tagA, organizationId: orgA },
        },
      )
      expect(crossOrgBodyOverride.status(), 'cross-org body organizationId override on assign must return 403').toBe(403)
      expect(await readResourceTagIds(request, superadminToken, orgA, resourceA)).toEqual([])

      const crossOrgUnassignBodyOverride = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/unassign',
        {
          token: userBothOrgs.token,
          selectedOrgId: orgB,
          data: { resourceId: resourceA, tagId: tagA, organizationId: orgA },
        },
      )
      expect(crossOrgUnassignBodyOverride.status(), 'cross-org body organizationId override on unassign must return 403').toBe(403)

      // 3b. Cross-org read isolation on tagIds filter and resource-type counts.
      const seedAssignOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(seedAssignOrgA.status(), 'superadmin seed assign in orgA should return 201').toBe(201)

      const listTagAFromOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/resources/resources?tagIds=${encodeURIComponent(tagA)}`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(listTagAFromOrgB.status()).toBe(200)
      const listTagABody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(listTagAFromOrgB)
      expect((listTagABody?.items ?? []).map((item) => item.id)).toEqual([])

      const listTypesOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/resources/resource-types?withResourceCounts=true&ids=${encodeURIComponent(`${typeA},${typeB}`)}`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(listTypesOrgB.status()).toBe(200)
      const listTypesBody = await readJsonSafe<{ items?: Array<{ id?: string; resourceCount?: number }> }>(listTypesOrgB)
      const typeItems = listTypesBody?.items ?? []
      expect(typeItems.map((item) => item.id)).toEqual([typeB])
      expect(typeItems[0]?.resourceCount).toBe(1)

      const cleanupAssignOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/unassign',
        {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(cleanupAssignOrgA.status()).toBe(200)

      // 4. Unassign in authorized orgB succeeds.
      const unassignOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/unassign',
        {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: { resourceId: resourceB, tagId: tagB },
        },
      )
      expect(unassignOrgB.status(), 'unassign in authorized orgB should succeed').toBe(200)
      expect(await readResourceTagIds(request, superadminToken, orgB, resourceB)).toEqual([])

      // 5. Explicit __all__ write fails closed with 400 organization_scope_required (no auth.orgId fallback).
      const assignAllOrgs = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: userBothOrgs.token,
          selectedOrgId: ALL_ORGS,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(assignAllOrgs.status(), 'assign under __all__ must return 400').toBe(400)
      const assignAllBody = await readJsonSafe<{ code?: string }>(assignAllOrgs)
      expect(assignAllBody?.code).toBe('organization_scope_required')
      expect(await readResourceTagIds(request, superadminToken, orgA, resourceA)).toEqual([])

      const unassignAllOrgs = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/unassign',
        {
          token: userBothOrgs.token,
          selectedOrgId: ALL_ORGS,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(unassignAllOrgs.status(), 'unassign under __all__ must return 400').toBe(400)
      const unassignAllBody = await readJsonSafe<{ code?: string }>(unassignAllOrgs)
      expect(unassignAllBody?.code).toBe('organization_scope_required')

      // Superadmin explicit __all__ also fails closed with 400 organization_scope_required.
      const superadminAssignAll = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(superadminAssignAll.status(), 'superadmin assign under __all__ must return 400').toBe(400)
      expect((await readJsonSafe<{ code?: string }>(superadminAssignAll))?.code).toBe('organization_scope_required')

      // 6. Stale / non-existent selected org fails closed with 422 organization_selection_invalid.
      const staleOrgId = randomUUID()
      const assignStale = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: superadminToken,
          selectedOrgId: staleOrgId,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(assignStale.status(), 'assign with stale org selection must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(assignStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(assignStale), 'POST 422 must not clear om_selected_org cookie').toBe(false)

      const unassignStale = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/unassign',
        {
          token: superadminToken,
          selectedOrgId: staleOrgId,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect(unassignStale.status(), 'unassign with stale org selection must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(unassignStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(unassignStale), 'POST 422 must not clear om_selected_org cookie').toBe(false)

      // GET with stale org selection returns 422 and expires the stale cookie.
      const listStale = await apiRequestWithSelectedOrg(
        request,
        'GET',
        '/api/resources/resources',
        {
          token: superadminToken,
          selectedOrgId: staleOrgId,
        },
      )
      expect(listStale.status(), 'GET with stale org selection must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(listStale))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(listStale), 'GET 422 must expire stale om_selected_org cookie').toBe(true)

      // Out-of-scope orgC for userBothOrgs fails closed (403 or 422, never mutates orgA/orgB).
      const assignOutOfScopeOrgC = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/resources/resources/tags/assign',
        {
          token: userBothOrgs.token,
          selectedOrgId: orgC,
          data: { resourceId: resourceA, tagId: tagA },
        },
      )
      expect([403, 422]).toContain(assignOutOfScopeOrgC.status())
      expect(await readResourceTagIds(request, superadminToken, orgA, resourceA)).toEqual([])

      // 7. Empty organizations: [] scope is denied with 403 across tag assign/unassign and list routes.
      const assignEmpty = await apiRequest(request, 'POST', '/api/resources/resources/tags/assign', {
        token: userEmptyScope.token,
        data: { resourceId: resourceA, tagId: tagA },
      })
      expect(assignEmpty.status(), 'assign with empty org scope must return 403').toBe(403)

      const unassignEmpty = await apiRequest(request, 'POST', '/api/resources/resources/tags/unassign', {
        token: userEmptyScope.token,
        data: { resourceId: resourceA, tagId: tagA },
      })
      expect(unassignEmpty.status(), 'unassign with empty org scope must return 403').toBe(403)

      const listEmpty = await apiRequest(request, 'GET', '/api/resources/resources', {
        token: userEmptyScope.token,
      })
      expect(listEmpty.status(), 'list with empty org scope must return 403').toBe(403)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
