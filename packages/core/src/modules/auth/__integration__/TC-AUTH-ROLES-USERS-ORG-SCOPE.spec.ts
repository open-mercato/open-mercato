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

      // Authorized selected org B allows list, create, update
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

      // Unauthorized home org A selection must fail closed across GET/POST/PUT/DELETE
      await withCredentialIsolatedRequest(async (isolated) => {
        const getDeniedHome = await apiRequestWithSelectedOrg(isolated, 'GET', '/api/auth/roles?page=1&pageSize=20', {
          token: actorOrgBToken,
          selectedOrgId: orgA,
        })
        expect(getDeniedHome.status(), 'GET /api/auth/roles in unauthorized home org A must fail closed').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(getDeniedHome))?.code).toBe('organization_selection_invalid')
        expect(getDeniedHome.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        const postDeniedHome = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: orgA,
          data: { name: `qa-roles-blocked-home-${suffix}` },
        })
        const unexpectedRoleId = (await readJsonSafe<{ id?: string }>(postDeniedHome))?.id
        if (unexpectedRoleId) roles.push(unexpectedRoleId)
        expect(postDeniedHome.status(), 'POST /api/auth/roles in unauthorized home org A must fail closed').toBe(422)
        expect(postDeniedHome.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const putDeniedHome = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: orgA,
          data: { id: createdRoleId, name: `qa-roles-blocked-home-put-${suffix}` },
        })
        expect(putDeniedHome.status(), 'PUT /api/auth/roles in unauthorized home org A must fail closed').toBe(422)
        expect(putDeniedHome.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const deleteDeniedHome = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `/api/auth/roles?id=${encodeURIComponent(createdRoleId!)}`,
          { token: actorOrgBToken, selectedOrgId: orgA },
        )
        expect(deleteDeniedHome.status(), 'DELETE /api/auth/roles in unauthorized home org A must fail closed').toBe(422)
        expect(deleteDeniedHome.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')
      })

      // Unavailable/non-existent org selection must fail closed with 422 organization_selection_invalid
      const deadOrgId = randomUUID()
      await withCredentialIsolatedRequest(async (isolated) => {
        const getDead = await apiRequestWithSelectedOrg(isolated, 'GET', '/api/auth/roles?page=1&pageSize=20', {
          token: actorOrgBToken,
          selectedOrgId: deadOrgId,
        })
        expect(getDead.status()).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(getDead))?.code).toBe('organization_selection_invalid')
        expect(getDead.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        const postDead = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: deadOrgId,
          data: { name: `qa-roles-blocked-dead-${suffix}` },
        })
        const deadBody = await readJsonSafe<{ id?: string; code?: string }>(postDead)
        if (deadBody?.id) roles.push(deadBody.id)
        expect(postDead.status()).toBe(422)
        expect(deadBody?.code).toBe('organization_selection_invalid')
        expect(postDead.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const putDead = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/roles', {
          token: actorOrgBToken,
          selectedOrgId: deadOrgId,
          data: { id: createdRoleId, name: `qa-roles-blocked-put-${suffix}` },
        })
        expect(putDead.status()).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(putDead))?.code).toBe('organization_selection_invalid')

        const deleteDead = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `/api/auth/roles?id=${encodeURIComponent(createdRoleId!)}`,
          { token: actorOrgBToken, selectedOrgId: deadOrgId },
        )
        expect(deleteDead.status()).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(deleteDead))?.code).toBe('organization_selection_invalid')
      })

      // Empty organization scope actor fails closed with 403 across GET/POST/PUT/DELETE
      await withCredentialIsolatedRequest(async (isolated) => {
        const getEmpty = await apiRequest(isolated, 'GET', '/api/auth/roles?page=1&pageSize=20', {
          token: actorEmptyToken,
        })
        expect(getEmpty.status(), 'GET /api/auth/roles with empty org scope should return 403').toBe(403)

        const postEmpty = await apiRequest(isolated, 'POST', '/api/auth/roles', {
          token: actorEmptyToken,
          data: { name: `qa-roles-empty-${suffix}` },
        })
        const postEmptyBody = await readJsonSafe<{ id?: string }>(postEmpty)
        if (postEmptyBody?.id) roles.push(postEmptyBody.id)
        expect(postEmpty.status(), 'POST /api/auth/roles with empty org scope should return 403').toBe(403)

        const putEmpty = await apiRequest(isolated, 'PUT', '/api/auth/roles', {
          token: actorEmptyToken,
          data: { id: createdRoleId, name: `qa-roles-empty-put-${suffix}` },
        })
        expect(putEmpty.status(), 'PUT /api/auth/roles with empty org scope should return 403').toBe(403)

        const deleteEmpty = await apiRequest(
          isolated,
          'DELETE',
          `/api/auth/roles?id=${encodeURIComponent(createdRoleId!)}`,
          { token: actorEmptyToken },
        )
        expect(deleteEmpty.status(), 'DELETE /api/auth/roles with empty org scope should return 403').toBe(403)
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

      // Scoped to [orgA] specifically so home-org fallback (auth.orgId = orgA) would pass both
      // assertActorCanGrantAclSnapshot and assertActorHoldsFeaturesWhereGranted if unpatched.
      const roleEscalationOrgA = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-escalate-orga-${suffix}`,
      })
      roles.push(roleEscalationOrgA)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleEscalationOrgA,
        features: ['api_keys.create'],
        organizations: [orgA],
      })

      const roleEscalationOrgB = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-escalate-orgb-${suffix}`,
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

      const roleAllOrgsLimited = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-users-scope-allorgs-lim-${suffix}`,
      })
      roles.push(roleAllOrgsLimited)
      await setRoleAclFeatures(request, superadmin, {
        roleId: roleAllOrgsLimited,
        features: ['auth.users.list', 'auth.users.create', 'auth.users.edit', 'auth.users.delete'],
        organizations: null,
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

      const allOrgsActorEmail = `qa-users-actor-allorgs-${suffix}@example.test`
      const allOrgsActorId = await createUserFixture(request, superadmin, {
        email: allOrgsActorEmail,
        password,
        organizationId: orgA,
        roles: [roleAllOrgsLimited, roleEscalationOrgA],
      })
      users.push(allOrgsActorId)

      const orgBOnlyActorEmail = `qa-users-actor-orgb-only-${suffix}@example.test`
      const orgBOnlyActorId = await createUserFixture(request, superadmin, {
        email: orgBOnlyActorEmail,
        password,
        organizationId: orgA,
        roles: [roleOrgBLimited],
      })
      users.push(orgBOnlyActorId)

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
      const allOrgsActorToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, allOrgsActorEmail, password),
      )
      const orgBOnlyActorToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, orgBOnlyActorEmail, password),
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
        const escalateCreateOrgARes = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            email: `qa-users-escalate-create-orga-${suffix}@example.test`,
            password,
            organizationId: orgB,
            roles: [roleEscalationOrgA],
          },
        })
        const unexpectedOrgAUserId = (await readJsonSafe<{ id?: string }>(escalateCreateOrgARes))?.id
        if (unexpectedOrgAUserId) users.push(unexpectedOrgAUserId)
        expect(
          escalateCreateOrgARes.status(),
          'POST /api/auth/users in org B must reject granting orgA-scoped api_keys.create role via home auth.orgId',
        ).toBe(403)

        const escalateCreateOrgBRes = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            email: `qa-users-escalate-create-orgb-${suffix}@example.test`,
            password,
            organizationId: orgB,
            roles: [roleEscalationOrgB],
          },
        })
        const unexpectedOrgBUserId = (await readJsonSafe<{ id?: string }>(escalateCreateOrgBRes))?.id
        if (unexpectedOrgBUserId) users.push(unexpectedOrgBUserId)
        expect(
          escalateCreateOrgBRes.status(),
          'POST /api/auth/users in org B must reject granting orgB-scoped api_keys.create role',
        ).toBe(403)

        // Under __all__ (unrestricted org visibility -> selectedId: null, allowedIds: null),
        // creating or editing a user in org B must evaluate the grant ceiling in org B rather than
        // merging org A's api_keys.create under organizationId: null.
        const escalateCreateAllOrgsRes = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/users', {
          token: allOrgsActorToken,
          selectedOrgId: '__all__',
          data: {
            email: `qa-users-escalate-create-all-${suffix}@example.test`,
            password,
            organizationId: orgB,
            roles: [roleEscalationOrgA],
          },
        })
        const unexpectedAllUserId = (await readJsonSafe<{ id?: string }>(escalateCreateAllOrgsRes))?.id
        if (unexpectedAllUserId) users.push(unexpectedAllUserId)
        expect(
          escalateCreateAllOrgsRes.status(),
          'POST /api/auth/users under __all__ targeting org B must evaluate grant ceiling in org B',
        ).toBe(403)

        const escalateUpdateAllOrgsRes = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/users', {
          token: allOrgsActorToken,
          selectedOrgId: '__all__',
          data: {
            id: targetOrgBId,
            roles: [roleEscalationOrgA],
          },
        })
        expect(
          escalateUpdateAllOrgsRes.status(),
          'PUT /api/auth/users under __all__ on org B user must evaluate grant ceiling in target user org B',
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

        const escalateUpdateOrgARes = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            id: targetOrgBId,
            roles: [roleEscalationOrgA],
          },
        })
        expect(
          escalateUpdateOrgARes.status(),
          'PUT /api/auth/users in org B must reject granting orgA-scoped api_keys.create role via home auth.orgId',
        ).toBe(403)

        const escalateUpdateOrgBRes = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: orgB,
          data: {
            id: targetOrgBId,
            roles: [roleEscalationOrgB],
          },
        })
        expect(
          escalateUpdateOrgBRes.status(),
          'PUT /api/auth/users in org B must reject granting orgB-scoped api_keys.create role',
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

      // 3. Unauthorized/unavailable organization selection confines plain GET browse to authorized
      //    orgs (TC-AUTH-10479, zero unauthorized home-org leak) while failing closed with 422 on
      //    scopeToActiveOrganization=1 and POST/PUT/DELETE writes
      const deadOrgId = randomUUID()
      await withCredentialIsolatedRequest(async (isolated) => {
        // Actor restricted to [orgB] sending unauthorized home orgA cookie: plain GET confines to orgB only
        const getUnauthorizedHome = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          '/api/auth/users?page=1&pageSize=100',
          { token: orgBOnlyActorToken, selectedOrgId: orgA },
        )
        expect(getUnauthorizedHome.status(), 'plain GET /api/auth/users with unauthorized home org cookie should confine to authorized scope').toBe(200)
        const unauthorizedHomeIds = ((await readJsonSafe<{ items?: Array<{ id?: string }> }>(getUnauthorizedHome))?.items ?? []).map((item) => item.id)
        expect(unauthorizedHomeIds).toContain(targetOrgBId)
        expect(unauthorizedHomeIds, 'plain GET must never leak unauthorized home orgA users').not.toContain(targetOrgAId)

        // scopeToActiveOrganization=1 with unauthorized home orgA cookie fails closed with 422 and clears cookie
        const getActiveUnauthorizedHome = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          '/api/auth/users?page=1&pageSize=20&scopeToActiveOrganization=1',
          { token: orgBOnlyActorToken, selectedOrgId: orgA },
        )
        expect(getActiveUnauthorizedHome.status()).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(getActiveUnauthorizedHome))?.code).toBe('organization_selection_invalid')
        expect(getActiveUnauthorizedHome.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        // Writes with unauthorized home orgA cookie still fail closed with 422 without clearing cookie
        const postUnauthorizedHome = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/auth/users', {
          token: orgBOnlyActorToken,
          selectedOrgId: orgA,
          data: {
            email: `qa-users-unauth-home-${suffix}@example.test`,
            password,
            organizationId: orgB,
            roles: [],
          },
        })
        const postUnauthorizedHomeBody = await readJsonSafe<{ id?: string; code?: string }>(postUnauthorizedHome)
        if (postUnauthorizedHomeBody?.id) users.push(postUnauthorizedHomeBody.id)
        expect(postUnauthorizedHome.status()).toBe(422)
        expect(postUnauthorizedHomeBody?.code).toBe('organization_selection_invalid')
        expect(postUnauthorizedHome.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        // Plain GET with dead org cookie confines to authorized orgs without failing
        const getDeadBrowse = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          '/api/auth/users?page=1&pageSize=100',
          { token: orgBOnlyActorToken, selectedOrgId: deadOrgId },
        )
        expect(getDeadBrowse.status()).toBe(200)
        const deadBrowseIds = ((await readJsonSafe<{ items?: Array<{ id?: string }> }>(getDeadBrowse))?.items ?? []).map((item) => item.id)
        expect(deadBrowseIds).toContain(targetOrgBId)
        expect(deadBrowseIds).not.toContain(targetOrgAId)

        // scopeToActiveOrganization=1 with dead org cookie fails closed with 422 and clears cookie
        const getDeadActive = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          '/api/auth/users?page=1&pageSize=20&scopeToActiveOrganization=1',
          { token: dualActorToken, selectedOrgId: deadOrgId },
        )
        expect(getDeadActive.status()).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(getDeadActive))?.code).toBe('organization_selection_invalid')
        expect(getDeadActive.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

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
        const postDeadBody = await readJsonSafe<{ id?: string; code?: string }>(postDead)
        if (postDeadBody?.id) users.push(postDeadBody.id)
        expect(postDead.status()).toBe(422)
        expect(postDeadBody?.code).toBe('organization_selection_invalid')
        expect(postDead.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const putDead = await apiRequestWithSelectedOrg(isolated, 'PUT', '/api/auth/users', {
          token: dualActorToken,
          selectedOrgId: deadOrgId,
          data: { id: targetOrgBId, name: 'Should fail' },
        })
        expect(putDead.status()).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(putDead))?.code).toBe('organization_selection_invalid')
        expect(putDead.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const deleteDead = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `/api/auth/users?id=${encodeURIComponent(targetOrgBId)}`,
          { token: dualActorToken, selectedOrgId: deadOrgId },
        )
        expect(deleteDead.status()).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(deleteDead))?.code).toBe('organization_selection_invalid')
        expect(deleteDead.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')
      })

      // 4. Empty organization scope fails closed with 403 across GET/POST/PUT/DELETE
      await withCredentialIsolatedRequest(async (isolated) => {
        const getEmpty = await apiRequest(isolated, 'GET', '/api/auth/users?page=1&pageSize=20', {
          token: emptyActorToken,
        })
        expect(getEmpty.status(), 'GET /api/auth/users with empty org scope should return 403').toBe(403)

        const postEmpty = await apiRequest(isolated, 'POST', '/api/auth/users', {
          token: emptyActorToken,
          data: {
            email: `qa-users-empty-scope-${suffix}@example.test`,
            password,
            organizationId: orgA,
            roles: [],
          },
        })
        const postEmptyBody = await readJsonSafe<{ id?: string }>(postEmpty)
        if (postEmptyBody?.id) users.push(postEmptyBody.id)
        expect(postEmpty.status(), 'POST /api/auth/users with empty org scope should return 403').toBe(403)

        const putEmpty = await apiRequest(isolated, 'PUT', '/api/auth/users', {
          token: emptyActorToken,
          data: { id: targetOrgAId, name: 'Blocked' },
        })
        expect(putEmpty.status(), 'PUT /api/auth/users with empty org scope should return 403').toBe(403)

        const deleteEmpty = await apiRequest(
          isolated,
          'DELETE',
          `/api/auth/users?id=${encodeURIComponent(targetOrgAId)}`,
          { token: emptyActorToken },
        )
        expect(deleteEmpty.status(), 'DELETE /api/auth/users with empty org scope should return 403').toBe(403)
      })
    } finally {
      for (const id of users.reverse()) await deleteUserIfExists(request, superadmin, id)
      for (const id of roles.reverse()) await deleteRoleIfExists(request, superadmin, id)
      for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
    }
  })
})
