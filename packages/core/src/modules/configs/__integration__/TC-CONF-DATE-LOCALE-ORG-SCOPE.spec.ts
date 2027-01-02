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
import { restoreDateLocaleSettingsAfterEach } from '@open-mercato/core/helpers/integration/dateLocaleFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'configs', 'audit_logs'] }

/**
 * TC-CONF-DATE-LOCALE-ORG-SCOPE: Authorized organization scope enforcement in /api/configs/date-locale
 *
 * Verifies:
 * 1. Unauthorized or nonexistent/stale `om_selected_org` fails closed with 422
 *    (`organization_selection_invalid`), clears the stale cookie on GET, preserves
 *    no Set-Cookie on PUT, and never reads/writes settings.
 * 2. Explicitly empty organization scope (`organizations: []`) fails closed with 403
 *    on both GET and PUT.
 * 3. Org-restricted callers with `configs.date_locale.view` + `configs.date_locale.manage`
 *    in Org B (home Org A unauthorized) can GET under Org B, get 422 under Org A,
 *    and are denied 403 on PUT under Org B (`requireTenantWideWriteAccess`).
 * 4. Tenant-wide admins (home Org A) selecting Org B stamp `organization_id = Org B`
 *    (not home Org A) on the `configs.date_locale.update` action log, and selecting
 *    `__all__` stamps `organization_id = null` (never falling back to raw home Org A).
 * 5. Superadmins selecting `__all__` or no organization cookie succeed on GET and PUT
 *    with `organization_id = null`, while a stale/nonexistent org cookie fails closed with 422.
 * 6. Unauthenticated GET and PUT fail with 401.
 */

const PATH = '/api/configs/date-locale'
const ALL_ORGS = '__all__'

type DateLocaleBody = {
  settings: Record<string, unknown>
  effective: Record<string, unknown>
  sources: Record<string, string>
  updatedAt: string | null
}

type Cleanup = {
  superadminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return { superadminToken: null, userIds: [], roleIds: [], organizationIds: [] }
}

async function createUserWithRoles(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const email = `tc-conf-dl-scope-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(16).toString('hex')}`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: input.roleIds,
  })
  cleanup.userIds.push(userId)
  const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
  return { userId, token }
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  for (const userId of cleanup.userIds) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of cleanup.roleIds) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const organizationId of cleanup.organizationIds) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

async function findLatestDateLocaleActionLog(
  tenantId: string,
  actorUserId: string,
  since: Date,
  excludeIds: readonly string[] = [],
) {
  return withClient(async (client) => {
    // Filter by unencrypted index columns (`command_id` is encrypted at rest via `audit_logs:action_log`).
    const result = await client.query<{
      id: string
      organization_id: string | null
      actor_user_id: string | null
      resource_kind: string | null
    }>(
      `select id, organization_id, actor_user_id, resource_kind
         from action_logs
        where tenant_id = $1
          and resource_kind = 'configs.date_locale'
          and resource_id = $2
          and actor_user_id = $3
          and created_at >= $4
          and not (id = any($5::uuid[]))
        order by created_at desc
        limit 1`,
      [tenantId, tenantId, actorUserId, since.toISOString(), [...excludeIds]],
    )
    return result.rows[0] ?? null
  })
}

test.describe('TC-CONF-DATE-LOCALE-ORG-SCOPE: authorized organization scope in /api/configs/date-locale', () => {
  test.describe.configure({ mode: 'serial' })
  restoreDateLocaleSettingsAfterEach()

  test('enforces authorized org scope on GET and PUT, fails closed on rejected/empty scope, and preserves tenant-wide behavior', async ({
    request,
  }) => {
    test.slow()
    const cleanup = createCleanup()
    let originalSettings: Record<string, unknown> | null = null
    let adminToken: string | null = null
    const createdActionLogIds: string[] = []

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: orgA } = getTokenContext(adminToken)
      const superadminContext = getTokenScope(superadminToken)

      const initialResponse = await apiRequest(request, 'GET', PATH, { token: adminToken })
      expect(initialResponse.status()).toBe(200)
      originalSettings = ((await initialResponse.json()) as DateLocaleBody).settings

      const stamp = randomUUID().slice(0, 8)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CONF-DL-SCOPE Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      const nonexistentOrgId = randomUUID()

      // Role 1: org-restricted role granting view + manage ONLY in Org B (user's home org will be Org A).
      const orgBRestrictedRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-dl-orgb-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgBRestrictedRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRestrictedRoleId,
        features: ['configs.date_locale.view', 'configs.date_locale.manage'],
        organizations: [orgB],
      })

      // Role 2: explicitly empty organization scope (deny-all).
      const emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-dl-empty-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(emptyScopeRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['configs.date_locale.view', 'configs.date_locale.manage'],
        organizations: [],
      })

      // Role 3: tenant-wide unrestricted role (view + manage across all orgs).
      const tenantWideRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-dl-tenantwide-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(tenantWideRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantWideRoleId,
        features: ['configs.date_locale.view', 'configs.date_locale.manage'],
        organizations: null,
      })

      const orgBUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'orgb-only',
        homeOrganizationId: orgA,
        roleIds: [orgBRestrictedRoleId],
      })
      const emptyScopeUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'empty-scope',
        homeOrganizationId: orgA,
        roleIds: [emptyScopeRoleId],
      })
      const tenantWideUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'tenant-wide',
        homeOrganizationId: orgA,
        roleIds: [tenantWideRoleId],
      })

      // 1. Unauthenticated callers get 401 on GET and PUT.
      const unauthStatuses = await withCredentialIsolatedRequest(async (isolated) => {
        const getRes = await isolated.get(PATH)
        const putRes = await isolated.put(PATH, { data: { timeZone: 'UTC' } })
        return { getStatus: getRes.status(), putStatus: putRes.status() }
      })
      expect(unauthStatuses.getStatus).toBe(401)
      expect(unauthStatuses.putStatus).toBe(401)

      // 2. Org-restricted actor (home Org A unauthorized, granted in Org B only):
      //    - GET with unauthorized home Org A -> 422 organization_selection_invalid + clears stale cookie.
      const rejectedGetHome = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgA,
      })
      expect(rejectedGetHome.status(), 'GET with unauthorized home Org A must fail closed with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(rejectedGetHome)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(rejectedGetHome.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      //    - PUT with unauthorized home Org A -> 422 organization_selection_invalid, NO Set-Cookie header.
      const rejectedPutHome = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgA,
        data: { timeZone: 'Asia/Tokyo' },
      })
      expect(rejectedPutHome.status(), 'PUT with unauthorized home Org A must fail closed with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(rejectedPutHome)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(rejectedPutHome.headers()['set-cookie']).toBeUndefined()

      //    - GET with authorized Org B -> 200.
      const allowedGetOrgB = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgB,
      })
      expect(allowedGetOrgB.status(), 'GET with authorized Org B must succeed').toBe(200)

      //    - PUT with authorized Org B (org-restricted, NOT tenant-wide) -> 403 via requireTenantWideWriteAccess.
      const deniedRestrictedPutOrgB = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgB,
        data: { timeZone: 'Asia/Tokyo' },
      })
      expect(deniedRestrictedPutOrgB.status(), 'PUT by org-restricted actor must fail with 403').toBe(403)

      // 3. Explicitly empty organization scope -> 403 on GET and PUT.
      const emptyGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: emptyScopeUser.token,
        selectedOrgId: orgA,
      })
      expect(emptyGet.status(), 'GET with explicitly empty org scope must fail closed with 403').toBe(403)

      const emptyPut = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: emptyScopeUser.token,
        selectedOrgId: orgA,
        data: { timeZone: 'Asia/Tokyo' },
      })
      expect(emptyPut.status(), 'PUT with explicitly empty org scope must fail closed with 403').toBe(403)

      // 4. Tenant-wide admin (home Org A):
      //    - Stale/nonexistent org cookie fails closed with 422 (clears cookie on GET, preserves none on PUT).
      const staleGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: nonexistentOrgId,
      })
      expect(staleGet.status(), 'GET with nonexistent selected org must fail closed with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(staleGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(staleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const stalePut = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: nonexistentOrgId,
        data: { timeZone: 'Asia/Tokyo' },
      })
      expect(stalePut.status(), 'PUT with nonexistent selected org must fail closed with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(stalePut)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(stalePut.headers()['set-cookie']).toBeUndefined()

      // Verify none of the rejected/denied PUTs mutated stored settings.
      const afterNegativeChecks = await apiRequest(request, 'GET', PATH, { token: adminToken })
      expect(afterNegativeChecks.status()).toBe(200)
      expect(((await afterNegativeChecks.json()) as DateLocaleBody).settings).toEqual(originalSettings)

      //    - Selecting Org B succeeds and stamps Org B (NOT home Org A) into action_logs.
      const beforeOrgBWrite = new Date(Date.now() - 1000)
      const putOrgB = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: orgB,
        data: { ...originalSettings, timeZone: 'Europe/Warsaw' },
      })
      expect(putOrgB.status(), 'tenant-wide admin PUT under Org B must succeed').toBe(200)
      const orgBLog = await findLatestDateLocaleActionLog(tenantId, tenantWideUser.userId, beforeOrgBWrite, createdActionLogIds)
      expect(orgBLog, 'action log entry must be recorded for Org B PUT').not.toBeNull()
      expect(orgBLog?.organization_id, 'action log must record authorized selected Org B, not home Org A').toBe(orgB)
      if (orgBLog?.id) createdActionLogIds.push(orgBLog.id)

      //    - Selecting __all__ succeeds and stamps organization_id = null (never falls back to home Org A).
      const beforeAllOrgsWrite = new Date(Date.now() - 1000)
      const putAllOrgs = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: ALL_ORGS,
        data: { ...originalSettings, timeZone: 'UTC' },
      })
      expect(putAllOrgs.status(), 'tenant-wide admin PUT under __all__ must succeed').toBe(200)
      const allOrgsLog = await findLatestDateLocaleActionLog(tenantId, tenantWideUser.userId, beforeAllOrgsWrite, createdActionLogIds)
      expect(allOrgsLog, 'action log entry must be recorded for __all__ PUT').not.toBeNull()
      expect(allOrgsLog?.organization_id, 'action log under __all__ must be null, never home Org A').toBeNull()
      if (allOrgsLog?.id) createdActionLogIds.push(allOrgsLog.id)

      // 5. Superadmin:
      //    - Stale/nonexistent org cookie fails closed with 422 on GET and PUT.
      const superadminStaleGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: superadminToken,
        selectedOrgId: nonexistentOrgId,
      })
      expect(superadminStaleGet.status(), 'superadmin GET with nonexistent selected org must fail closed with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(superadminStaleGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(superadminStaleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const superadminStalePut = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: superadminToken,
        selectedOrgId: nonexistentOrgId,
        data: { ...originalSettings, timeZone: 'Asia/Tokyo' },
      })
      expect(superadminStalePut.status(), 'superadmin PUT with nonexistent selected org must fail closed with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(superadminStalePut)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(superadminStalePut.headers()['set-cookie']).toBeUndefined()

      //    - Superadmin with __all__ succeeds on GET and PUT with organization_id = null.
      expect(superadminContext.userId, 'superadmin token must include userId (sub)').toBeTruthy()
      const superadminTenantId = superadminContext.tenantId || tenantId

      const superadminGetAll = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(superadminGetAll.status(), 'superadmin GET under __all__ must succeed').toBe(200)

      const beforeSuperadminAllWrite = new Date(Date.now() - 1000)
      const superadminPutAll = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { ...originalSettings, timeZone: 'Europe/Berlin' },
      })
      expect(superadminPutAll.status(), 'superadmin PUT under __all__ must succeed').toBe(200)
      const superadminAllLog = await findLatestDateLocaleActionLog(
        superadminTenantId,
        superadminContext.userId,
        beforeSuperadminAllWrite,
        createdActionLogIds,
      )
      expect(superadminAllLog, 'action log entry must be recorded for superadmin __all__ PUT').not.toBeNull()
      expect(superadminAllLog?.organization_id).toBeNull()
      if (superadminAllLog?.id) createdActionLogIds.push(superadminAllLog.id)

      //    - Superadmin with no organization cookie succeeds on GET and PUT with organization_id = null.
      const beforeSuperadminNoCookieWrite = new Date(Date.now() - 1000)
      const superadminNoCookie = await withCredentialIsolatedRequest(async (isolated) => {
        const getRes = await apiRequest(isolated, 'GET', PATH, {
          token: superadminToken,
          headers: { Cookie: '' },
        })
        const putRes = await apiRequest(isolated, 'PUT', PATH, {
          token: superadminToken,
          headers: { Cookie: '' },
          data: { ...originalSettings, timeZone: 'Europe/London' },
        })
        return { getStatus: getRes.status(), putStatus: putRes.status() }
      })
      expect(superadminNoCookie.getStatus, 'superadmin GET with no org cookie must succeed').toBe(200)
      expect(superadminNoCookie.putStatus, 'superadmin PUT with no org cookie must succeed').toBe(200)
      const superadminNoCookieLog = await findLatestDateLocaleActionLog(
        superadminTenantId,
        superadminContext.userId,
        beforeSuperadminNoCookieWrite,
        createdActionLogIds,
      )
      expect(superadminNoCookieLog, 'action log entry must be recorded for superadmin no-cookie PUT').not.toBeNull()
      expect(superadminNoCookieLog?.organization_id).toBeNull()
      if (superadminNoCookieLog?.id) createdActionLogIds.push(superadminNoCookieLog.id)
    } finally {
      if (adminToken && originalSettings) {
        await apiRequest(request, 'PUT', PATH, { token: adminToken, data: originalSettings }).catch(() => undefined)
      }
      if (createdActionLogIds.length > 0) {
        await withClient((client) =>
          client.query('delete from action_logs where id = any($1::uuid[])', [createdActionLogIds]),
        ).catch(() => undefined)
      }
      await runCleanup(request, cleanup)
    }
  })
})
