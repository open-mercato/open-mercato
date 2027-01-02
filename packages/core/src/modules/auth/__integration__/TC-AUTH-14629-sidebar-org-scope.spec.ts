import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory'],
}

/**
 * TC-AUTH-14629: Auth sidebar routes scope to the authorized selected organization.
 *
 * Verifies:
 * 1. A user whose home org is Org A and who holds `auth.sidebar.manage` ONLY in Org B
 *    can select Org B (`om_selected_org=orgB`), read/write preferences and variants scoped
 *    to Org B, and cannot read, mutate, deactivate, or delete Org A's preferences or variants.
 * 2. Selecting Org A (where the user lacks `auth.sidebar.manage`) returns 403 on write routes
 *    and role-scoped reads, and selecting an inaccessible Org C fails closed (422
 *    `organization_selection_invalid`). A user with an explicitly empty org scope (`[]`)
 *    fails closed with 403 across sidebar routes.
 * 3. The documented display-only exception for issue #13902 is preserved: a limited admin
 *    with `auth.sidebar.manage` in the selected authorized Org B may still read/write/delete
 *    role sidebar preferences.
 */

type Cleanup = {
  superadminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function orgCookieHeader(organizationId: string): Record<string, string> {
  return { cookie: `om_selected_org=${encodeURIComponent(organizationId)}` }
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

test.describe('TC-AUTH-14629: auth sidebar routes authorized selected-organization scoping', () => {
  test('scopes sidebar preferences and variants to authorized selected Org B, blocks unauthorized orgs, and preserves #13902 role writes', async ({ request }) => {
    const cleanup: Cleanup = {
      superadminToken: null,
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId } = getTokenContext(adminToken)
      const stamp = randomUUID()

      const orgA = await createOrganizationFixture(request, superadminToken, {
        name: `TC-AUTH-14629 Org A ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgA)

      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-AUTH-14629 Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      const orgC = await createOrganizationFixture(request, superadminToken, {
        name: `TC-AUTH-14629 Org C ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgC)

      // Role A initially grants `auth.sidebar.manage` in Org A so we can seed an Org A
      // preference + active variant through the real API, then we revoke `auth.sidebar.manage`
      // from Role A so the user holds `auth.sidebar.manage` ONLY in Org B.
      const roleA = await createRoleFixture(request, superadminToken, {
        name: `TC-AUTH-14629 RoleA ${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(roleA)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleA,
        features: ['customers.view', 'auth.sidebar.manage'],
        organizations: [orgA],
      })

      const roleB = await createRoleFixture(request, superadminToken, {
        name: `TC-AUTH-14629 RoleB ${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(roleB)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleB,
        features: ['auth.sidebar.manage'],
        organizations: [orgB],
      })

      const emptyScopeRole = await createRoleFixture(request, superadminToken, {
        name: `TC-AUTH-14629 Empty ${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(emptyScopeRole)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRole,
        features: ['auth.sidebar.manage'],
        organizations: [],
      })

      const userEmail = `tc-auth-14629-user-${stamp}@example.com`
      const userPassword = `Aa1!${randomBytes(20).toString('hex')}`
      const userId = await createUserFixture(request, superadminToken, {
        email: userEmail,
        password: userPassword,
        organizationId: orgA, // home org is Org A
        roles: [roleA, roleB],
      })
      cleanup.userIds.push(userId)

      const emptyUserEmail = `tc-auth-14629-empty-${stamp}@example.com`
      const emptyUserPassword = `Aa1!${randomBytes(20).toString('hex')}`
      const emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyUserEmail,
        password: emptyUserPassword,
        organizationId: orgA,
        roles: [emptyScopeRole],
      })
      cleanup.userIds.push(emptyUserId)

      const orgBOnlyEmail = `tc-auth-14629-orgb-${stamp}@example.com`
      const orgBOnlyPassword = `Aa1!${randomBytes(20).toString('hex')}`
      const orgBOnlyUserId = await createUserFixture(request, superadminToken, {
        email: orgBOnlyEmail,
        password: orgBOnlyPassword,
        organizationId: orgB,
        roles: [roleB],
      })
      cleanup.userIds.push(orgBOnlyUserId)

      const userToken = await getAuthToken(request, userEmail, userPassword)
      const emptyUserToken = await getAuthToken(request, emptyUserEmail, emptyUserPassword)
      const orgBOnlyToken = await getAuthToken(request, orgBOnlyEmail, orgBOnlyPassword)

      // Seed Org A personal preference and an active Org A variant while Role A still has manage.
      const orgAHidden = `/backend/org-a-sentinel-${stamp}`
      const orgBHidden = `/backend/org-b-sentinel-${stamp}`
      const orgAVariantName = `Org A Variant ${stamp}`
      const orgBVariantName = `Org B Variant ${stamp}`

      let orgAVariantId = ''
      let orgBVariantId = ''

      await withCredentialIsolatedRequest(async (iso) => {
        const seedPref = await apiRequest(iso, 'PUT', '/api/auth/sidebar/preferences', {
          token: userToken,
          headers: orgCookieHeader(orgA),
          data: { version: 1, hiddenItems: [orgAHidden], groupOrder: [] },
        })
        expect(seedPref.status(), 'seeding Org A preference should succeed').toBe(200)

        const seedVariant = await apiRequest(iso, 'POST', '/api/auth/sidebar/variants', {
          token: userToken,
          headers: orgCookieHeader(orgA),
          data: { name: orgAVariantName, isActive: true, settings: { hiddenItems: [orgAHidden] } },
        })
        expect(seedVariant.status(), 'seeding Org A variant should succeed').toBe(200)
        const seedVariantBody = await readJsonSafe<{ variant?: { id?: string } }>(seedVariant)
        orgAVariantId = seedVariantBody?.variant?.id ?? ''
        expect(orgAVariantId).toBeTruthy()

        // Seed an auto-named variant in Org A so cross-org auto-naming in Org B must pick the next index.
        const seedAutoVariant = await apiRequest(iso, 'POST', '/api/auth/sidebar/variants', {
          token: userToken,
          headers: orgCookieHeader(orgA),
          data: { isActive: false, settings: { hiddenItems: [orgAHidden] } },
        })
        expect(seedAutoVariant.status(), 'seeding Org A auto-named variant should succeed').toBe(200)
      })

      // Revoke `auth.sidebar.manage` from Role A (Org A); user now holds `auth.sidebar.manage` ONLY in Org B.
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleA,
        features: ['customers.view'],
        organizations: [orgA],
      })

      await withCredentialIsolatedRequest(async (iso) => {
        // 1. Selecting Org B scopes preferences & variants to Org B and does not expose or mutate Org A.
        const orgBPrefGetBefore = await apiRequest(iso, 'GET', '/api/auth/sidebar/preferences', {
          token: userToken,
          headers: orgCookieHeader(orgB),
        })
        expect(orgBPrefGetBefore.status()).toBe(200)
        const orgBPrefBeforeBody = await readJsonSafe<{
          canApplyToRoles?: boolean
          settings?: { hiddenItems?: string[] }
        }>(orgBPrefGetBefore)
        expect(orgBPrefBeforeBody?.canApplyToRoles).toBe(true)
        expect(orgBPrefBeforeBody?.settings?.hiddenItems ?? []).not.toContain(orgAHidden)

        const orgBPrefPut = await apiRequest(iso, 'PUT', '/api/auth/sidebar/preferences', {
          token: userToken,
          headers: orgCookieHeader(orgB),
          data: { version: 1, hiddenItems: [orgBHidden], groupOrder: [] },
        })
        expect(orgBPrefPut.status(), 'PUT preferences in authorized Org B must succeed').toBe(200)

        const orgBPrefGetAfter = await apiRequest(iso, 'GET', '/api/auth/sidebar/preferences', {
          token: userToken,
          headers: orgCookieHeader(orgB),
        })
        expect(orgBPrefGetAfter.status()).toBe(200)
        const orgBPrefAfterBody = await readJsonSafe<{ settings?: { hiddenItems?: string[] } }>(orgBPrefGetAfter)
        expect(orgBPrefAfterBody?.settings?.hiddenItems).toEqual([orgBHidden])

        // Org A preference MUST remain untouched (not overwritten by the Org B write).
        const orgAPrefGet = await apiRequest(iso, 'GET', '/api/auth/sidebar/preferences', {
          token: userToken,
          headers: orgCookieHeader(orgA),
        })
        expect(orgAPrefGet.status()).toBe(200)
        const orgAPrefBody = await readJsonSafe<{
          canApplyToRoles?: boolean
          settings?: { hiddenItems?: string[] }
        }>(orgAPrefGet)
        expect(orgAPrefBody?.canApplyToRoles, 'canApplyToRoles must be false in Org A').toBe(false)
        expect(orgAPrefBody?.settings?.hiddenItems, 'Org A preference must remain untouched').toEqual([orgAHidden])

        // Variants in Org B cannot list, read, overwrite, or delete Org A's variant.
        const orgBVariantsBefore = await apiRequest(iso, 'GET', '/api/auth/sidebar/variants', {
          token: userToken,
          headers: orgCookieHeader(orgB),
        })
        expect(orgBVariantsBefore.status()).toBe(200)
        const orgBVariantsBeforeBody = await readJsonSafe<{ variants?: Array<{ id: string }> }>(orgBVariantsBefore)
        expect((orgBVariantsBeforeBody?.variants ?? []).some((v) => v.id === orgAVariantId)).toBe(false)

        const crossOrgGet = await apiRequest(iso, 'GET', `/api/auth/sidebar/variants/${orgAVariantId}`, {
          token: userToken,
          headers: orgCookieHeader(orgB),
        })
        expect(crossOrgGet.status(), 'Org B selection must not read Org A variant').toBe(404)

        const crossOrgPut = await apiRequest(iso, 'PUT', `/api/auth/sidebar/variants/${orgAVariantId}`, {
          token: userToken,
          headers: orgCookieHeader(orgB),
          data: { name: 'Tampered From Org B', isActive: false },
        })
        expect(crossOrgPut.status(), 'Org B selection must not mutate Org A variant').toBe(404)

        const crossOrgDelete = await apiRequest(iso, 'DELETE', `/api/auth/sidebar/variants/${orgAVariantId}`, {
          token: userToken,
          headers: orgCookieHeader(orgB),
        })
        expect(crossOrgDelete.status(), 'Org B selection must not delete Org A variant').toBe(404)

        // Creating an active variant in Org B succeeds and must NOT deactivate Org A's active variant.
        const orgBVariantCreate = await apiRequest(iso, 'POST', '/api/auth/sidebar/variants', {
          token: userToken,
          headers: orgCookieHeader(orgB),
          data: { name: orgBVariantName, isActive: true, settings: { hiddenItems: [orgBHidden] } },
        })
        expect(orgBVariantCreate.status()).toBe(200)
        const orgBVariantBody = await readJsonSafe<{ variant?: { id?: string; isActive?: boolean } }>(orgBVariantCreate)
        orgBVariantId = orgBVariantBody?.variant?.id ?? ''
        expect(orgBVariantId).toBeTruthy()
        expect(orgBVariantBody?.variant?.isActive).toBe(true)

        // Blank-name variant creation in Org B must avoid colliding with Org A's auto-named variant.
        const orgBAutoVariant = await apiRequest(iso, 'POST', '/api/auth/sidebar/variants', {
          token: userToken,
          headers: orgCookieHeader(orgB),
          data: { isActive: false, settings: { hiddenItems: [orgBHidden] } },
        })
        expect(orgBAutoVariant.status(), 'auto-named variant in Org B must not collide with Org A').toBe(200)
        const orgBAutoVariantBody = await readJsonSafe<{ variant?: { id?: string; name?: string } }>(orgBAutoVariant)
        expect(orgBAutoVariantBody?.variant?.name).toBe('My preferences 2')

        // Renaming an Org B variant to an Org A variant name must return 409 duplicate_name (not 500).
        const renameCollision = await apiRequest(iso, 'PUT', `/api/auth/sidebar/variants/${orgBVariantId}`, {
          token: userToken,
          headers: orgCookieHeader(orgB),
          data: { name: orgAVariantName },
        })
        expect(renameCollision.status(), 'rename collision with existing user+tenant variant name must return 409').toBe(409)
        expect((await readJsonSafe<{ code?: string }>(renameCollision))?.code).toBe('duplicate_name')

        // Confirm Org A variant is still present, unchanged, and still active.
        const orgAVariantVerify = await apiRequest(iso, 'GET', `/api/auth/sidebar/variants/${orgAVariantId}`, {
          token: userToken,
          headers: orgCookieHeader(orgA),
        })
        expect(orgAVariantVerify.status()).toBe(200)
        const orgAVariantVerifyBody = await readJsonSafe<{
          variant?: { name?: string; isActive?: boolean }
        }>(orgAVariantVerify)
        expect(orgAVariantVerifyBody?.variant?.name).toBe(orgAVariantName)
        expect(orgAVariantVerifyBody?.variant?.isActive, 'Org A variant must remain active').toBe(true)

        // 2. Unauthorized org selection fails closed.
        // 2a. Selecting Org A where user lacks `auth.sidebar.manage` -> 403.
        expect(
          (await apiRequest(iso, 'PUT', '/api/auth/sidebar/preferences', {
            token: userToken,
            headers: orgCookieHeader(orgA),
            data: { version: 1, hiddenItems: [] },
          })).status(),
          'PUT preferences in Org A without auth.sidebar.manage must return 403',
        ).toBe(403)

        expect(
          (await apiRequest(iso, 'GET', `/api/auth/sidebar/preferences?roleId=${encodeURIComponent(roleB)}`, {
            token: userToken,
            headers: orgCookieHeader(orgA),
          })).status(),
          'GET role preferences in Org A without auth.sidebar.manage must return 403',
        ).toBe(403)

        expect(
          (await apiRequest(iso, 'DELETE', `/api/auth/sidebar/preferences?roleId=${encodeURIComponent(roleB)}`, {
            token: userToken,
            headers: orgCookieHeader(orgA),
          })).status(),
          'DELETE role preferences in Org A without auth.sidebar.manage must return 403',
        ).toBe(403)

        expect(
          (await apiRequest(iso, 'POST', '/api/auth/sidebar/variants', {
            token: userToken,
            headers: orgCookieHeader(orgA),
            data: { name: `Blocked Org A ${stamp}` },
          })).status(),
          'POST variants in Org A without auth.sidebar.manage must return 403',
        ).toBe(403)

        expect(
          (await apiRequest(iso, 'PUT', `/api/auth/sidebar/variants/${orgBVariantId}`, {
            token: userToken,
            headers: orgCookieHeader(orgA),
            data: { name: 'Blocked Rename' },
          })).status(),
          'PUT variant in Org A without auth.sidebar.manage must return 403',
        ).toBe(403)

        expect(
          (await apiRequest(iso, 'DELETE', `/api/auth/sidebar/variants/${orgBVariantId}`, {
            token: userToken,
            headers: orgCookieHeader(orgA),
          })).status(),
          'DELETE variant in Org A without auth.sidebar.manage must return 403',
        ).toBe(403)

        // 2b. Selecting inaccessible Org C fails closed:
        //     - Read routes (no requireFeatures) reject at the handler with 422 organization_selection_invalid.
        //     - Write routes reject with 403 at the dispatcher (home Org A lacks auth.sidebar.manage).
        for (const path of [
          '/api/auth/sidebar/preferences',
          '/api/auth/sidebar/variants',
          `/api/auth/sidebar/variants/${orgAVariantId}`,
        ] as const) {
          const res = await apiRequest(iso, 'GET', path, {
            token: userToken,
            headers: orgCookieHeader(orgC),
          })
          expect(res.status(), `GET ${path} with inaccessible Org C must fail closed with 422`).toBe(422)
          const body = await readJsonSafe<{ code?: string }>(res)
          expect(body?.code).toBe('organization_selection_invalid')
        }

        for (const [method, path, data] of [
          ['PUT', '/api/auth/sidebar/preferences', { version: 1, hiddenItems: [] }],
          ['POST', '/api/auth/sidebar/variants', { name: `Blocked Org C ${stamp}` }],
        ] as const) {
          const res = await apiRequest(iso, method, path, {
            token: userToken,
            headers: orgCookieHeader(orgC),
            data,
          })
          expect(res.status(), `${method} ${path} with inaccessible Org C must fail closed with 403`).toBe(403)

          const orgBOnlyRes = await apiRequest(iso, method, path, {
            token: orgBOnlyToken,
            headers: orgCookieHeader(orgC),
            data,
          })
          expect(
            orgBOnlyRes.status(),
            `${method} ${path} for Org B-only admin with inaccessible Org C must fail closed with 422`,
          ).toBe(422)
          const orgBOnlyBody = await readJsonSafe<{ code?: string }>(orgBOnlyRes)
          expect(orgBOnlyBody?.code).toBe('organization_selection_invalid')
        }

        // 2c. Explicitly empty organization scope (`organizations: []`) fails closed with 403.
        for (const [method, path, data] of [
          ['GET', '/api/auth/sidebar/preferences', undefined],
          ['PUT', '/api/auth/sidebar/preferences', { version: 1, hiddenItems: [] }],
          ['GET', '/api/auth/sidebar/variants', undefined],
          ['POST', '/api/auth/sidebar/variants', { name: `Blocked Empty ${stamp}` }],
          ['GET', `/api/auth/sidebar/variants/${orgAVariantId}`, undefined],
        ] as const) {
          const res = await apiRequest(iso, method, path, {
            token: emptyUserToken,
            headers: orgCookieHeader(orgA),
            ...(data ? { data } : {}),
          })
          expect(res.status(), `${method} ${path} with empty org scope must return 403`).toBe(403)
        }

        // 3. Issue #13902 display-only exception preserved: limited admin with `auth.sidebar.manage`
        //    in selected authorized Org B can still save, read, and delete role sidebar preferences.
        const roleHidden = `/backend/role-b-sentinel-${stamp}`
        const rolePut = await apiRequest(iso, 'PUT', '/api/auth/sidebar/preferences', {
          token: userToken,
          headers: orgCookieHeader(orgB),
          data: {
            version: 1,
            hiddenItems: [roleHidden],
            scope: { type: 'role', roleId: roleB },
          },
        })
        expect(rolePut.status(), '#13902 display-only exception: limited admin in Org B can save role sidebar preferences').toBe(200)

        const roleGet = await apiRequest(iso, 'GET', `/api/auth/sidebar/preferences?roleId=${encodeURIComponent(roleB)}`, {
          token: userToken,
          headers: orgCookieHeader(orgB),
        })
        expect(roleGet.status()).toBe(200)
        const roleGetBody = await readJsonSafe<{
          canApplyToRoles?: boolean
          settings?: { hiddenItems?: string[] }
        }>(roleGet)
        expect(roleGetBody?.canApplyToRoles).toBe(true)
        expect(roleGetBody?.settings?.hiddenItems).toEqual([roleHidden])

        const roleDelete = await apiRequest(iso, 'DELETE', `/api/auth/sidebar/preferences?roleId=${encodeURIComponent(roleB)}`, {
          token: userToken,
          headers: orgCookieHeader(orgB),
        })
        expect(roleDelete.status()).toBe(200)

        // 4. Superadmin parity: concrete selected org and __all__ both succeed.
        const superAdminOrgB = await apiRequest(iso, 'GET', '/api/auth/sidebar/preferences', {
          token: superadminToken,
          headers: orgCookieHeader(orgB),
        })
        expect(superAdminOrgB.status(), 'superadmin GET preferences in Org B must succeed').toBe(200)

        const superAdminAllOrgs = await apiRequest(iso, 'GET', '/api/auth/sidebar/preferences', {
          token: superadminToken,
          headers: orgCookieHeader('__all__'),
        })
        expect(superAdminAllOrgs.status(), 'superadmin GET preferences under __all__ must succeed').toBe(200)

        // Cleanup Org B variant via API while authorized in Org B.
        if (orgBVariantId) {
          const delB = await apiRequest(iso, 'DELETE', `/api/auth/sidebar/variants/${orgBVariantId}`, {
            token: userToken,
            headers: orgCookieHeader(orgB),
          })
          expect(delB.status()).toBe(200)
        }
      })
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
