import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  customerTestPassword,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customer_accounts'],
}

/**
 * TC-CACC-14876: Verify GHSA-gc7f-6wj9-chc2 authorized organization scope & RBAC enforcement
 * across all 7 hardened customer_accounts admin routes:
 * - GET/POST/DELETE /api/customer_accounts/admin/domain-mappings
 * - GET/PUT/DELETE  /api/customer_accounts/admin/users/[id]
 * - POST            /api/customer_accounts/admin/users/[id]/change-email
 * - POST            /api/customer_accounts/admin/users/[id]/reset-password
 * - POST            /api/customer_accounts/admin/users/[id]/send-reset-link
 * - DELETE          /api/customer_accounts/admin/users/[id]/sessions/[sessionId]
 * - POST            /api/customer_accounts/admin/users/[id]/verify-email
 */
test('TC-CACC-14876: customer_accounts admin domain-mappings and user routes enforce authorized organization scope', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(superadminToken)
  expectId(tenantId, 'superadmin token should carry a tenant')

  const suffix = randomUUID()
  const compactSuffix = suffix.replaceAll('-', '').slice(0, 12)
  const organizations: string[] = []
  const staffRoles: string[] = []
  const staffUsers: string[] = []
  const customerUsers: Array<{ id: string; organizationId: string }> = []
  const domainMappings: string[] = []

  const select = (organizationId: string) => ({
    Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
  })

  try {
    const homeOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 14876 Home ${suffix}`,
      tenantId,
    })
    organizations.push(homeOrgId)
    const otherOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 14876 Other ${suffix}`,
      tenantId,
    })
    organizations.push(otherOrgId)
    const outsideOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 14876 Outside ${suffix}`,
      tenantId,
    })
    organizations.push(outsideOrgId)

    const createRole = async (label: string, features: string[], allowedOrganizations: string[]) => {
      const roleId = await createRoleFixture(request, superadminToken, {
        name: `cacc-14876-${label}-${suffix}`,
        tenantId,
      })
      staffRoles.push(roleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features,
        organizations: allowedOrganizations,
      })
      return roleId
    }

    const createActor = async (label: string, roleIds: string[]) => {
      const email = `cacc-14876-${label}-${suffix}@example.com`
      const password = `Fixture-${randomBytes(16).toString('hex')}-Aa1!`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: roleIds,
      })
      staffUsers.push(userId)
      return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
    }

    // 1. Actor whose permissions exist ONLY in otherOrgId (no grants in homeOrgId).
    const otherOnlyRoleId = await createRole(
      'other-only',
      ['customer_accounts.view', 'customer_accounts.manage', 'customer_accounts.domain.manage'],
      [otherOrgId],
    )
    const otherOnlyToken = await createActor('other-only', [otherOnlyRoleId])
    expect(getTokenContext(otherOnlyToken)).toEqual({ tenantId, organizationId: homeOrgId })

    // 2. Actor with view-only in homeOrgId and manage in otherOrgId (must NOT escalate on home user under __all__).
    const homeViewRoleId = await createRole('home-view', ['customer_accounts.view'], [homeOrgId])
    const splitToken = await createActor('split', [homeViewRoleId, otherOnlyRoleId])

    // 3. Actor with an explicitly empty organization scope (organizations: []).
    const emptyScopeRoleId = await createRole(
      'empty-scope',
      ['customer_accounts.view', 'customer_accounts.manage', 'customer_accounts.domain.manage'],
      [],
    )
    const emptyScopeToken = await createActor('empty-scope', [emptyScopeRoleId])

    // Seed one customer user in homeOrgId and one in otherOrgId.
    const createCustomerUser = async (organizationId: string, label: string) => {
      const email = `cacc-14876-portal-${label}-${suffix}@example.com`
      const password = customerTestPassword()
      const res = await apiRequest(request, 'POST', '/api/customer_accounts/admin/users', {
        token: superadminToken,
        headers: select(organizationId),
        data: {
          email,
          password,
          displayName: `CACC 14876 ${label} ${suffix}`,
        },
      })
      expect(res.status(), `seed customer user (${label}) should return 201`).toBe(201)
      const body = await readJsonSafe<{ user?: { id?: string } }>(res)
      const id = expectId(body?.user?.id, `seeded customer user (${label}) id`)
      customerUsers.push({ id, organizationId })
      return { id, email, password, organizationId }
    }

    const homeCustomer = await createCustomerUser(homeOrgId, 'home')
    const otherCustomer = await createCustomerUser(otherOrgId, 'other')

    // Seed one custom domain mapping in homeOrgId and one in otherOrgId.
    const createDomainMapping = async (organizationId: string, label: string) => {
      const hostname = `cacc14876-${label}-${compactSuffix}.example.test`
      const res = await apiRequest(request, 'POST', '/api/customer_accounts/admin/domain-mappings', {
        token: superadminToken,
        headers: select(organizationId),
        data: { hostname, organizationId },
      })
      expect(res.status(), `seed domain mapping (${label}) should return 201`).toBe(201)
      const body = await readJsonSafe<{ domainMapping?: { id?: string } }>(res)
      const id = expectId(body?.domainMapping?.id, `seeded domain mapping (${label}) id`)
      domainMappings.push(id)
      return { id, hostname, organizationId }
    }

    const homeDomain = await createDomainMapping(homeOrgId, 'home')
    const otherDomain = await createDomainMapping(otherOrgId, 'other')

    // --- A. domain-mappings.ts ---
    // A1. Non-home-only actor lists, registers, and removes otherOrgId mappings when om_selected_org=otherOrgId (no grant in homeOrgId).
    const otherDomainList = await apiRequest(request, 'GET', '/api/customer_accounts/admin/domain-mappings', {
      token: otherOnlyToken,
      headers: select(otherOrgId),
    })
    expect(otherDomainList.status(), 'GET /domain-mappings for authorized non-home selected org').toBe(200)
    const otherDomainListBody = await readJsonSafe<{ domainMappings?: Array<{ id?: string }> }>(otherDomainList)
    const otherDomainIds = (otherDomainListBody?.domainMappings ?? []).map((item) => item.id)
    expect(otherDomainIds).toContain(otherDomain.id)
    expect(otherDomainIds).not.toContain(homeDomain.id)

    const createdByOtherOnly = await apiRequest(request, 'POST', '/api/customer_accounts/admin/domain-mappings', {
      token: otherOnlyToken,
      headers: select(otherOrgId),
      data: { hostname: `cacc14876-other-own-${compactSuffix}.example.test`, organizationId: otherOrgId },
    })
    expect(createdByOtherOnly.status(), 'POST /domain-mappings with non-home-only grant').toBe(201)
    const createdByOtherOnlyId = expectId(
      (await readJsonSafe<{ domainMapping?: { id?: string } }>(createdByOtherOnly))?.domainMapping?.id,
      'otherOnly created domain mapping id',
    )
    domainMappings.push(createdByOtherOnlyId)

    const deletedByOtherOnly = await apiRequest(
      request,
      'DELETE',
      `/api/customer_accounts/admin/domain-mappings?id=${encodeURIComponent(createdByOtherOnlyId)}`,
      { token: otherOnlyToken, headers: select(otherOrgId) },
    )
    expect(deletedByOtherOnly.status(), 'DELETE /domain-mappings with non-home-only grant').toBe(200)

    // A1b. Cross-org denial & existence-oracle protection + malformed UUID validation on domain-mappings.
    expect((await apiRequest(
      request,
      'GET',
      `/api/customer_accounts/admin/domain-mappings?organizationId=${encodeURIComponent(homeOrgId)}`,
      { token: otherOnlyToken, headers: select(otherOrgId) },
    )).status(), 'GET /domain-mappings?organizationId=homeOrgId denied for otherOnlyToken').toBe(403)
    expect((await apiRequest(request, 'POST', '/api/customer_accounts/admin/domain-mappings', {
      token: otherOnlyToken,
      headers: select(otherOrgId),
      data: { hostname: `cacc14876-cross-${compactSuffix}.example.test`, organizationId: homeOrgId },
    })).status(), 'POST /domain-mappings for unauthorized homeOrgId denied').toBe(403)
    expect((await apiRequest(
      request,
      'DELETE',
      `/api/customer_accounts/admin/domain-mappings?id=${encodeURIComponent(homeDomain.id)}`,
      { token: otherOnlyToken, headers: select(otherOrgId) },
    )).status(), 'DELETE /domain-mappings for out-of-scope org hides existence with 404').toBe(404)
    expect((await apiRequest(
      request,
      'DELETE',
      `/api/customer_accounts/admin/domain-mappings?id=${encodeURIComponent(homeDomain.id)}`,
      { token: splitToken, headers: select(otherOrgId) },
    )).status(), 'DELETE /domain-mappings for homeOrgId lacking domain.manage returns 404 under feature-bound scope').toBe(404)
    expect((await apiRequest(
      request,
      'GET',
      '/api/customer_accounts/admin/domain-mappings?organizationId=not-a-uuid',
      { token: superadminToken, headers: select('__all__') },
    )).status(), 'GET /domain-mappings with non-UUID organizationId returns 400').toBe(400)
    expect((await apiRequest(
      request,
      'DELETE',
      '/api/customer_accounts/admin/domain-mappings?id=not-a-uuid',
      { token: superadminToken, headers: select('__all__') },
    )).status(), 'DELETE /domain-mappings with non-UUID id returns 400').toBe(400)

    // A2. Superadmin selecting otherOrgId sees only otherOrgId; selecting __all__ sees both.
    const superadminSelectedDomains = await apiRequest(request, 'GET', '/api/customer_accounts/admin/domain-mappings', {
      token: superadminToken,
      headers: select(otherOrgId),
    })
    expect(superadminSelectedDomains.status()).toBe(200)
    const superadminSelectedIds = ((await readJsonSafe<{ domainMappings?: Array<{ id?: string }> }>(superadminSelectedDomains))?.domainMappings ?? [])
      .map((item) => item.id)
    expect(superadminSelectedIds).toContain(otherDomain.id)
    expect(superadminSelectedIds).not.toContain(homeDomain.id)

    const superadminAllDomains = await apiRequest(request, 'GET', '/api/customer_accounts/admin/domain-mappings', {
      token: superadminToken,
      headers: select('__all__'),
    })
    expect(superadminAllDomains.status()).toBe(200)
    const superadminAllIds = ((await readJsonSafe<{ domainMappings?: Array<{ id?: string }> }>(superadminAllDomains))?.domainMappings ?? [])
      .map((item) => item.id)
    expect(superadminAllIds).toContain(homeDomain.id)
    expect(superadminAllIds).toContain(otherDomain.id)

    // A3. Rejected selection on domain-mappings: 422 + expire cookie on GET, 422 without cookie expiry on POST/DELETE.
    const rejectedDomainGet = await apiRequest(request, 'GET', '/api/customer_accounts/admin/domain-mappings', {
      token: otherOnlyToken,
      headers: select(outsideOrgId),
    })
    expect(rejectedDomainGet.status(), 'GET /domain-mappings with rejected selection must return 422').toBe(422)
    expect(await readJsonSafe<{ code?: string }>(rejectedDomainGet)).toMatchObject({ code: 'organization_selection_invalid' })
    expect(rejectedDomainGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')
    expect(rejectedDomainGet.headers()['set-cookie'] ?? '').toContain('Max-Age=0')

    const rejectedDomainPost = await apiRequest(request, 'POST', '/api/customer_accounts/admin/domain-mappings', {
      token: otherOnlyToken,
      headers: select(outsideOrgId),
      data: { hostname: `rejected-${compactSuffix}.example.test`, organizationId: otherOrgId },
    })
    expect(rejectedDomainPost.status(), 'POST /domain-mappings with rejected selection must return 422').toBe(422)
    expect(await readJsonSafe<{ code?: string }>(rejectedDomainPost)).toMatchObject({ code: 'organization_selection_invalid' })
    expect(rejectedDomainPost.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

    const rejectedDomainDelete = await apiRequest(
      request,
      'DELETE',
      `/api/customer_accounts/admin/domain-mappings?id=${encodeURIComponent(otherDomain.id)}`,
      { token: otherOnlyToken, headers: select(outsideOrgId) },
    )
    expect(rejectedDomainDelete.status(), 'DELETE /domain-mappings with rejected selection must return 422').toBe(422)
    expect(await readJsonSafe<{ code?: string }>(rejectedDomainDelete)).toMatchObject({ code: 'organization_selection_invalid' })
    expect(rejectedDomainDelete.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

    // A4. Explicitly empty scope on domain-mappings returns 403.
    expect((await apiRequest(request, 'GET', '/api/customer_accounts/admin/domain-mappings', {
      token: emptyScopeToken,
    })).status()).toBe(403)
    expect((await apiRequest(request, 'POST', '/api/customer_accounts/admin/domain-mappings', {
      token: emptyScopeToken,
      data: { hostname: `empty-${compactSuffix}.example.test`, organizationId: otherOrgId },
    })).status()).toBe(403)
    expect((await apiRequest(
      request,
      'DELETE',
      `/api/customer_accounts/admin/domain-mappings?id=${encodeURIComponent(otherDomain.id)}`,
      { token: emptyScopeToken },
    )).status()).toBe(403)

    // --- B. All 6 user detail / action routes ---
    const otherUserPath = `/api/customer_accounts/admin/users/${otherCustomer.id}`
    const homeUserPath = `/api/customer_accounts/admin/users/${homeCustomer.id}`

    // B1. Non-home-only actor (no permissions in homeOrgId) succeeds across all 6 routes when otherOrgId is selected.
    const otherDetailGet = await apiRequest(request, 'GET', otherUserPath, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
    })
    expect(otherDetailGet.status(), 'GET /users/[id] with non-home-only grant').toBe(200)

    const otherDetailPut = await apiRequest(request, 'PUT', otherUserPath, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
      data: { displayName: `CACC 14876 Updated ${suffix}` },
    })
    expect(otherDetailPut.status(), 'PUT /users/[id] with non-home-only grant').toBe(200)

    const otherResetLink = await apiRequest(request, 'POST', `${otherUserPath}/send-reset-link`, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
    })
    expect(otherResetLink.status(), 'POST /users/[id]/send-reset-link with non-home-only grant').toBe(200)

    const nextPassword = customerTestPassword()
    const otherResetPassword = await apiRequest(request, 'POST', `${otherUserPath}/reset-password`, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
      data: { newPassword: nextPassword },
    })
    expect(otherResetPassword.status(), 'POST /users/[id]/reset-password with non-home-only grant').toBe(200)

    const otherVerifyEmail = await apiRequest(request, 'POST', `${otherUserPath}/verify-email`, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
    })
    expect(otherVerifyEmail.status(), 'POST /users/[id]/verify-email with non-home-only grant').toBe(200)

    // Log in the portal user so a real active session exists to revoke.
    await withCredentialIsolatedRequest((isolated) =>
      portalLogin(isolated, { email: otherCustomer.email, password: nextPassword, tenantId }),
    )
    const detailWithSessions = await apiRequest(request, 'GET', otherUserPath, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
    })
    expect(detailWithSessions.status()).toBe(200)
    const detailBody = await readJsonSafe<{ sessions?: Array<{ id?: string }> }>(detailWithSessions)
    const activeSessionId = expectId(detailBody?.sessions?.[0]?.id, 'active portal session id')

    const otherRevokeSession = await apiRequest(
      request,
      'DELETE',
      `${otherUserPath}/sessions/${encodeURIComponent(activeSessionId)}`,
      { token: otherOnlyToken, headers: select(otherOrgId) },
    )
    expect(otherRevokeSession.status(), 'DELETE /users/[id]/sessions/[sessionId] with non-home-only grant').toBe(200)

    const changedEmail1 = `cacc-14876-changed1-${suffix}@example.com`
    const otherChangeEmail = await apiRequest(request, 'POST', `${otherUserPath}/change-email`, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
      data: { email: changedEmail1 },
    })
    expect(otherChangeEmail.status(), 'POST /users/[id]/change-email with non-home-only grant').toBe(200)

    // B2. Superadmin under __all__ (auth.orgId is null) succeeds on change-email.
    const changedEmail2 = `cacc-14876-changed2-${suffix}@example.com`
    const superadminAllChangeEmail = await apiRequest(request, 'POST', `${otherUserPath}/change-email`, {
      token: superadminToken,
      headers: select('__all__'),
      data: { email: changedEmail2 },
    })
    expect(superadminAllChangeEmail.status(), 'POST /users/[id]/change-email as superadmin under __all__').toBe(200)

    // B3. Cross-org privilege escalation denied: splitActor has manage ONLY in otherOrgId (view-only in homeOrgId).
    // Under __all__, targeting homeCustomer must return 403 on every mutating route.
    for (const [method, path, data] of [
      ['PUT', homeUserPath, { displayName: 'Escalated Home Write' }],
      ['POST', `${homeUserPath}/change-email`, { email: `escalated-${suffix}@example.com` }],
      ['POST', `${homeUserPath}/reset-password`, { newPassword: customerTestPassword() }],
      ['POST', `${homeUserPath}/send-reset-link`, undefined],
      ['POST', `${homeUserPath}/verify-email`, undefined],
      ['DELETE', `${homeUserPath}/sessions/${randomUUID()}`, undefined],
      ['DELETE', homeUserPath, undefined],
    ] as const) {
      const res = await apiRequest(request, method, path, {
        token: splitToken,
        headers: select('__all__'),
        ...(data ? { data } : {}),
      })
      expect(res.status(), `${method} ${path} under __all__ without manage in homeOrgId must return 403`).toBe(403)
    }

    // B4. Rejected selection (om_selected_org=outsideOrgId) returns 422 on all 6 user routes
    // (expiring om_selected_org on GET only; leaving cookie untouched on writes).
    const rejectedUserGet = await apiRequest(request, 'GET', otherUserPath, {
      token: otherOnlyToken,
      headers: select(outsideOrgId),
    })
    expect(rejectedUserGet.status(), 'GET /users/[id] with rejected selection must return 422').toBe(422)
    expect(await readJsonSafe<{ code?: string }>(rejectedUserGet)).toMatchObject({ code: 'organization_selection_invalid' })
    expect(rejectedUserGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')
    expect(rejectedUserGet.headers()['set-cookie'] ?? '').toContain('Max-Age=0')

    for (const [method, path, data] of [
      ['PUT', otherUserPath, { displayName: 'Rejected Write' }],
      ['POST', `${otherUserPath}/change-email`, { email: `rejected-${suffix}@example.com` }],
      ['POST', `${otherUserPath}/reset-password`, { newPassword: customerTestPassword() }],
      ['POST', `${otherUserPath}/send-reset-link`, undefined],
      ['POST', `${otherUserPath}/verify-email`, undefined],
      ['DELETE', `${otherUserPath}/sessions/${randomUUID()}`, undefined],
      ['DELETE', otherUserPath, undefined],
    ] as const) {
      const res = await apiRequest(request, method, path, {
        token: otherOnlyToken,
        headers: select(outsideOrgId),
        ...(data ? { data } : {}),
      })
      expect(res.status(), `${method} ${path} with rejected selection must return 422`).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(res)).toMatchObject({ code: 'organization_selection_invalid' })
      expect(res.headers()['set-cookie'] ?? '', `${method} ${path} must not expire om_selected_org`).not.toContain('om_selected_org=;')
    }

    // B5. Explicitly empty organization scope returns 403 on all 6 user routes.
    for (const [method, path, data] of [
      ['GET', otherUserPath, undefined],
      ['PUT', otherUserPath, { displayName: 'Empty Scope Write' }],
      ['POST', `${otherUserPath}/change-email`, { email: `empty-${suffix}@example.com` }],
      ['POST', `${otherUserPath}/reset-password`, { newPassword: customerTestPassword() }],
      ['POST', `${otherUserPath}/send-reset-link`, undefined],
      ['POST', `${otherUserPath}/verify-email`, undefined],
      ['DELETE', `${otherUserPath}/sessions/${randomUUID()}`, undefined],
      ['DELETE', otherUserPath, undefined],
    ] as const) {
      const res = await apiRequest(request, method, path, {
        token: emptyScopeToken,
        ...(data ? { data } : {}),
      })
      expect(res.status(), `${method} ${path} with empty org scope must return 403`).toBe(403)
    }

    // B6. Non-home-only actor can delete the customer user in otherOrgId when otherOrgId is selected.
    const otherDeleteRes = await apiRequest(request, 'DELETE', otherUserPath, {
      token: otherOnlyToken,
      headers: select(otherOrgId),
    })
    expect(otherDeleteRes.status(), 'DELETE /users/[id] with non-home-only grant').toBe(200)
  } finally {
    for (const id of domainMappings.reverse()) {
      await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/domain-mappings?id=${encodeURIComponent(id)}`, {
        token: superadminToken,
        headers: select('__all__'),
      }).catch(() => undefined)
    }
    for (const { id, organizationId } of customerUsers.reverse()) {
      await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/users/${id}`, {
        token: superadminToken,
        headers: select(organizationId),
      }).catch(() => undefined)
    }
    for (const id of staffUsers.reverse()) await deleteUserIfExists(request, superadminToken, id)
    for (const id of staffRoles.reverse()) await deleteRoleIfExists(request, superadminToken, id)
    for (const organizationId of organizations.reverse()) {
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
    }
  }
})
