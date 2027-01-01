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

/**
 * TC-NOTIF-ADMIN-PREFS-ORG-SCOPE: authorized organization scope enforcement for
 * GET/PUT /api/notifications/admin/preferences.
 *
 * Verifies:
 * 1. Unauthenticated GET and PUT fail with 401.
 * 2. An org-restricted admin whose home organization is Org A, with
 *    `notifications.manage_user_preferences` granted ONLY in Org B:
 *    - Under selected Org B: can GET/PUT preferences for a target user in Org B (200),
 *      and is refused (403) for target users in Org A (home org!) or Org C.
 *    - Under selected Org A, Org C, or a nonexistent org UUID: fails closed (403/422)
 *      without mutating stored preferences; a 422 on GET clears `om_selected_org`,
 *      while a 422 on PUT does not clear the cookie.
 * 3. A mixed-role admin (home Org A, `notifications.view` in Org A,
 *    `notifications.manage_user_preferences` ONLY in Org B):
 *    - Under selected Org A: fails closed with 403 without clearing `om_selected_org`.
 *    - Under selected Org B: succeeds (200) for Org B target, fails closed (403) for Org A target.
 * 4. An explicitly empty organization scope (`organizations: []`) fails closed with 403
 *    on GET and PUT — even for a nonexistent target user UUID (no existence oracle).
 * 5. A multi-org restricted admin (home Org A, role in `[Org B, Org C]`) can manage
 *    targets in Org B and Org C (200) and is denied for a target in Org A (403).
 * 6. A superadmin succeeds under `__all__` for targets across orgs, while a stale/nonexistent
 *    `om_selected_org` fails closed with 422 (`organization_selection_invalid`).
 */

const PATH = '/api/notifications/admin/preferences'

type PreferenceItem = { notificationTypeId: string; channel: string; enabled: boolean }
type PreferencesResponse = { items: PreferenceItem[] }
type ErrorBody = { error?: string; code?: string }

type Cleanup = {
  superadminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return { superadminToken: null, userIds: [], roleIds: [], organizationIds: [] }
}

async function createTargetUser(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<{ userId: string }> {
  const stamp = randomUUID().slice(0, 8)
  const email = `tc-notif-admin-prefs-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(16).toString('hex')}`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: input.roleIds,
  })
  cleanup.userIds.push(userId)
  return { userId }
}

async function createUserWithRoles(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const email = `tc-notif-admin-prefs-${input.label}-${stamp}@example.com`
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

function hasClearedSelectedOrgCookie(headers: Record<string, string>): boolean {
  const setCookie = headers['set-cookie'] ?? ''
  return setCookie.includes(`${SELECTED_ORGANIZATION_COOKIE}=`) && setCookie.includes('Max-Age=0')
}

test.describe('TC-NOTIF-ADMIN-PREFS-ORG-SCOPE: authorized org scope in /api/notifications/admin/preferences', () => {
  test('enforces authorized organization scope across restricted, mixed-role, multi-org, empty-scope, and superadmin callers', async ({
    request,
  }) => {
    test.slow()
    const cleanup = createCleanup()

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: orgA } = getTokenContext(adminToken)

      const stamp = `${Date.now()}-${randomBytes(3).toString('hex')}`
      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA Notif Admin Prefs Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        name: `QA Notif Admin Prefs Org C ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgC)

      // 1. Unauthenticated GET and PUT fail with 401.
      const unauthGet = await withCredentialIsolatedRequest((isolated) =>
        isolated.get(`${PATH}?userId=${randomUUID()}`),
      )
      expect(unauthGet.status(), 'unauthenticated GET must return 401').toBe(401)
      const unauthPut = await withCredentialIsolatedRequest((isolated) =>
        isolated.put(PATH, {
          data: {
            userId: randomUUID(),
            preferences: [{ notificationTypeId: `qa.unauth.${stamp}`, channel: 'email', enabled: false }],
          },
        }),
      )
      expect(unauthPut.status(), 'unauthenticated PUT must return 401').toBe(401)

      // Create minimal target role and one target user per organization (Org A, Org B, Org C).
      const targetRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-notif-ap-target-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(targetRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: targetRoleId,
        features: ['notifications.view'],
      })

      const targetA = await createTargetUser(request, superadminToken, cleanup, {
        label: 'target-a',
        homeOrganizationId: orgA,
        roleIds: [targetRoleId],
      })
      const targetB = await createTargetUser(request, superadminToken, cleanup, {
        label: 'target-b',
        homeOrganizationId: orgB,
        roleIds: [targetRoleId],
      })
      const targetC = await createTargetUser(request, superadminToken, cleanup, {
        label: 'target-c',
        homeOrganizationId: orgC,
        roleIds: [targetRoleId],
      })

      // 2. Restricted-org admin: home Org A, granted notifications.manage_user_preferences ONLY in Org B.
      const restrictedOrgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-notif-ap-orgb-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(restrictedOrgBRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restrictedOrgBRoleId,
        features: ['notifications.manage_user_preferences'],
        organizations: [orgB],
      })
      const restrictedAdmin = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'restricted-orgb',
        homeOrganizationId: orgA,
        roleIds: [restrictedOrgBRoleId],
      })

      const typeOrgB = `qa.notif.ap.orgb.${stamp}`
      const typeOrgADenied = `qa.notif.ap.orga-denied.${stamp}`
      const typeStaleDenied = `qa.notif.ap.stale-denied.${stamp}`

      // Under selected Org B: PUT & GET on targetB succeed.
      const restrictedPutB = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: restrictedAdmin.token,
        selectedOrgId: orgB,
        data: {
          userId: targetB.userId,
          preferences: [{ notificationTypeId: typeOrgB, channel: 'email', enabled: false }],
        },
      })
      expect(restrictedPutB.status(), 'restricted admin (home Org A, role Org B) PUT targetB under Org B must succeed').toBe(200)

      const restrictedGetB = await apiRequestWithSelectedOrg(request, 'GET', `${PATH}?userId=${encodeURIComponent(targetB.userId)}`, {
        token: restrictedAdmin.token,
        selectedOrgId: orgB,
      })
      expect(restrictedGetB.status(), 'restricted admin GET targetB under Org B must succeed').toBe(200)
      const itemsB = (await readJsonSafe<PreferencesResponse>(restrictedGetB))?.items ?? []
      expect(itemsB).toContainEqual({ notificationTypeId: typeOrgB, channel: 'email', enabled: false })

      // Under selected Org B: targetA (admin's own home Org A, NOT in role scope!) and targetC must fail with 403.
      const restrictedGetA = await apiRequestWithSelectedOrg(request, 'GET', `${PATH}?userId=${encodeURIComponent(targetA.userId)}`, {
        token: restrictedAdmin.token,
        selectedOrgId: orgB,
      })
      expect(restrictedGetA.status(), 'restricted admin cannot GET target in unauthorized home Org A').toBe(403)

      const restrictedPutA = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: restrictedAdmin.token,
        selectedOrgId: orgB,
        data: {
          userId: targetA.userId,
          preferences: [{ notificationTypeId: typeOrgADenied, channel: 'email', enabled: false }],
        },
      })
      expect(restrictedPutA.status(), 'restricted admin cannot PUT target in unauthorized home Org A').toBe(403)

      const restrictedGetC = await apiRequestWithSelectedOrg(request, 'GET', `${PATH}?userId=${encodeURIComponent(targetC.userId)}`, {
        token: restrictedAdmin.token,
        selectedOrgId: orgB,
      })
      expect(restrictedGetC.status(), 'restricted admin cannot GET target in unauthorized Org C').toBe(403)

      // Without an org switcher cookie, scope must resolve to authorized Org B (never raw home Org A):
      // targetB succeeds (200) while targetA (admin's own home org) is refused (403).
      const restrictedNoCookieGetB = await withCredentialIsolatedRequest((isolated) =>
        apiRequest(isolated, 'GET', `${PATH}?userId=${encodeURIComponent(targetB.userId)}`, {
          token: restrictedAdmin.token,
        }),
      )
      expect(restrictedNoCookieGetB.status(), 'restricted admin without org cookie can GET targetB in authorized Org B').toBe(200)

      const restrictedNoCookieGetA = await withCredentialIsolatedRequest((isolated) =>
        apiRequest(isolated, 'GET', `${PATH}?userId=${encodeURIComponent(targetA.userId)}`, {
          token: restrictedAdmin.token,
        }),
      )
      expect(restrictedNoCookieGetA.status(), 'restricted admin without org cookie cannot GET targetA in unauthorized home Org A').toBe(403)

      // Selecting unauthorized Org A, unauthorized Org C, or a stale nonexistent UUID must fail closed.
      for (const badOrgId of [orgA, orgC, randomUUID()]) {
        const badGet = await apiRequestWithSelectedOrg(request, 'GET', `${PATH}?userId=${encodeURIComponent(targetB.userId)}`, {
          token: restrictedAdmin.token,
          selectedOrgId: badOrgId,
        })
        expect([403, 422], `GET with invalid/unauthorized org selection ${badOrgId} must fail closed`).toContain(badGet.status())
        if (badGet.status() === 422) {
          expect((await readJsonSafe<ErrorBody>(badGet))?.code).toBe('organization_selection_invalid')
          expect(hasClearedSelectedOrgCookie(badGet.headers()), '422 GET must clear stale om_selected_org cookie').toBe(true)
        }

        const badPut = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
          token: restrictedAdmin.token,
          selectedOrgId: badOrgId,
          data: {
            userId: targetB.userId,
            preferences: [{ notificationTypeId: typeStaleDenied, channel: 'email', enabled: false }],
          },
        })
        expect([403, 422], `PUT with invalid/unauthorized org selection ${badOrgId} must fail closed`).toContain(badPut.status())
        if (badPut.status() === 422) {
          expect((await readJsonSafe<ErrorBody>(badPut))?.code).toBe('organization_selection_invalid')
          expect(hasClearedSelectedOrgCookie(badPut.headers()), '422 PUT must NOT clear om_selected_org cookie').toBe(false)
        }
      }

      // Verify rejected writes did not mutate targetA or targetB.
      const verifyTargetA = await apiRequestWithSelectedOrg(request, 'GET', `${PATH}?userId=${encodeURIComponent(targetA.userId)}`, {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      })
      expect(verifyTargetA.status()).toBe(200)
      expect((await readJsonSafe<PreferencesResponse>(verifyTargetA))?.items ?? []).not.toContainEqual(
        expect.objectContaining({ notificationTypeId: typeOrgADenied }),
      )

      const verifyTargetB = await apiRequestWithSelectedOrg(request, 'GET', `${PATH}?userId=${encodeURIComponent(targetB.userId)}`, {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      })
      expect(verifyTargetB.status()).toBe(200)
      expect((await readJsonSafe<PreferencesResponse>(verifyTargetB))?.items ?? []).not.toContainEqual(
        expect.objectContaining({ notificationTypeId: typeStaleDenied }),
      )

      // 3. Mixed-role admin: home Org A, notifications.view in Org A, notifications.manage_user_preferences ONLY in Org B.
      const viewOrgARoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-notif-ap-view-orga-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(viewOrgARoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewOrgARoleId,
        features: ['notifications.view'],
        organizations: [orgA],
      })
      const mixedAdmin = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'mixed',
        homeOrganizationId: orgA,
        roleIds: [viewOrgARoleId, restrictedOrgBRoleId],
      })

      const mixedGetUnderOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?userId=${encodeURIComponent(targetB.userId)}`,
        {
          token: mixedAdmin.token,
          selectedOrgId: orgA,
        },
      )
      expect(mixedGetUnderOrgA.status(), 'mixed-role admin selecting Org A (lacking manage_user_preferences) must get 403').toBe(403)
      expect(
        hasClearedSelectedOrgCookie(mixedGetUnderOrgA.headers()),
        'feature-scope 403 must not clear om_selected_org cookie',
      ).toBe(false)

      const mixedGetTargetBUnderOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?userId=${encodeURIComponent(targetB.userId)}`,
        {
          token: mixedAdmin.token,
          selectedOrgId: orgB,
        },
      )
      expect(mixedGetTargetBUnderOrgB.status(), 'mixed-role admin under Org B can GET targetB').toBe(200)

      const mixedGetTargetAUnderOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?userId=${encodeURIComponent(targetA.userId)}`,
        {
          token: mixedAdmin.token,
          selectedOrgId: orgB,
        },
      )
      expect(mixedGetTargetAUnderOrgB.status(), 'mixed-role admin under Org B cannot GET targetA').toBe(403)

      // 4. Explicitly empty organization scope (`organizations: []`) fails closed with 403 even for a missing target UUID.
      const emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-notif-ap-empty-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(emptyScopeRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['notifications.manage_user_preferences'],
        organizations: [],
      })
      const emptyScopeAdmin = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'empty-scope',
        homeOrganizationId: orgA,
        roleIds: [emptyScopeRoleId],
      })

      const emptyGetMissing = await withCredentialIsolatedRequest((isolated) =>
        apiRequest(isolated, 'GET', `${PATH}?userId=${encodeURIComponent(randomUUID())}`, {
          token: emptyScopeAdmin.token,
        }),
      )
      expect(emptyGetMissing.status(), 'empty-scope caller GET missing user must return 403 (no 404 oracle)').toBe(403)

      const emptyPutExisting = await withCredentialIsolatedRequest((isolated) =>
        apiRequest(isolated, 'PUT', PATH, {
          token: emptyScopeAdmin.token,
          data: {
            userId: targetA.userId,
            preferences: [{ notificationTypeId: typeOrgADenied, channel: 'email', enabled: false }],
          },
        }),
      )
      expect(emptyPutExisting.status(), 'empty-scope caller PUT must return 403').toBe(403)

      // 5. Multi-org restricted admin (home Org A, role in [Org B, Org C]).
      const multiOrgRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-notif-ap-multiorg-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(multiOrgRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: multiOrgRoleId,
        features: ['notifications.manage_user_preferences'],
        organizations: [orgB, orgC],
      })
      const multiOrgAdmin = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'multi-org',
        homeOrganizationId: orgA,
        roleIds: [multiOrgRoleId],
      })

      const typeMultiOrgC = `qa.notif.ap.multiorg-c.${stamp}`
      const multiPutC = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: multiOrgAdmin.token,
        selectedOrgId: orgC,
        data: {
          userId: targetC.userId,
          preferences: [{ notificationTypeId: typeMultiOrgC, channel: 'email', enabled: false }],
        },
      })
      expect(multiPutC.status(), 'multi-org admin (home Org A, role [Org B, Org C]) PUT targetC under Org C must succeed').toBe(200)

      const multiGetC = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?userId=${encodeURIComponent(targetC.userId)}`,
        {
          token: multiOrgAdmin.token,
          selectedOrgId: orgC,
        },
      )
      expect(multiGetC.status()).toBe(200)
      expect((await readJsonSafe<PreferencesResponse>(multiGetC))?.items ?? []).toContainEqual({
        notificationTypeId: typeMultiOrgC,
        channel: 'email',
        enabled: false,
      })

      const multiGetA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?userId=${encodeURIComponent(targetA.userId)}`,
        {
          token: multiOrgAdmin.token,
          selectedOrgId: orgB,
        },
      )
      expect(multiGetA.status(), 'multi-org admin cannot read target in unauthorized home Org A').toBe(403)

      // 6. Superadmin under __all__ succeeds across orgs, while a nonexistent org cookie fails closed with 422.
      const typeSuperadmin = `qa.notif.ap.sa.${stamp}`
      const saPutA = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
        data: {
          userId: targetA.userId,
          preferences: [{ notificationTypeId: typeSuperadmin, channel: 'email', enabled: false }],
        },
      })
      expect(saPutA.status(), 'superadmin PUT under __all__ must succeed').toBe(200)

      const saGetA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?userId=${encodeURIComponent(targetA.userId)}`,
        {
          token: superadminToken,
          selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
        },
      )
      expect(saGetA.status(), 'superadmin GET under __all__ must succeed').toBe(200)
      expect((await readJsonSafe<PreferencesResponse>(saGetA))?.items ?? []).toContainEqual({
        notificationTypeId: typeSuperadmin,
        channel: 'email',
        enabled: false,
      })

      const staleOrgId = randomUUID()
      const saStaleGet = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?userId=${encodeURIComponent(targetA.userId)}`,
        {
          token: superadminToken,
          selectedOrgId: staleOrgId,
        },
      )
      expect(saStaleGet.status(), 'superadmin GET with nonexistent org cookie must fail closed with 422').toBe(422)
      expect((await readJsonSafe<ErrorBody>(saStaleGet))?.code).toBe('organization_selection_invalid')
      expect(hasClearedSelectedOrgCookie(saStaleGet.headers()), 'superadmin 422 GET must clear stale cookie').toBe(true)

      const saStalePut = await apiRequestWithSelectedOrg(request, 'PUT', PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: {
          userId: targetA.userId,
          preferences: [{ notificationTypeId: typeStaleDenied, channel: 'email', enabled: false }],
        },
      })
      expect(saStalePut.status(), 'superadmin PUT with nonexistent org cookie must fail closed with 422').toBe(422)
      expect((await readJsonSafe<ErrorBody>(saStalePut))?.code).toBe('organization_selection_invalid')
      expect(hasClearedSelectedOrgCookie(saStalePut.headers()), 'superadmin 422 PUT must NOT clear cookie').toBe(false)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
