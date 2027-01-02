import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = {
  dependsOnModules: ['workflows', 'directory', 'auth'],
}

const COMMAND_SETTINGS_PATH = '/api/workflows/command-settings'
const TASK_SETTINGS_PATH = '/api/workflows/task-settings'

const FULL_WORKFLOW_SETTINGS_FEATURES = [
  'workflows.definitions.view',
  'workflows.manage',
  'workflows.tasks.view_all',
  'workflows.tasks.manage',
] as const

type CleanupItem = {
  name: string
  run: (request: APIRequestContext) => Promise<void>
}

async function runCleanups(request: APIRequestContext, cleanups: CleanupItem[]): Promise<void> {
  for (let idx = cleanups.length - 1; idx >= 0; idx -= 1) {
    try {
      await cleanups[idx].run(request)
    } catch {
      // Best-effort fixture teardown
    }
  }
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (cookie) => cookie.includes('om_selected_org=;') && cookie.includes('Max-Age=0'),
  )
}

test.describe('TC-WF-14893: Workflow settings routes authorized organization scope', () => {
  test('enforces authorized organization scope across command-settings and task-settings GET and PUT', async ({
    request,
  }) => {
    test.setTimeout(120_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const cleanups: CleanupItem[] = []
    const suffix = randomUUID().slice(0, 8)

    try {
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA WF Settings Scope ${suffix}` },
      })
      expect(tenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      const tenantId = expectId(
        (await readJsonSafe<{ id?: string }>(tenantRes))?.id,
        'Tenant fixture requires id',
      )

      cleanups.push({
        name: `workflow settings module_configs rows ${tenantId}`,
        run: () =>
          withClient(async (client) => {
            await client.query(
              'delete from module_configs where tenant_id = $1 and module_id = $2',
              [tenantId, 'workflows'],
            )
          }),
      })
      cleanups.push({
        name: `tenant ${tenantId}`,
        run: async (req) => {
          await apiRequest(req, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
            token: superadminToken,
          })
        },
      })

      const orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `WF Scope Org A ${suffix}`,
        tenantId,
      })
      const orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `WF Scope Org B ${suffix}`,
        tenantId,
      })
      const orgCId = await createOrganizationFixture(request, superadminToken, {
        name: `WF Scope Org C ${suffix}`,
        tenantId,
      })

      const adminTenantCookie = (organizationId: string) => ({
        Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
      })
      for (const orgId of [orgAId, orgBId, orgCId]) {
        cleanups.push({
          name: `org ${orgId}`,
          run: async (req) => {
            await apiRequest(req, 'DELETE', '/api/directory/organizations', {
              token: superadminToken,
              headers: adminTenantCookie(orgId),
              data: { id: orgId },
            })
          },
        })
      }

      const selectOrg = (organizationId: string) => ({
        Cookie: `om_selected_org=${encodeURIComponent(organizationId)}`,
      })
      const selectAllOrgs = { Cookie: 'om_selected_org=__all__' }

      const createActor = async (
        label: string,
        homeOrgId: string,
        roleDefs: Array<{ features: readonly string[]; organizations: string[] | null }>,
      ) => {
        const roleIds: string[] = []
        for (let idx = 0; idx < roleDefs.length; idx += 1) {
          const roleId = await createRoleFixture(request, superadminToken, {
            name: `wf-scope-${label}-${idx}-${suffix}`,
            tenantId,
          })
          cleanups.push({
            name: `role ${roleId}`,
            run: async (req) => {
              await apiRequest(req, 'DELETE', `/api/auth/roles?id=${encodeURIComponent(roleId)}`, {
                token: superadminToken,
                headers: adminTenantCookie(homeOrgId),
              })
            },
          })
          await setRoleAclFeatures(request, superadminToken, {
            roleId,
            features: [...roleDefs[idx].features],
            organizations: roleDefs[idx].organizations,
          })
          roleIds.push(roleId)
        }

        const email = `wf-scope-${label}-${suffix}@example.test`
        const password = `QaWfScope!${randomUUID().slice(0, 12)}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
        })
        cleanups.push({
          name: `user ${userId}`,
          run: async (req) => {
            await apiRequest(req, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, {
              token: superadminToken,
              headers: adminTenantCookie(homeOrgId),
            })
          },
        })
        return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
      }

      // 1. Full-tenant admin (organizations: null)
      const fullAdminToken = await createActor('full-admin', orgAId, [
        { features: FULL_WORKFLOW_SETTINGS_FEATURES, organizations: null },
      ])

      // Verify authorized GET & PUT with valid org selection and __all__ on both routes
      const initialCmdGet = await apiRequest(request, 'GET', COMMAND_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: selectOrg(orgAId),
      })
      expect(initialCmdGet.status(), 'Full-tenant admin GET command-settings with Org A should return 200').toBe(200)
      const initialCmdBody = await readJsonSafe<{ updatedAt?: string; canManage?: boolean }>(initialCmdGet)
      expect(initialCmdBody?.canManage).toBe(true)

      const initialCmdPut = await apiRequest(request, 'PUT', COMMAND_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectOrg(orgAId),
          ...(initialCmdBody?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: initialCmdBody.updatedAt } : {}),
        },
        data: { enabledCommandIds: [] },
      })
      expect(initialCmdPut.status(), 'Full-tenant admin PUT command-settings with Org A should return 200').toBe(200)
      const savedCmdBody = await readJsonSafe<{ ok?: boolean; updatedAt?: string }>(initialCmdPut)
      expect(savedCmdBody?.ok).toBe(true)

      const initialTaskGet = await apiRequest(request, 'GET', TASK_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: selectOrg(orgAId),
      })
      expect(initialTaskGet.status(), 'Full-tenant admin GET task-settings with Org A should return 200').toBe(200)
      const initialTaskBody = await readJsonSafe<{ updatedAt?: string; taskPermissionsBusinessContext?: boolean }>(
        initialTaskGet,
      )
      expect(initialTaskBody?.taskPermissionsBusinessContext).toBe(true)

      const initialTaskPut = await apiRequest(request, 'PUT', TASK_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectOrg(orgAId),
          ...(initialTaskBody?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: initialTaskBody.updatedAt } : {}),
        },
        data: { taskPermissionsBusinessContext: false },
      })
      expect(initialTaskPut.status(), 'Full-tenant admin PUT task-settings with Org A should return 200').toBe(200)
      const savedTaskBody = await readJsonSafe<{ ok?: boolean; updatedAt?: string }>(initialTaskPut)
      expect(savedTaskBody?.ok).toBe(true)

      // Unrestricted admin with non-home Org B and __all__ works on GET and PUT for both routes
      const nonHomeCmdPut = await apiRequest(request, 'PUT', COMMAND_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectOrg(orgBId),
          ...(savedCmdBody?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: savedCmdBody.updatedAt } : {}),
        },
        data: { enabledCommandIds: [] },
      })
      expect(nonHomeCmdPut.status(), 'Full-tenant admin PUT command-settings with non-home Org B should return 200').toBe(200)
      const afterNonHomeCmd = await readJsonSafe<{ updatedAt?: string }>(nonHomeCmdPut)

      const nonHomeTaskPut = await apiRequest(request, 'PUT', TASK_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectOrg(orgBId),
          ...(savedTaskBody?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: savedTaskBody.updatedAt } : {}),
        },
        data: { taskPermissionsBusinessContext: false },
      })
      expect(nonHomeTaskPut.status(), 'Full-tenant admin PUT task-settings with non-home Org B should return 200').toBe(200)
      const afterNonHomeTask = await readJsonSafe<{ updatedAt?: string }>(nonHomeTaskPut)

      expect(
        (await apiRequest(request, 'GET', COMMAND_SETTINGS_PATH, {
          token: fullAdminToken,
          headers: selectAllOrgs,
        })).status(),
        'Full-tenant admin GET command-settings with __all__ should return 200',
      ).toBe(200)
      expect(
        (await apiRequest(request, 'GET', TASK_SETTINGS_PATH, {
          token: fullAdminToken,
          headers: selectAllOrgs,
        })).status(),
        'Full-tenant admin GET task-settings with __all__ should return 200',
      ).toBe(200)

      const allOrgsCmdPut = await apiRequest(request, 'PUT', COMMAND_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectAllOrgs,
          ...(afterNonHomeCmd?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: afterNonHomeCmd.updatedAt } : {}),
        },
        data: { enabledCommandIds: [] },
      })
      expect(allOrgsCmdPut.status(), 'Full-tenant admin PUT command-settings with __all__ should return 200').toBe(200)
      const afterAllCmd = await readJsonSafe<{ updatedAt?: string }>(allOrgsCmdPut)

      const allOrgsTaskPut = await apiRequest(request, 'PUT', TASK_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectAllOrgs,
          ...(afterNonHomeTask?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: afterNonHomeTask.updatedAt } : {}),
        },
        data: { taskPermissionsBusinessContext: true },
      })
      expect(allOrgsTaskPut.status(), 'Full-tenant admin PUT task-settings with __all__ should return 200').toBe(200)
      const afterAllTask = await readJsonSafe<{ updatedAt?: string }>(allOrgsTaskPut)

      // Superadmin with om_selected_tenant + __all__ succeeds; stale org fails closed 422
      const superadminAllOrgsCookie = {
        Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
      }
      expect(
        (await apiRequest(request, 'GET', COMMAND_SETTINGS_PATH, {
          token: superadminToken,
          headers: superadminAllOrgsCookie,
        })).status(),
        'Superadmin GET command-settings with om_selected_tenant + __all__ should return 200',
      ).toBe(200)
      expect(
        (await apiRequest(request, 'GET', TASK_SETTINGS_PATH, {
          token: superadminToken,
          headers: superadminAllOrgsCookie,
        })).status(),
        'Superadmin GET task-settings with om_selected_tenant + __all__ should return 200',
      ).toBe(200)

      const superadminStaleOrgId = randomUUID()
      const superadminStaleCookie = {
        Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(superadminStaleOrgId)}`,
      }
      const superadminStaleGet = await apiRequest(request, 'GET', TASK_SETTINGS_PATH, {
        token: superadminToken,
        headers: superadminStaleCookie,
      })
      expect(superadminStaleGet.status(), 'Superadmin GET task-settings with stale org should return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(superadminStaleGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(hasExpiredSelectedOrgCookie(superadminStaleGet)).toBe(true)

      const superadminStalePut = await apiRequest(request, 'PUT', TASK_SETTINGS_PATH, {
        token: superadminToken,
        headers: {
          ...superadminStaleCookie,
          ...(afterAllTask?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: afterAllTask.updatedAt } : {}),
        },
        data: { taskPermissionsBusinessContext: false },
      })
      expect(superadminStalePut.status(), 'Superadmin PUT task-settings with stale org should return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(superadminStalePut)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(hasExpiredSelectedOrgCookie(superadminStalePut)).toBe(false)

      // Stale/non-existent UUID and malformed om_selected_org -> 422 organization_selection_invalid
      // GET expires cookie; PUT preserves cookie.
      const nonExistentOrgId = randomUUID()
      const routes = [
        {
          name: 'command-settings',
          path: COMMAND_SETTINGS_PATH,
          putData: { enabledCommandIds: [] },
          updatedAt: afterAllCmd?.updatedAt,
        },
        {
          name: 'task-settings',
          path: TASK_SETTINGS_PATH,
          putData: { taskPermissionsBusinessContext: false },
          updatedAt: afterAllTask?.updatedAt,
        },
      ] as const

      for (const route of routes) {
        for (const badSelection of [nonExistentOrgId, 'not-a-uuid']) {
          const badGet = await apiRequest(request, 'GET', route.path, {
            token: fullAdminToken,
            headers: selectOrg(badSelection),
          })
          expect(badGet.status(), `GET ${route.name} with ${badSelection} should return 422`).toBe(422)
          expect(await readJsonSafe<{ code?: string }>(badGet)).toMatchObject({
            code: 'organization_selection_invalid',
          })
          expect(
            hasExpiredSelectedOrgCookie(badGet),
            `GET ${route.name} 422 for ${badSelection} must expire om_selected_org cookie`,
          ).toBe(true)

          const badPut = await apiRequest(request, 'PUT', route.path, {
            token: fullAdminToken,
            headers: {
              ...selectOrg(badSelection),
              ...(route.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: route.updatedAt } : {}),
            },
            data: route.putData,
          })
          expect(badPut.status(), `PUT ${route.name} with ${badSelection} should return 422`).toBe(422)
          expect(await readJsonSafe<{ code?: string }>(badPut)).toMatchObject({
            code: 'organization_selection_invalid',
          })
          expect(
            hasExpiredSelectedOrgCookie(badPut),
            `PUT ${route.name} 422 for ${badSelection} must not expire om_selected_org cookie`,
          ).toBe(false)
        }
      }

      // 2. Multi-org split-feature user: workflow view features in Org A, dashboards.view in Org B
      const splitFeatureToken = await createActor('split-feature', orgAId, [
        { features: ['workflows.definitions.view', 'workflows.tasks.view_all'], organizations: [orgAId] },
        { features: ['dashboards.view'], organizations: [orgBId] },
      ])

      for (const route of routes) {
        const orgAGet = await apiRequest(request, 'GET', route.path, {
          token: splitFeatureToken,
          headers: selectOrg(orgAId),
        })
        expect(orgAGet.status(), `Split-feature GET ${route.name} with Org A should return 200`).toBe(200)

        const orgBGet = await apiRequest(request, 'GET', route.path, {
          token: splitFeatureToken,
          headers: selectOrg(orgBId),
        })
        expect(orgBGet.status(), `Split-feature GET ${route.name} with Org B lacking feature must return 403`).toBe(403)
        expect(
          hasExpiredSelectedOrgCookie(orgBGet),
          `Feature-rejected GET ${route.name} 403 must not expire om_selected_org cookie`,
        ).toBe(false)

        const orgCGet = await apiRequest(request, 'GET', route.path, {
          token: splitFeatureToken,
          headers: selectOrg(orgCId),
        })
        expect(orgCGet.status(), `Split-feature GET ${route.name} with unauthorized Org C must return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(orgCGet)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(hasExpiredSelectedOrgCookie(orgCGet)).toBe(true)
      }

      // 3. Org-B-only workflow admin whose home organization is Org A
      const orgBOnlyToken = await createActor('orgb-only', orgAId, [
        { features: FULL_WORKFLOW_SETTINGS_FEATURES, organizations: [orgBId] },
      ])

      for (const route of routes) {
        expect(
          (await apiRequest(request, 'GET', route.path, {
            token: orgBOnlyToken,
            headers: selectOrg(orgBId),
          })).status(),
          `Org-B-only GET ${route.name} with Org B should return 200`,
        ).toBe(200)

        expect(
          (await apiRequest(request, 'GET', route.path, {
            token: orgBOnlyToken,
          })).status(),
          `Org-B-only GET ${route.name} without cookie should return 200`,
        ).toBe(200)

        // Selecting unauthorized home Org A -> 422 (cookie expired on GET only, preserved on PUT)
        const homeOrgGet = await apiRequest(request, 'GET', route.path, {
          token: orgBOnlyToken,
          headers: selectOrg(orgAId),
        })
        expect(homeOrgGet.status(), `Org-B-only GET ${route.name} with unauthorized home Org A must return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(homeOrgGet)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(hasExpiredSelectedOrgCookie(homeOrgGet)).toBe(true)

        const homeOrgPut = await apiRequest(request, 'PUT', route.path, {
          token: orgBOnlyToken,
          headers: selectOrg(orgAId),
          data: route.putData,
        })
        expect(homeOrgPut.status(), `Org-B-only PUT ${route.name} with unauthorized home Org A must return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(homeOrgPut)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(hasExpiredSelectedOrgCookie(homeOrgPut)).toBe(false)

        // Partial-org admin with valid Org B selection is still denied tenant-wide PUT (403)
        expect(
          (await apiRequest(request, 'PUT', route.path, {
            token: orgBOnlyToken,
            headers: selectOrg(orgBId),
            data: route.putData,
          })).status(),
          `Partial-org admin PUT ${route.name} with Org B must fail closed with 403`,
        ).toBe(403)
      }

      // 4. Explicitly empty organization scope -> 403 across GET and PUT without expiring cookie
      const emptyScopeToken = await createActor('empty-scope', orgAId, [
        { features: FULL_WORKFLOW_SETTINGS_FEATURES, organizations: [] },
      ])

      for (const route of routes) {
        const emptyNoCookieGet = await apiRequest(request, 'GET', route.path, {
          token: emptyScopeToken,
        })
        expect(emptyNoCookieGet.status(), `Empty-org-scope GET ${route.name} without cookie must return 403`).toBe(403)

        const emptySelectedGet = await apiRequest(request, 'GET', route.path, {
          token: emptyScopeToken,
          headers: selectOrg(orgAId),
        })
        expect(emptySelectedGet.status(), `Empty-org-scope GET ${route.name} with cookie must return 403`).toBe(403)
        expect(hasExpiredSelectedOrgCookie(emptySelectedGet)).toBe(false)

        const emptyPut = await apiRequest(request, 'PUT', route.path, {
          token: emptyScopeToken,
          headers: selectOrg(orgAId),
          data: route.putData,
        })
        expect(emptyPut.status(), `Empty-org-scope PUT ${route.name} must return 403`).toBe(403)
        expect(hasExpiredSelectedOrgCookie(emptyPut)).toBe(false)
      }

      // 5. Verify rejected PUT attempts did not mutate persisted tenant settings
      const finalTaskGet = await apiRequest(request, 'GET', TASK_SETTINGS_PATH, {
        token: fullAdminToken,
        headers: selectOrg(orgAId),
      })
      expect(finalTaskGet.status()).toBe(200)
      expect(
        (await readJsonSafe<{ taskPermissionsBusinessContext?: boolean }>(finalTaskGet))
          ?.taskPermissionsBusinessContext,
        'Rejected PUT attempts must not overwrite persisted task-settings',
      ).toBe(true)
    } finally {
      await runCleanups(request, cleanups)
    }
  })
})
