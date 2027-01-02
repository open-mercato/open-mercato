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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { requireUpgradeActionsModule } from './helpers/requireUpgradeActionsModule'

export const integrationMeta = {
  dependsOnModules: ['auth', 'configs', 'customers', 'directory', 'upgrade_actions'],
}

/**
 * TC-UPGRADE-ACTIONS-ORG-SCOPE: Authorized organization scope enforcement in /api/upgrade_actions/actions
 *
 * Verifies:
 * 1. A non-superadmin with `configs.manage` restricted to Org B (home Org A unauthorized,
 *    with a weaker role in Org A) can list and execute org-scoped upgrade actions strictly in Org B,
 *    never touching home Org A.
 * 2. Selecting unauthorized home Org A or unrelated Org C fails closed (403/422) without side effects.
 * 3. Selecting a stale/nonexistent organization fails closed with 422 (`organization_selection_invalid`),
 *    expiring `om_selected_org` on GET only and omitting `Set-Cookie` on POST.
 * 4. Explicit `__all__` selection fails closed with 400 (`organization_scope_required`) for both
 *    non-superadmins and superadmins (never falling back to home `auth.orgId`).
 * 5. Unselected requests where home Org A is outside allowed scope `[Org B]` fail closed with 403.
 * 6. Explicitly empty organization scope (`organizations: []`) fails closed with 403 on GET and POST.
 * 7. Forged `organizationId`/`organization_id`/`tenantId` body fields on POST fail closed with 403.
 * 8. Unauthenticated GET and POST return 401.
 */

const ACTIONS_PATH = '/api/upgrade_actions/actions'
const ACTION_ID = 'customers.seed-interaction-statuses'
const ALL_ORGS = '__all__'

type Cleanup = {
  superadminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return { superadminToken: null, userIds: [], roleIds: [], organizationIds: [] }
}

async function upgradeActionsEnabled(request: APIRequestContext, token: string): Promise<boolean> {
  const probe = await apiRequest(request, 'POST', ACTIONS_PATH, { token, data: { actionId: '' } })
  expect([400, 403]).toContain(probe.status())
  return probe.status() === 400
}

async function createUserWithRoles(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const email = `tc-ua-scope-${input.label}-${stamp}@example.com`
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

async function countLedgerRowsForOrg(tenantId: string, organizationId: string, actionId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      'select count(*)::text as count from upgrade_action_runs where tenant_id = $1 and organization_id = $2 and action_id = $3',
      [tenantId, organizationId, actionId],
    )
    return Number(result.rows[0]?.count ?? 0)
  })
}

async function cleanupFixtureOrgData(organizationIds: readonly string[]): Promise<void> {
  if (!organizationIds.length) return
  await withClient(async (client) => {
    await client.query('delete from upgrade_action_runs where organization_id = any($1::uuid[])', [organizationIds])
    await client.query('delete from dictionary_entries where organization_id = any($1::uuid[])', [organizationIds])
    await client.query('delete from dictionaries where organization_id = any($1::uuid[])', [organizationIds])
  })
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  await cleanupFixtureOrgData(cleanup.organizationIds)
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

test.describe('TC-UPGRADE-ACTIONS-ORG-SCOPE: authorized organization scope in /api/upgrade_actions/actions', () => {
  test.beforeEach(async ({ request }) => {
    await requireUpgradeActionsModule(request, await getAuthToken(request, 'superadmin'))
  })

  test('enforces authorized organization scope and fails closed on rejected, empty, __all__, and forged scope inputs', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    test.skip(!(await upgradeActionsEnabled(request, superadminToken)), 'Upgrade actions are disabled (UPGRADE_ACTIONS_ENABLED is off)')
    const { tenantId } = getTokenContext(superadminToken)
    const cleanup = createCleanup()
    cleanup.superadminToken = superadminToken

    try {
      const stamp = Date.now()
      const orgA = await createOrganizationFixture(request, superadminToken, {
        name: `QA Upgrade Scope Home Org A ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA Upgrade Scope Target Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        name: `QA Upgrade Scope Unrelated Org C ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgC)

      // Role granting configs.manage strictly in Org B.
      const orgBConfigsRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-ua-orgb-configs-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgBConfigsRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBConfigsRoleId,
        features: ['configs.manage'],
        organizations: [orgB],
      })

      // Weaker role in home Org A (no configs.manage).
      const orgAWeakRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-ua-orga-weak-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgAWeakRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgAWeakRoleId,
        features: ['customers.people.view'],
        organizations: [orgA],
      })

      // Role granting unrestricted tenant-wide configs.manage (organizations: null).
      const unrestrictedConfigsRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-ua-unrestricted-configs-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(unrestrictedConfigsRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrestrictedConfigsRoleId,
        features: ['configs.manage'],
        organizations: null,
      })

      // Role with explicitly empty organization scope.
      const emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-ua-empty-scope-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(emptyScopeRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['configs.manage'],
        organizations: [],
      })

      const dualRoleUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'dual',
        homeOrganizationId: orgA,
        roleIds: [orgAWeakRoleId, orgBConfigsRoleId],
      })
      const orgBOnlyUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'orgb-only',
        homeOrganizationId: orgA,
        roleIds: [orgBConfigsRoleId],
      })
      const emptyScopeUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'empty',
        homeOrganizationId: orgA,
        roleIds: [emptyScopeRoleId],
      })
      const unrestrictedAdmin = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'unrestricted',
        homeOrganizationId: orgA,
        roleIds: [unrestrictedConfigsRoleId],
      })

      // 1. Unauthenticated requests return 401.
      await withCredentialIsolatedRequest(async (isolated) => {
        const unauthGet = await isolated.fetch(ACTIONS_PATH, { method: 'GET' })
        expect(unauthGet.status(), 'Unauthenticated GET must return 401').toBe(401)
        const unauthPost = await isolated.fetch(ACTIONS_PATH, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          data: { actionId: ACTION_ID },
        })
        expect(unauthPost.status(), 'Unauthenticated POST must return 401').toBe(401)
      })

      // 2. Authorized Org B succeeds and mutates ONLY Org B (never home Org A).
      const getOrgB = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgB,
      })
      expect(getOrgB.status(), 'Authorized GET in Org B should return 200').toBe(200)

      const postOrgB = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgB,
        data: { actionId: ACTION_ID },
      })
      expect(postOrgB.status(), 'Authorized POST in Org B should return 200').toBe(200)
      expect(await countLedgerRowsForOrg(tenantId, orgB, ACTION_ID)).toBe(1)
      expect(await countLedgerRowsForOrg(tenantId, orgA, ACTION_ID)).toBe(0)
      expect(await countLedgerRowsForOrg(tenantId, orgC, ACTION_ID)).toBe(0)

      // 3. Selecting unauthorized home Org A fails closed with 403.
      const getDualOrgA = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgA,
      })
      expect(getDualOrgA.status(), 'dualRoleUser GET on unauthorized home Org A must return 403').toBe(403)

      const postDualOrgA = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgA,
        data: { actionId: ACTION_ID },
      })
      expect(postDualOrgA.status(), 'dualRoleUser POST on unauthorized home Org A must return 403').toBe(403)
      expect(await countLedgerRowsForOrg(tenantId, orgA, ACTION_ID)).toBe(0)

      // 4. Selecting unrelated Org C fails closed (403/422).
      const getDualOrgC = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgC,
      })
      expect([403, 422]).toContain(getDualOrgC.status())

      const postDualOrgC = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgC,
        data: { actionId: ACTION_ID },
      })
      expect([403, 422]).toContain(postDualOrgC.status())
      expect(await countLedgerRowsForOrg(tenantId, orgC, ACTION_ID)).toBe(0)

      // 5. Stale/nonexistent om_selected_org fails closed with 422; GET clears cookie, POST does not.
      const staleOrgId = randomUUID()
      const staleGet = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: orgBOnlyUser.token,
        selectedOrgId: staleOrgId,
      })
      expect(staleGet.status(), 'Stale om_selected_org GET must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(staleGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(staleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const stalePost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: orgBOnlyUser.token,
        selectedOrgId: staleOrgId,
        data: { actionId: ACTION_ID },
      })
      expect(stalePost.status(), 'Stale om_selected_org POST must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(stalePost)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(stalePost.headers()['set-cookie']).toBeUndefined()
      expect(await countLedgerRowsForOrg(tenantId, orgA, ACTION_ID)).toBe(0)

      // 6. Unselected request where home Org A is outside allowed scope [Org B] fails closed with 403.
      await withCredentialIsolatedRequest(async (isolated) => {
        const unselectedGet = await apiRequest(isolated, 'GET', ACTIONS_PATH, {
          token: orgBOnlyUser.token,
        })
        expect(unselectedGet.status(), 'Unselected GET with home Org A outside [Org B] must return 403').toBe(403)

        const unselectedPost = await apiRequest(isolated, 'POST', ACTIONS_PATH, {
          token: orgBOnlyUser.token,
          data: { actionId: ACTION_ID },
        })
        expect(unselectedPost.status(), 'Unselected POST with home Org A outside [Org B] must return 403').toBe(403)
      })
      expect(await countLedgerRowsForOrg(tenantId, orgA, ACTION_ID)).toBe(0)

      // 7. Explicitly empty org scope fails closed with 403 on GET and POST.
      const emptyGet = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: emptyScopeUser.token,
        selectedOrgId: orgA,
      })
      expect(emptyGet.status(), 'Empty org scope GET must return 403').toBe(403)

      const emptyPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: emptyScopeUser.token,
        selectedOrgId: orgA,
        data: { actionId: ACTION_ID },
      })
      expect(emptyPost.status(), 'Empty org scope POST must return 403').toBe(403)

      // 8. Forged body organizationId / organization_id / tenantId fails closed with 403.
      const forgedOrgPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgB,
        data: { actionId: ACTION_ID, organizationId: orgA },
      })
      expect(forgedOrgPost.status(), 'Forged body organizationId must return 403').toBe(403)

      const forgedSnakeOrgPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgB,
        data: { actionId: ACTION_ID, organization_id: orgA },
      })
      expect(forgedSnakeOrgPost.status(), 'Forged body organization_id must return 403').toBe(403)

      const forgedTenantPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgB,
        data: { actionId: ACTION_ID, tenantId: randomUUID() },
      })
      expect(forgedTenantPost.status(), 'Forged body tenantId must return 403').toBe(403)

      const forgedSnakeTenantPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: dualRoleUser.token,
        selectedOrgId: orgB,
        data: { actionId: ACTION_ID, tenant_id: randomUUID() },
      })
      expect(forgedSnakeTenantPost.status(), 'Forged body tenant_id must return 403').toBe(403)

      // 9. Explicit __all__ fails closed with 400 organization_scope_required for restricted non-superadmin,
      // unrestricted tenant admin, and superadmin (never falling back to home orgA).
      const allOrgsNonSuperGet = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: orgBOnlyUser.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsNonSuperGet.status(), 'Restricted non-superadmin GET with __all__ must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(allOrgsNonSuperGet)).toMatchObject({
        code: 'organization_scope_required',
      })

      const allOrgsNonSuperPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: orgBOnlyUser.token,
        selectedOrgId: ALL_ORGS,
        data: { actionId: ACTION_ID },
      })
      expect(allOrgsNonSuperPost.status(), 'Restricted non-superadmin POST with __all__ must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(allOrgsNonSuperPost)).toMatchObject({
        code: 'organization_scope_required',
      })

      const allOrgsUnrestrictedGet = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: unrestrictedAdmin.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsUnrestrictedGet.status(), 'Unrestricted tenant admin GET with __all__ must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(allOrgsUnrestrictedGet)).toMatchObject({
        code: 'organization_scope_required',
      })

      const allOrgsUnrestrictedPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: unrestrictedAdmin.token,
        selectedOrgId: ALL_ORGS,
        data: { actionId: ACTION_ID },
      })
      expect(allOrgsUnrestrictedPost.status(), 'Unrestricted tenant admin POST with __all__ must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(allOrgsUnrestrictedPost)).toMatchObject({
        code: 'organization_scope_required',
      })
      expect(await countLedgerRowsForOrg(tenantId, orgA, ACTION_ID)).toBe(0)

      const allOrgsSuperGet = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsSuperGet.status(), 'Superadmin GET with __all__ must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(allOrgsSuperGet)).toMatchObject({
        code: 'organization_scope_required',
      })

      const allOrgsSuperPost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { actionId: ACTION_ID },
      })
      expect(allOrgsSuperPost.status(), 'Superadmin POST with __all__ must return 400').toBe(400)
      expect(await readJsonSafe<{ code?: string }>(allOrgsSuperPost)).toMatchObject({
        code: 'organization_scope_required',
      })

      // 10. Superadmin with stale org fails closed with 422; GET clears cookie, POST does not.
      const superStaleGet = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(superStaleGet.status(), 'Superadmin stale GET must return 422').toBe(422)
      expect(superStaleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const superStalePost = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { actionId: ACTION_ID },
      })
      expect(superStalePost.status(), 'Superadmin stale POST must return 422').toBe(422)
      expect(superStalePost.headers()['set-cookie']).toBeUndefined()
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
