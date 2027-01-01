import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory'],
}

test.describe('TC-AUTH-ROLES-USERS-ORG-SCOPE: authorized organization scope on roles and users routes', () => {
  test('roles route enforces authorized organization scope and fails closed on empty or rejected selections', async ({
    request,
  }) => {
    test.slow()
    const superadmin = await getAuthToken(request, 'superadmin')
    let tenantId = getTokenContext(superadmin).tenantId
    if (!tenantId) {
      const orgsRes = await apiRequest(request, 'GET', '/api/directory/organizations?page=1&pageSize=1', {
        token: superadmin,
      })
      const existing = (await readJsonSafe<{ items?: Array<{ tenantId?: string | null }> }>(orgsRes))?.items?.[0]
      tenantId = existing?.tenantId ?? ''
    }
    expect(tenantId.length, 'superadmin tenantId should be resolvable').toBeGreaterThan(0)

    const suffix = randomUUID().slice(0, 8)
    const password = `RolesScope!9-${suffix}`
    const organizations: string[] = []
    const roles: string[] = []
    const users: string[] = []

    try {
      const orgA = await createOrganizationFixture(request, superadmin, {
        tenantId,
        name: `QA RolesScope OrgA ${suffix}`,
      })
      organizations.push(orgA)
      const orgB = await createOrganizationFixture(request, superadmin, {
        tenantId,
        name: `QA RolesScope OrgB ${suffix}`,
      })
      organizations.push(orgB)

      const roleOrgBManager = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-roles-scope-orgb-${suffix}`,
      })
      roles.push(roleOrgBManager)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleOrgBManager,
        features: ['auth.roles.list', 'auth.roles.manage'],
        organizations: [orgB],
      })

      const roleEmptyScope = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-roles-scope-empty-${suffix}`,
      })
      roles.push(roleEmptyScope)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleEmptyScope,
        features: ['auth.roles.list', 'auth.roles.manage'],
        organizations: [],
      })

      const actorOrgBEmail = `qa-roles-actor-orgb-${suffix}@example.test`
      const actorOrgBId = await createUserFixture(request, superadmin, {
        email: actorOrgBEmail,
        password,
        organizationId: orgA,
        roles: [roleOrgBManager],
      })
      users.push(actorOrgBId)

      const actorEmptyEmail = `qa-roles-actor-empty-${suffix}@example.test`
      const actorEmptyId = await createUserFixture(request, superadmin, {
        email: actorEmptyEmail,
        password,
        organizationId: orgA,
        roles: [roleEmptyScope],
      })
      users.push(actorEmptyId)

      const actorOrgBToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, actorOrgBEmail, password),
      )
      const actorEmptyToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, actorEmptyEmail, password),
      )

      // Authorized selected org B allows list, create, update, delete
      let createdRoleId: string | null = null
      await withCredentialIsolatedRequest(async (isolated) => {
        const listRes = await apiRequestWithSelectedOrg(isolated, 'GET', '/api/auth/roles?page=1&pageSize=20', {
          token: actorOrgBToken,
          selectedOrgId: orgB,
        })
        expect(listRes.status(), 'GET /api/auth/roles in authorized org B should return 200').toBe(200)
        const listBody = await readJsonSafe<{ isSuperAdmin?: boolean }>(listRes)
        expect(listBody?.isSuperAdmin).toBe(false)

        const createRes = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: orgB,
          data: { name: `qa-roles-created-${suffix}` },
        })
        expect(createRes.status(), 'POST /api/auth/roles in authorized org B should return 201').toBe(201)
        createdRoleId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'created role id')
        roles.push(createdRoleId)

        const updateRes = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: orgB,
          data: { id: createdRoleId, name: `qa-roles-updated-${suffix}` },
        })
        expect(updateRes.status(), 'PUT /api/auth/roles in authorized org B should return 200').toBe(200)
      })

      // Unauthorized home org A selection must fail closed on GET/POST/PUT/DELETE
      const deadOrgId = randomUUID()
      await withCredentialIsolatedRequest(async (isolated) => {
        const getDenied = await apiRequestWithSelectedOrg(isolated, 'GET', '/api/auth/roles?page=1&pageSize=20', {
          token: actorOrgBToken,
          selectedOrgId: orgA,
        })
        expect([403, 422]).toContain(getDenied.status())

        const postUnavailable = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: deadOrgId,
          data: { name: `qa-roles-blocked-${suffix}` },
        })
        expect([403, 422]).toContain(postUnavailable.status())

        const putUnavailable = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: deadOrgId,
          data: { id: createdRoleId, name: `qa-roles-blocked-put-${suffix}` },
        })
        expect([403, 422]).toContain(putUnavailable.status())

        const deleteUnavailable = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `/api/auth/roles?id=${encodeURIComponent(createdRoleId!)}`,
          { token: actorOrgBToken, selectedOrgId: deadOrgId },
        )
        expect([403, 422]).toContain(deleteUnavailable.status())
      })

      // Delete succeeds when back in authorized org B
      await withCredentialIsolatedRequest(async (isolated) => {
        const deleteRes = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `/api/auth/roles?id=${encodeURIComponent(createdRoleId!)}`,
          { token: actorOrgBToken, selectedOrgId: orgB },
        )
        expect(deleteRes.status(), 'DELETE /api/auth/roles in authorized org B should return 200').toBe(200)
      })

      // Empty organization scope actor fails closed with 403 across all methods
      await withCredentialIsolatedRequest(async (isolated) => {
        const getEmpty = await apiRequest(isolated, 'GET', '/api/auth/roles?page=1&pageSize=20', {
          token: actorEmptyToken,
        })
        expect(getEmpty.status(), 'GET /api/auth/roles with empty org scope should return 403').toBe(403)

        const postEmpty = await apiRequest(isolated, 'POST', '/api/auth/roles', {
          token: actorEmptyToken,
          data: { name: `qa-roles-empty-${suffix}` },
        })
        expect(postEmpty.status(), 'POST /api/auth/roles with empty org scope should return 403').toBe(403)
      })
    } finally {
      for (const id of users.reverse()) await deleteUserIfExists(request, superadmin, id)
      for (const id of roles.reverse()) await deleteRoleIfExists(request, superadmin, id)
      for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
    }
  })

  test('users route enforces authorized org scope for active-org filtering, grant ceilings, and empty/rejected selections', async ({
    request,
  }) => {
    test.slow()
    const superadmin = await getAuthToken(request, 'superadmin')
    let tenantId = getTokenContext(superadmin).tenantId
    if (!tenantId) {
      const orgsRes = await apiRequest(request, 'GET', '/api/directory/organizations?page=1&pageSize=1', {
        token: superadmin,
      })
      const existing = (await readJsonSafe<{ items?: Array<{ tenantId?: string | null }> }>(orgsRes))?.items?.[0]
      tenantId = existing?.tenantId ?? ''
    }
    expect(tenantId.length, 'superadmin tenantId should be resolvable').toBeGreaterThan(0)

    const suffix = randomUUID().slice(0, 8)
    const password = `UsersScope!9-${suffix}`
    const organizations: string[] = []
    const roles: string[] = []
    const users: string[] = []

    try {
      const orgA = await createOrganizationFixture(request, superadmin, {
        tenantId,
        name: `QA UsersScope OrgA ${suffix}`,
      })
      organizations.push(orgA)
      const orgB = await createOrganizationFixture(request, superadmin, {
        tenantId,
        name: `QA UsersScope OrgB ${suffix}`,
      })
      organizations.push(orgB)

      // Actor holds elevated api_keys.create ONLY in home org A, and limited user-management in org B
      const roleOrgAPrivileged = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-orga-priv-${suffix}`,
      })
      roles.push(roleOrgAPrivileged)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleOrgAPrivileged,
        features: [
          'auth.users.list',
          'auth.users.create',
          'auth.users.edit',
          'auth.users.delete',
          'api_keys.create',
        ],
        organizations: [orgA],
      })

      const roleOrgBLimited = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-orgb-lim-${suffix}`,
      })
      roles.push(roleOrgBLimited)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleOrgBLimited,
        features: ['auth.users.list', 'auth.users.create', 'auth.users.edit', 'auth.users.delete'],
        organizations: [orgB],
      })

      const roleEscalationOrgB = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-escalate-${suffix}`,
      })
      roles.push(roleEscalationOrgB)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleEscalationOrgB,
        features: ['api_keys.create'],
        organizations: [orgB],
      })

      const roleSafeOrgB = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-safe-${suffix}`,
      })
      roles.push(roleSafeOrgB)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleSafeOrgB,
        features: ['auth.users.list'],
        organizations: [orgB],
      })

      const roleEmptyScope = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-empty-${suffix}`,
      })
      roles.push(roleEmptyScope)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleEmptyScope,
        features: ['auth.users.list', 'auth.users.create', 'auth.users.edit', 'auth.users.delete'],
        organizations: [],
      })

      const targetOrgAEmail = `qa-users-target-orga-${suffix}@example.test`
      const targetOrgAId = await createUserFixture(request, superadmin, {
        email: targetOrgAEmail,
        password,
        organizationId: orgA,
        roles: [],
        name: `Target OrgA ${suffix}`,
      })
      users.push(targetOrgAId)

      const targetOrgBEmail = `qa-users-target-orgb-${suffix}@example.test`
      const targetOrgBId = await createUserFixture(request, superadmin, {
        email: targetOrgBEmail,
        password,
        organizationId: orgB,
        roles: [],
        name: `Target OrgB ${suffix}`,
      })
      users.push(targetOrgBId)

      const dualActorEmail = `qa-users-actor-dual-${suffix}@example.test`
      const dualActorId = await createUserFixture(request, superadmin, {
        email: dualActorEmail,
        password,
        organizationId: orgA,
        roles: [roleOrgAPrivileged, roleOrgBLimited],
      })
      users.push(dualActorId)

      const emptyActorEmail = `qa-users-actor-empty-${suffix}@example.test`
      const emptyActorId = await createUserFixture(request, superadmin, {
        email: emptyActorEmail,
        password,
        organizationId: orgA,
        roles: [roleEmptyScope],
      })
      users.push(emptyActorId)

      const dualActorToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, dualActorEmail, password),
      )
      const emptyActorToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, emptyActorEmail, password),
      )

      // 1. scopeToActiveOrganization=1 must filter by selected org B, never raw home org A
      await withCredentialIsolatedRequest(async (isolated) => {
        const activeListRes = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          '/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1',
          { token: dualActorToken, selectedOrgId: orgB },
        )
        expect(activeListRes.status(), 'GET /api/auth/users?scopeToActiveOrganization=1 in org B should return 200').toBe(200)
        const activeListBody = await readJsonSafe<{ items?: Array<{ id?: string; organizationId?: string | null }> }>(activeListRes)
        const returnedIds = (activeListBody?.items ?? []).map((item) => item.id)
        expect(returnedIds, 'active-org listing in org B should include target in org B').toContain(targetOrgBId)
        expect(returnedIds, 'active-org listing in org B must NOT include user in raw home org A').not.toContain(targetOrgAId)

        // Searching for org A user while scoped to active org B must return zero matches
        const crossOrgSearchRes = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          `/api/auth/users?page=1&pageSize=20&scopeToActiveOrganization=1&search=${encodeURIComponent(targetOrgAEmail)}`,
          { token: dualActorToken, selectedOrgId: orgB },
        )
        expect(crossOrgSearchRes.status()).toBe(200)
        const crossOrgSearchBody = await readJsonSafe<{ items?: Array<{ id?: string }>; total?: number }>(crossOrgSearchRes)
        expect(crossOrgSearchBody?.items ?? []).toEqual([])
      })

      // 2. POST and PUT in selected org B must enforce org B's grant ceiling (not home org A's api_keys.create)
      await withCredentialIsolatedRequest(async (isolated) => {
        const escalateCreateRes = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            email: `qa-users-escalate-create-${suffix}@example.test`,
            password,
            organizationId: orgB,
            roles: [roleEscalationOrgB],
          },
        })
        expect(
          escalateCreateRes.status(),
          'POST /api/auth/users in org B must reject granting api_keys.create held only in home org A',
        ).toBe(403)

        const safeCreateRes = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            email: `qa-users-safe-create-${suffix}@example.test`,
            password,
            organizationId: orgB,
            roles: [roleSafeOrgB],
          },
        })
        expect(safeCreateRes.status(), 'POST /api/auth/users in org B with grantable role should return 201').toBe(201)
        const createdUserId = expectId((await readJsonSafe<{ id?: string }>(safeCreateRes))?.id, 'created user id')
        users.push(createdUserId)

        const escalateUpdateRes = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            id: targetOrgBId,
            roles: [roleEscalationOrgB],
          },
        })
        expect(
          escalateUpdateRes.status(),
          'PUT /api/auth/users in org B must reject granting api_keys.create held only in home org A',
        ).toBe(403)

        const safeUpdateRes = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            id: targetOrgBId,
            roles: [roleSafeOrgB],
          },
        })
        expect(safeUpdateRes.status(), 'PUT /api/auth/users in org B with grantable role should return 200').toBe(200)
      })

      // 3. Unavailable/rejected organization selection fails closed on GET/POST/PUT/DELETE
      const deadOrgId = randomUUID()
      await withCredentialIsolatedRequest(async (isolated) => {
        const getDead = await apiRequestWithSelectedOrg(isolated, 'GET', '/api/auth/users?page=1&pageSize=20', {
          token: dualActorToken,
          selectedOrgId: deadOrgId,
        })
        expect([403, 422]).toContain(getDead.status())

        const postDead = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: deadOrgId,
          data: {
            email: `qa-users-dead-org-${suffix}@example.test`,
            password,
            organizationId: orgB,
            roles: [],
          },
        })
        expect([403, 422]).toContain(postDead.status())

        const putDead = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: deadOrgId,
          data: { id: targetOrgBId, name: 'Should fail' },
        })
        expect([403, 422]).toContain(putDead.status())

        const deleteDead = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `/api/auth/users?id=${encodeURIComponent(targetOrgBId)}`,
          { token: dualActorToken, selectedOrgId: deadOrgId },
        )
        expect([403, 422]).toContain(deleteDead.status())
      })

      // 4. Empty organization scope fails closed across GET/POST/PUT/DELETE
      await withCredentialIsolatedRequest(async (isolated) => {
        const getEmpty = await apiRequest(isolated, 'GET', '/api/auth/users?page=1&pageSize=20', {
          token: emptyActorToken,
        })
        if (getEmpty.status() === 200) {
          const body = await readJsonSafe<{ items?: unknown[] }>(getEmpty)
          expect(body?.items ?? []).toEqual([])
        } else {
          expect(getEmpty.status()).toBe(403)
        }

        const postEmpty = await apiRequest(isolated, 'POST', '/api/auth/users', {
          token: emptyActorToken,
          data: {
            email: `qa-users-empty-scope-${suffix}@example.test`,
            password,
            organizationId: orgA,
            roles: [],
          },
        })
        expect(postEmpty.status()).toBe(403)

        const putEmpty = await apiRequest(isolated, 'PUT', '/api/auth/users', {
          token: emptyActorToken,
          data: { id: targetOrgAId, name: 'Blocked' },
        })
        expect(putEmpty.status()).toBe(403)

        const deleteEmpty = await apiRequest(
          isolated,
          'DELETE',
          `/api/auth/users?id=${encodeURIComponent(targetOrgAId)}`,
          { token: emptyActorToken },
        )
        expect(deleteEmpty.status()).toBe(403)
      })
    } finally {
      for (const id of users.reverse()) await deleteUserIfExists(request, superadmin, id)
      for (const id of roles.reverse()) await deleteRoleIfExists(request, superadmin, id)
      for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
    }
  })
})
