import { randomBytes, randomInt, randomUUID } from 'node:crypto'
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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'customers'] }

/**
 * TC-CRM-CHECK-PHONE-ORG-SCOPE: Authorized organization scope enforcement on GET /api/customers/people/check-phone
 *
 * Verifies:
 * 1. Cross-org caller (home Org A, role restricted to Org B) never matches or enumerates
 *    Org A contacts (no cookie or Org B cookie), matches authorized Org B contacts, and
 *    receives 422 (`organization_selection_invalid`) clearing `om_selected_org` when
 *    requesting unauthorized Org A or a nonexistent org.
 * 2. Caller with explicitly empty organization scope (`organizations: []`, home Org A)
 *    fails closed and never leaks home Org A contacts.
 * 3. Dual-role caller (non-customer feature in Org A, `customers.people.view` only in Org B)
 *    is denied 403 without clearing `om_selected_org` when Org A is selected, and matches
 *    Org B contacts when Org B is selected.
 * 4. Tenant-wide admin (`organizations: null`) and superadmin selecting `__all__` can match
 *    contacts across organizations in the tenant, while a nonexistent org selection fails
 *    closed with 422 and clears the stale cookie.
 * 5. Unauthenticated requests fail with 401.
 */

const PATH = '/api/customers/people/check-phone'
const ALL_ORGS = '__all__'

type CheckPhoneResponse = {
  match?: { id: string; displayName: string | null } | null
  error?: string
  code?: string
}

type Cleanup = {
  superadminToken: string | null
  tenantId: string | null
  people: Array<{ id: string; organizationId: string }>
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return {
    superadminToken: null,
    tenantId: null,
    people: [],
    userIds: [],
    roleIds: [],
    organizationIds: [],
  }
}

function tenantOrgHeaders(tenantId: string, organizationId: string | null): Record<string, string> {
  const orgCookie = organizationId ? `om_selected_org=${organizationId}` : `om_selected_org=${ALL_ORGS}`
  return { Cookie: `om_selected_tenant=${tenantId}; ${orgCookie}` }
}

async function createPersonInOrg(
  request: APIRequestContext,
  superadminToken: string,
  tenantId: string,
  organizationId: string,
  input: { firstName: string; lastName: string; displayName: string; primaryPhone: string },
  cleanup: Cleanup,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/customers/people', {
    token: superadminToken,
    headers: tenantOrgHeaders(tenantId, organizationId),
    data: input,
  })
  expect(response.status(), `POST /api/customers/people in ${organizationId} should succeed`).toBe(201)
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(response)
  const id = expectId(body?.id ?? body?.entityId, 'created person id')
  cleanup.people.push({ id, organizationId })
  return id
}

async function createUserWithRoles(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const email = `tc-crm-check-phone-${input.label}-${stamp}@example.com`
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
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  if (cleanup.superadminToken && cleanup.tenantId) {
    for (const person of [...cleanup.people].reverse()) {
      await apiRequest(request, 'DELETE', `/api/customers/people?id=${encodeURIComponent(person.id)}`, {
        token: cleanup.superadminToken,
        headers: tenantOrgHeaders(cleanup.tenantId, person.organizationId),
      }).catch(() => undefined)
    }
  }
  for (const organizationId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

test.describe('TC-CRM-CHECK-PHONE-ORG-SCOPE: check-phone authorized organization scope', () => {
  test('enforces authorized organization scope and fails closed on empty/rejected selections', async ({ request }) => {
    test.setTimeout(120_000)
    const cleanup = createCleanup()

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const tenantId = expectId(getTokenScope(adminToken).tenantId, 'fixture tenant id')
      cleanup.tenantId = tenantId

      const stamp = randomUUID().slice(0, 8)
      const orgA = await createOrganizationFixture(request, superadminToken, {
        name: `QA CheckPhone Org A ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA CheckPhone Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      const digitsA = `4891${randomInt(100_000, 999_999)}`
      const digitsB = `4892${randomInt(100_000, 999_999)}`
      const displayNameA = `CheckPhone OrgA ${stamp}`
      const displayNameB = `CheckPhone OrgB ${stamp}`

      const personAId = await createPersonInOrg(
        request,
        superadminToken,
        tenantId,
        orgA,
        {
          firstName: 'CheckPhone',
          lastName: `OrgA ${stamp}`,
          displayName: displayNameA,
          primaryPhone: `+${digitsA.slice(0, 2)} ${digitsA.slice(2, 5)} ${digitsA.slice(5)}`,
        },
        cleanup,
      )
      const personBId = await createPersonInOrg(
        request,
        superadminToken,
        tenantId,
        orgB,
        {
          firstName: 'CheckPhone',
          lastName: `OrgB ${stamp}`,
          displayName: displayNameB,
          primaryPhone: `+${digitsB.slice(0, 2)} ${digitsB.slice(2, 5)} ${digitsB.slice(5)}`,
        },
        cleanup,
      )

      // 1. Unauthenticated caller must receive 401 (use isolated cookie jar so prior logins do not replay auth_token)
      const unauthStatus = await withCredentialIsolatedRequest(async (anonymous) => {
        const res = await anonymous.get(`${PATH}?digits=${digitsA}`)
        return res.status()
      })
      expect(unauthStatus, 'unauthenticated check-phone must return 401').toBe(401)

      // 2. Cross-org caller: home Org A, role restricted to Org B
      const orgBOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-check-phone-orgb-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgBOnlyRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBOnlyRoleId,
        features: ['customers.people.view'],
        organizations: [orgB],
      })
      const orgBOnlyUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'orgb-only',
        homeOrganizationId: orgA,
        roleIds: [orgBOnlyRoleId],
      })

      // Without cookie: MUST NOT fall back to home Org A; MUST match authorized Org B
      const noCookieOrgA = await apiRequest(request, 'GET', `${PATH}?digits=${digitsA}`, {
        token: orgBOnlyUser.token,
      })
      expect(noCookieOrgA.status(), 'cross-org user without cookie querying home Org A phone').toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(noCookieOrgA)).toEqual({ match: null })

      const noCookieOrgB = await apiRequest(request, 'GET', `${PATH}?digits=${digitsB}`, {
        token: orgBOnlyUser.token,
      })
      expect(noCookieOrgB.status(), 'cross-org user without cookie querying authorized Org B phone').toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(noCookieOrgB)).toEqual({
        match: { id: personBId, displayName: displayNameB },
      })

      // With authorized Org B cookie: matches Org B, never Org A
      const orgBCookieOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsB}`,
        { token: orgBOnlyUser.token, selectedOrgId: orgB },
      )
      expect(orgBCookieOrgB.status()).toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(orgBCookieOrgB)).toEqual({
        match: { id: personBId, displayName: displayNameB },
      })

      const orgBCookieOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsA}`,
        { token: orgBOnlyUser.token, selectedOrgId: orgB },
      )
      expect(orgBCookieOrgA.status()).toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(orgBCookieOrgA)).toEqual({ match: null })

      // With unauthorized home Org A cookie: MUST fail closed with 422 and clear stale cookie
      const rejectedHomeOrg = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsA}`,
        { token: orgBOnlyUser.token, selectedOrgId: orgA },
      )
      expect(rejectedHomeOrg.status(), 'unauthorized Org A cookie must return 422').toBe(422)
      const rejectedHomeBody = await readJsonSafe<CheckPhoneResponse>(rejectedHomeOrg)
      expect(rejectedHomeBody?.code).toBe('organization_selection_invalid')
      expect(rejectedHomeBody?.match).toBeUndefined()
      expect(rejectedHomeOrg.headers()['set-cookie'] ?? '').toContain('om_selected_org=; Path=/; Max-Age=0')

      // With nonexistent org cookie: MUST fail closed with 422 and clear stale cookie
      const staleOrgId = randomUUID()
      const rejectedStaleOrg = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsB}`,
        { token: orgBOnlyUser.token, selectedOrgId: staleOrgId },
      )
      expect(rejectedStaleOrg.status(), 'nonexistent org cookie must return 422').toBe(422)
      expect((await readJsonSafe<CheckPhoneResponse>(rejectedStaleOrg))?.code).toBe('organization_selection_invalid')
      expect(rejectedStaleOrg.headers()['set-cookie'] ?? '').toContain('om_selected_org=; Path=/; Max-Age=0')

      // 3. Explicitly empty organization scope (`organizations: []`, home Org A): MUST fail closed
      const emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-check-phone-empty-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(emptyScopeRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['customers.people.view'],
        organizations: [],
      })
      const emptyScopeUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'empty-scope',
        homeOrganizationId: orgA,
        roleIds: [emptyScopeRoleId],
      })

      const emptyScopeNoCookie = await apiRequest(request, 'GET', `${PATH}?digits=${digitsA}`, {
        token: emptyScopeUser.token,
      })
      expect(emptyScopeNoCookie.status(), 'empty org scope must be denied').toBe(403)
      expect((await readJsonSafe<CheckPhoneResponse>(emptyScopeNoCookie))?.match).toBeUndefined()

      const emptyScopeOrgACookie = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsA}`,
        { token: emptyScopeUser.token, selectedOrgId: orgA },
      )
      expect(emptyScopeOrgACookie.status(), 'empty org scope with Org A cookie must be denied').toBe(403)
      expect((await readJsonSafe<CheckPhoneResponse>(emptyScopeOrgACookie))?.match).toBeUndefined()

      // 4. Dual-role caller: Org A has directory view only; Org B has customers.people.view
      const orgADirectoryRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-check-phone-orga-dir-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgADirectoryRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgADirectoryRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgA],
      })
      const dualRoleUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'dual-role',
        homeOrganizationId: orgA,
        roleIds: [orgADirectoryRoleId, orgBOnlyRoleId],
      })

      const dualRoleOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsA}`,
        { token: dualRoleUser.token, selectedOrgId: orgA },
      )
      expect(dualRoleOrgA.status(), 'feature-scope rejection on Org A must return 403').toBe(403)
      expect((await readJsonSafe<CheckPhoneResponse>(dualRoleOrgA))?.match).toBeUndefined()
      expect(dualRoleOrgA.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=; Path=/; Max-Age=0')

      const dualRoleOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsB}`,
        { token: dualRoleUser.token, selectedOrgId: orgB },
      )
      expect(dualRoleOrgB.status()).toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(dualRoleOrgB)).toEqual({
        match: { id: personBId, displayName: displayNameB },
      })

      // 5. Tenant-wide user (`organizations: null`) with __all__ matches both orgs; stale org returns 422
      const tenantWideRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-check-phone-all-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(tenantWideRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantWideRoleId,
        features: ['customers.people.view'],
        organizations: null,
      })
      const tenantWideUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'tenant-wide',
        homeOrganizationId: orgA,
        roleIds: [tenantWideRoleId],
      })

      const allOrgsMatchA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsA}`,
        { token: tenantWideUser.token, selectedOrgId: ALL_ORGS },
      )
      expect(allOrgsMatchA.status()).toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(allOrgsMatchA)).toEqual({
        match: { id: personAId, displayName: displayNameA },
      })

      const allOrgsMatchB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PATH}?digits=${digitsB}`,
        { token: tenantWideUser.token, selectedOrgId: ALL_ORGS },
      )
      expect(allOrgsMatchB.status()).toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(allOrgsMatchB)).toEqual({
        match: { id: personBId, displayName: displayNameB },
      })

      // 6. Superadmin with __all__ matches both orgs; nonexistent org returns 422 clearing cookie
      const superAllA = await apiRequest(request, 'GET', `${PATH}?digits=${digitsA}`, {
        token: superadminToken,
        headers: tenantOrgHeaders(tenantId, null),
      })
      expect(superAllA.status()).toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(superAllA)).toEqual({
        match: { id: personAId, displayName: displayNameA },
      })

      const superAllB = await apiRequest(request, 'GET', `${PATH}?digits=${digitsB}`, {
        token: superadminToken,
        headers: tenantOrgHeaders(tenantId, null),
      })
      expect(superAllB.status()).toBe(200)
      expect(await readJsonSafe<CheckPhoneResponse>(superAllB)).toEqual({
        match: { id: personBId, displayName: displayNameB },
      })

      const superStale = await apiRequest(request, 'GET', `${PATH}?digits=${digitsA}`, {
        token: superadminToken,
        headers: tenantOrgHeaders(tenantId, staleOrgId),
      })
      expect(superStale.status()).toBe(422)
      expect((await readJsonSafe<CheckPhoneResponse>(superStale))?.code).toBe('organization_selection_invalid')
      expect(superStale.headers()['set-cookie'] ?? '').toContain('om_selected_org=; Path=/; Max-Age=0')
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
