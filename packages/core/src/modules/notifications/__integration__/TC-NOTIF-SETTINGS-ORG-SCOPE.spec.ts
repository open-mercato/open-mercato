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
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'configs', 'notifications'],
}

/**
 * TC-NOTIF-SETTINGS-ORG-SCOPE: Authorized organization scope enforcement in /api/notifications/settings
 *
 * Verifies:
 * 1. Unauthorized or nonexistent/stale `om_selected_org` fails closed with 422
 *    (`organization_selection_invalid`), clears the stale cookie on GET, does not
 *    set a cookie on POST, and never mutates stored delivery settings.
 * 2. Explicitly empty organization scope (`organizations: []`) fails closed with 403
 *    on both GET and POST.
 * 3. Org-restricted callers with `notifications.manage` ONLY in Org B (home Org A
 *    unauthorized) can GET under Org B (200), fail closed under Org A or Org C, and
 *    are denied 403 on POST under Org B (`requireTenantWideWriteAccess`).
 * 4. Tenant-wide admins (home Org A, `organizations: null`) succeed on GET and POST
 *    under selected Org B and under `__all__`, while failing closed with 422 on a
 *    stale/nonexistent org cookie.
 * 5. Superadmins succeed on GET and POST under `__all__` and with no org cookie,
 *    while failing closed with 422 on a stale/nonexistent org cookie.
 * 6. Unauthenticated GET and POST fail with 401.
 */

const PATH = '/api/notifications/settings'

type NotificationSettingsBody = {
  settings: {
    appUrl?: string
    panelPath: string
    strategies: {
      database: { enabled: boolean }
      email: { enabled: boolean; from?: string; replyTo?: string; subjectPrefix?: string }
      custom?: Record<string, { enabled?: boolean; config?: unknown }>
    }
  }
  updatedAt?: string
}

type NotificationSettingsUpdateBody = NotificationSettingsBody & {
  ok?: boolean
}

type ErrorBody = {
  error?: string
  code?: string
  requiredFeatures?: unknown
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
  const email = `tc-notif-settings-scope-${input.label}-${stamp}@example.com`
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

test.describe('TC-NOTIF-SETTINGS-ORG-SCOPE: authorized organization scope in /api/notifications/settings', () => {
  test('enforces authorized org scope on GET and POST, fails closed on rejected/empty scope, and preserves tenant-wide write posture', async ({
    request,
  }) => {
    test.slow()
    const cleanup = createCleanup()
    let superadminToken: string | null = null
    let originalSettings: NotificationSettingsBody['settings'] | null = null
    let settingsMutated = false
    let lastSavedUpdatedAt: string | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: orgA } = getTokenContext(adminToken)

      const initialRes = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      })
      expect(initialRes.status(), 'superadmin baseline GET /api/notifications/settings must succeed').toBe(200)
      const initialBody = await readJsonSafe<NotificationSettingsBody>(initialRes)
      expect(initialBody?.settings).toBeTruthy()
      originalSettings = initialBody!.settings
      lastSavedUpdatedAt = initialBody?.updatedAt ?? null

      // Unauthenticated GET and POST fail with 401.
      const unauthGet = await withCredentialIsolatedRequest((isolated) =>
        isolated.get(PATH),
      )
      expect(unauthGet.status(), 'unauthenticated GET must return 401').toBe(401)
      const unauthPost = await withCredentialIsolatedRequest((isolated) =>
        isolated.post(PATH, { data: { panelPath: '/backend/notifications' } }),
      )
      expect(unauthPost.status(), 'unauthenticated POST must return 401').toBe(401)

      const stamp = randomUUID().slice(0, 8)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-NOTIF-SETTINGS Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        name: `TC-NOTIF-SETTINGS Org C ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgC)
      const nonexistentOrgId = randomUUID()

      // Role 1: org-restricted role granting notifications.manage ONLY in Org B (user's home org is Org A).
      const orgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-notif-settings-orgb-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgBRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRoleId,
        features: ['notifications.manage'],
        organizations: [orgB],
      })

      // Role 2: explicitly empty organization scope (deny-all).
      const emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-notif-settings-empty-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(emptyScopeRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['notifications.manage'],
        organizations: [],
      })

      // Role 3: tenant-wide non-superadmin role (all organizations).
      const tenantWideRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-notif-settings-tenantwide-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(tenantWideRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantWideRoleId,
        features: ['notifications.manage'],
        organizations: null,
      })

      // Role 4: Org A view-only role (paired with orgBRoleId to exercise 2-role feature-scope rejection).
      const orgAViewRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-notif-settings-orgaview-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgAViewRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgAViewRoleId,
        features: ['notifications.view'],
        organizations: [orgA],
      })

      const orgBUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'orgb',
        homeOrganizationId: orgA,
        roleIds: [orgBRoleId],
      })
      const splitFeatureUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'split',
        homeOrganizationId: orgA,
        roleIds: [orgAViewRoleId, orgBRoleId],
      })
      const emptyScopeUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'empty',
        homeOrganizationId: orgA,
        roleIds: [emptyScopeRoleId],
      })
      const tenantWideUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'tenantwide',
        homeOrganizationId: orgA,
        roleIds: [tenantWideRoleId],
      })

      // 1. Explicitly empty organization scope fails closed with 403 on GET and POST (even with an explicit org cookie).
      const emptyGet = await apiRequest(request, 'GET', PATH, { token: emptyScopeUser.token })
      expect(emptyGet.status(), 'empty org scope GET must return 403').toBe(403)
      const emptyCookieGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: emptyScopeUser.token,
        selectedOrgId: orgB,
      })
      expect(emptyCookieGet.status(), 'empty org scope GET with explicit cookie must return 403').toBe(403)
      expect(emptyCookieGet.headers()['set-cookie']).toBeUndefined()
      const emptyPost = await apiRequest(request, 'POST', PATH, {
        token: emptyScopeUser.token,
        data: { panelPath: '/backend/notifications-empty' },
      })
      expect(emptyPost.status(), 'empty org scope POST must return 403').toBe(403)

      // 1b. Split-feature user (notifications.view in Org A, notifications.manage in Org B):
      //     selecting Org A hits feature-scope rejection (403, no stale-cookie clear).
      const splitOrgAGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: splitFeatureUser.token,
        selectedOrgId: orgA,
      })
      expect(splitOrgAGet.status(), 'split-feature GET in Org A without notifications.manage must return 403').toBe(403)
      expect(splitOrgAGet.headers()['set-cookie']).toBeUndefined()
      const splitOrgAPost = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
        token: splitFeatureUser.token,
        selectedOrgId: orgA,
        data: { panelPath: '/backend/notifications-split-denied' },
      })
      expect(splitOrgAPost.status(), 'split-feature POST in Org A without notifications.manage must return 403').toBe(403)
      expect(splitOrgAPost.headers()['set-cookie']).toBeUndefined()
      const splitOrgBGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: splitFeatureUser.token,
        selectedOrgId: orgB,
      })
      expect(splitOrgBGet.status(), 'split-feature GET in authorized Org B must return 200').toBe(200)

      // 2. Org-restricted admin (authorized ONLY in Org B, home Org A):
      //    - GET under authorized Org B succeeds (200).
      const orgBGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgB,
      })
      expect(orgBGet.status(), 'org-restricted GET under authorized Org B must return 200').toBe(200)

      //    - POST under authorized Org B is denied 403 by requireTenantWideWriteAccess (not dispatcher).
      const orgBPostDenied = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgB,
        data: { panelPath: '/backend/notifications-orgb-denied' },
      })
      expect(orgBPostDenied.status(), 'org-restricted POST under Org B must return 403').toBe(403)
      expect((await readJsonSafe<ErrorBody>(orgBPostDenied))?.requiredFeatures).toBeUndefined()

      //    - Selecting unauthorized home Org A fails closed (422 organization_selection_invalid or 403).
      const orgAGetDenied = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgA,
      })
      expect([403, 422], 'org-restricted GET selecting unauthorized home Org A must fail closed').toContain(
        orgAGetDenied.status(),
      )
      if (orgAGetDenied.status() === 422) {
        expect(await readJsonSafe<ErrorBody>(orgAGetDenied)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(orgAGetDenied.headers()['set-cookie'] ?? '').toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
      }

      const orgAPostDenied = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
        token: orgBUser.token,
        selectedOrgId: orgA,
        data: { panelPath: '/backend/notifications-orga-denied' },
      })
      expect([403, 422], 'org-restricted POST selecting unauthorized home Org A must fail closed').toContain(
        orgAPostDenied.status(),
      )
      expect(orgAPostDenied.headers()['set-cookie']).toBeUndefined()

      //    - Selecting unauthorized Org C or nonexistent org fails closed with 422 on GET (clearing cookie) and POST (no cookie).
      for (const badOrgId of [orgC, nonexistentOrgId]) {
        const badGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
          token: orgBUser.token,
          selectedOrgId: badOrgId,
        })
        expect(badGet.status(), `GET with unauthorized/stale org ${badOrgId} must return 422`).toBe(422)
        expect(await readJsonSafe<ErrorBody>(badGet)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(badGet.headers()['set-cookie'] ?? '').toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)

        const badPost = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
          token: orgBUser.token,
          selectedOrgId: badOrgId,
          data: { panelPath: '/backend/notifications-bad-org' },
        })
        expect(badPost.status(), `POST with unauthorized/stale org ${badOrgId} must return 422`).toBe(422)
        expect(await readJsonSafe<ErrorBody>(badPost)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(badPost.headers()['set-cookie']).toBeUndefined()
      }

      // 3. Tenant-wide admin (home Org A, all orgs):
      //    - Stale/nonexistent or malformed org selection fails closed with 422 on GET (clearing cookie) and POST (no cookie).
      for (const invalidSelection of [nonexistentOrgId, 'not-a-uuid']) {
        const twStaleGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
          token: tenantWideUser.token,
          selectedOrgId: invalidSelection,
        })
        expect(twStaleGet.status(), `tenant-wide GET with invalid org ${invalidSelection} must return 422`).toBe(422)
        expect(await readJsonSafe<ErrorBody>(twStaleGet)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(twStaleGet.headers()['set-cookie'] ?? '').toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)

        const twStalePost = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
          token: tenantWideUser.token,
          selectedOrgId: invalidSelection,
          data: { panelPath: '/backend/notifications-stale-denied' },
        })
        expect(twStalePost.status(), `tenant-wide POST with invalid org ${invalidSelection} must return 422`).toBe(422)
        expect(await readJsonSafe<ErrorBody>(twStalePost)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(twStalePost.headers()['set-cookie']).toBeUndefined()
      }

      //    - Verify no rejected write mutated stored settings.
      const unchangedRes = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      })
      expect(unchangedRes.status()).toBe(200)
      expect((await readJsonSafe<NotificationSettingsBody>(unchangedRes))?.settings.panelPath).toBe(
        originalSettings.panelPath,
      )

      //    - Authorized selected Org B succeeds on GET and POST.
      const twOrgBGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: orgB,
      })
      expect(twOrgBGet.status(), 'tenant-wide GET under Org B must return 200').toBe(200)

      const twOrgBPost = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: orgB,
        data: { ...originalSettings, panelPath: '/backend/notifications-orgb-ok' },
      })
      if (twOrgBPost.ok()) settingsMutated = true
      const twOrgBPostBody = await readJsonSafe<NotificationSettingsUpdateBody>(twOrgBPost)
      if (twOrgBPostBody?.updatedAt) lastSavedUpdatedAt = twOrgBPostBody.updatedAt
      expect(twOrgBPost.status(), 'tenant-wide POST under Org B must return 200').toBe(200)
      expect(twOrgBPostBody).toMatchObject({
        ok: true,
        settings: { panelPath: '/backend/notifications-orgb-ok' },
      })

      //    - All-organizations selection (`__all__`) succeeds on GET and POST.
      const twAllGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      })
      expect(twAllGet.status(), 'tenant-wide GET under __all__ must return 200').toBe(200)

      const twAllPost = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
        token: tenantWideUser.token,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
        data: { ...originalSettings, panelPath: '/backend/notifications-all-ok' },
      })
      if (twAllPost.ok()) settingsMutated = true
      const twAllPostBody = await readJsonSafe<NotificationSettingsUpdateBody>(twAllPost)
      if (twAllPostBody?.updatedAt) lastSavedUpdatedAt = twAllPostBody.updatedAt
      expect(twAllPost.status(), 'tenant-wide POST under __all__ must return 200').toBe(200)
      expect(twAllPostBody).toMatchObject({
        ok: true,
        settings: { panelPath: '/backend/notifications-all-ok' },
      })

      // 4. Superadmin:
      //    - Stale/nonexistent org cookie fails closed with 422 on GET (clearing cookie) and POST (no cookie).
      const saStaleGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: superadminToken,
        selectedOrgId: nonexistentOrgId,
      })
      expect(saStaleGet.status(), 'superadmin GET with nonexistent org must return 422').toBe(422)
      expect(await readJsonSafe<ErrorBody>(saStaleGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(saStaleGet.headers()['set-cookie'] ?? '').toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)

      const saStalePost = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
        token: superadminToken,
        selectedOrgId: nonexistentOrgId,
        data: { ...originalSettings, panelPath: '/backend/notifications-sa-stale' },
      })
      expect(saStalePost.status(), 'superadmin POST with nonexistent org must return 422').toBe(422)
      expect(await readJsonSafe<ErrorBody>(saStalePost)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(saStalePost.headers()['set-cookie']).toBeUndefined()

      //    - Superadmin under `__all__` and with no org cookie succeeds on GET and POST.
      const saAllGet = await apiRequestWithSelectedOrg(request, 'GET', PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      })
      expect(saAllGet.status(), 'superadmin GET under __all__ must return 200').toBe(200)

      const saAllPost = await apiRequestWithSelectedOrg(request, 'POST', PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
        data: { ...originalSettings, panelPath: '/backend/notifications-sa-all' },
      })
      if (saAllPost.ok()) settingsMutated = true
      const saAllPostBody = await readJsonSafe<NotificationSettingsUpdateBody>(saAllPost)
      if (saAllPostBody?.updatedAt) lastSavedUpdatedAt = saAllPostBody.updatedAt
      expect(saAllPost.status(), 'superadmin POST under __all__ must return 200').toBe(200)
      expect(saAllPostBody).toMatchObject({
        ok: true,
        settings: { panelPath: '/backend/notifications-sa-all' },
      })

      const saNoCookie = await withCredentialIsolatedRequest(async (isolated) => {
        const getRes = await apiRequest(isolated, 'GET', PATH, {
          token: superadminToken!,
        })
        const postRes = await apiRequest(isolated, 'POST', PATH, {
          token: superadminToken!,
          data: { ...originalSettings, panelPath: '/backend/notifications-sa-nocookie' },
        })
        const postBody = await readJsonSafe<NotificationSettingsUpdateBody>(postRes)
        return { getStatus: getRes.status(), postOk: postRes.ok(), postStatus: postRes.status(), postBody }
      })
      if (saNoCookie.postOk) settingsMutated = true
      if (saNoCookie.postBody?.updatedAt) lastSavedUpdatedAt = saNoCookie.postBody.updatedAt
      expect(saNoCookie.getStatus, 'superadmin GET with no org cookie must return 200').toBe(200)
      expect(saNoCookie.postStatus, 'superadmin POST with no org cookie must return 200').toBe(200)
      expect(saNoCookie.postBody).toMatchObject({
        ok: true,
        settings: { panelPath: '/backend/notifications-sa-nocookie' },
      })
    } finally {
      try {
        if (settingsMutated && superadminToken && originalSettings) {
          const restoreRes = await withCredentialIsolatedRequest((isolated) =>
            apiRequest(isolated, 'POST', PATH, {
              token: superadminToken!,
              headers: {
                Cookie: `${SELECTED_ORGANIZATION_COOKIE}=${ALL_ORGANIZATIONS_COOKIE_VALUE}`,
                ...(lastSavedUpdatedAt
                  ? { 'x-om-ext-optimistic-lock-expected-updated-at': lastSavedUpdatedAt }
                  : {}),
              },
              data: originalSettings,
            }),
          )
          expect(restoreRes.status(), 'restore original notification delivery settings must succeed').toBe(200)
        }
      } finally {
        await runCleanup(request, cleanup)
      }
    }
  })
})
