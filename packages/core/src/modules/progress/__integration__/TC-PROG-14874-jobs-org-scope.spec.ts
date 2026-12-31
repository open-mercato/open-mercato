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
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'progress'],
}

type JobDetail = {
  id?: string
  tenantId?: string
  organizationId?: string | null
  jobType?: string
}

type JobListResponse = {
  items?: Array<{ id: string; tenantId: string; organizationId: string | null }>
}

/**
 * TC-PROG-14874: Verify GHSA-gc7f-6wj9-chc2 fixes on GET and POST /api/progress/jobs:
 * 1. Creating a job under "All organizations" (`om_selected_org=__all__`) — including when a
 *    superadmin operates in another tenant — persists `organizationId: null` rather than
 *    falling back to raw home `auth.orgId`.
 * 2. Selecting a stale/nonexistent or unauthorized organization cookie returns 422
 *    (`code: 'organization_selection_invalid'`), expiring `om_selected_org` on GET while
 *    leaving the cookie untouched on POST so failed writes cannot silently retry against a
 *    fallback organization.
 * 3. Explicitly empty organization scopes (`organizations: []`) fail closed with 403 on POST
 *    and empty results (or 403) on GET.
 */
test.describe('TC-PROG-14874: progress jobs authorized organization scope', () => {
  test('enforces authorized organizationId derivation and 422 selectionRejected on /api/progress/jobs', async ({ request }) => {
    test.slow()
    const suffix = randomUUID().slice(0, 8)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId: homeTenantId, organizationId: superadminHomeOrgId } = getTokenContext(superadminToken)
    expectId(homeTenantId, 'superadmin token should carry a tenant id')

    let foreignTenantId: string | null = null
    let orgAId: string | null = null
    let orgBId: string | null = null
    let orgCId: string | null = null
    let scopedRoleId: string | null = null
    let scopedUserId: string | null = null
    let emptyScopeRoleId: string | null = null
    let emptyScopeUserId: string | null = null

    const createdJobs: Array<{ id: string; cookie: string }> = []

    const tenantAllOrgsCookie = (targetTenantId: string) =>
      `om_selected_tenant=${encodeURIComponent(targetTenantId)}; om_selected_org=__all__`
    const tenantSelectedOrgCookie = (targetTenantId: string, organizationId: string) =>
      `om_selected_tenant=${encodeURIComponent(targetTenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`

    try {
      // 1. Provision disposable organizations in home tenant plus a disposable second tenant.
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Prog 14874 Org A ${suffix}`,
        tenantId: homeTenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Prog 14874 Org B ${suffix}`,
        tenantId: homeTenantId,
      })
      orgCId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Prog 14874 Org C ${suffix}`,
        tenantId: homeTenantId,
      })

      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA Prog 14874 Tenant 2 ${suffix}` },
      })
      expect(tenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      const tenantBody = await readJsonSafe<{ id?: string }>(tenantRes)
      foreignTenantId = expectId(tenantBody?.id, 'second tenant fixture id')

      // --- Scenario A: Superadmin under "All organizations" in home tenant -> organizationId is null (not home auth.orgId) ---
      const homeAllOrgsCookie = tenantAllOrgsCookie(homeTenantId)
      const homeAllJobType = `qa-prog-14874-home-all-${suffix}`
      const createHomeAllRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: superadminToken,
        headers: { Cookie: homeAllOrgsCookie },
        data: {
          jobType: homeAllJobType,
          name: `QA Prog 14874 Home All ${suffix}`,
          cancellable: true,
        },
      })
      expect(createHomeAllRes.status(), 'superadmin All organizations job creation should return 201').toBe(201)
      const homeAllJobId = expectId((await readJsonSafe<{ id?: string }>(createHomeAllRes))?.id, 'home all-orgs job id')
      createdJobs.push({ id: homeAllJobId, cookie: homeAllOrgsCookie })

      const homeAllDetailRes = await apiRequest(request, 'GET', `/api/progress/jobs/${homeAllJobId}`, {
        token: superadminToken,
        headers: { Cookie: homeAllOrgsCookie },
      })
      expect(homeAllDetailRes.status()).toBe(200)
      const homeAllDetail = await readJsonSafe<JobDetail>(homeAllDetailRes)
      expect(homeAllDetail?.tenantId).toBe(homeTenantId)
      expect(homeAllDetail?.organizationId, 'All organizations creation must store organizationId=null, never home auth.orgId').toBeNull()
      if (superadminHomeOrgId) {
        expect(homeAllDetail?.organizationId).not.toBe(superadminHomeOrgId)

        // --- Scenario A2: Cold-start superadmin in home tenant with NO om_selected_org cookie ---
        // Mirrors #11834 (`makeCrudRoute` / `OrganizationSwitcher`): before the switcher writes
        // `om_selected_org=<homeOrg>`, a same-tenant create lands in the verified home org so
        // subsequent PUT/DELETE requests arriving with `om_selected_org=<homeOrg>` succeed.
        const coldHomeJobType = `qa-prog-14874-cold-home-${suffix}`
        const coldCreateRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
          token: superadminToken,
          data: {
            jobType: coldHomeJobType,
            name: `QA Prog 14874 Cold Home ${suffix}`,
            totalCount: 10,
            cancellable: true,
          },
        })
        expect(coldCreateRes.status(), 'cold-start same-tenant superadmin POST should return 201').toBe(201)
        const coldJobId = expectId((await readJsonSafe<{ id?: string }>(coldCreateRes))?.id, 'cold-start job id')
        const homeOrgCookie = tenantSelectedOrgCookie(homeTenantId, superadminHomeOrgId)
        createdJobs.push({ id: coldJobId, cookie: homeOrgCookie })

        const coldDetailRes = await apiRequest(request, 'GET', `/api/progress/jobs/${coldJobId}`, {
          token: superadminToken,
          headers: { Cookie: homeOrgCookie },
        })
        expect(coldDetailRes.status(), 'cold-start job must be readable once switcher selects home org').toBe(200)
        expect((await readJsonSafe<JobDetail>(coldDetailRes))?.organizationId).toBe(superadminHomeOrgId)

        const coldUpdateRes = await apiRequest(request, 'PUT', `/api/progress/jobs/${coldJobId}`, {
          token: superadminToken,
          headers: { Cookie: homeOrgCookie },
          data: { processedCount: 5, totalCount: 10, progressPercent: 50 },
        })
        expect(coldUpdateRes.status(), 'cold-start job must be updatable once switcher selects home org').toBe(200)

        const coldCancelRes = await apiRequest(request, 'DELETE', `/api/progress/jobs/${coldJobId}`, {
          token: superadminToken,
          headers: { Cookie: homeOrgCookie },
        })
        expect(coldCancelRes.status(), 'cold-start job must be cancellable once switcher selects home org').toBe(200)
      }

      // --- Scenario B: Superadmin viewing Tenant 2 under "All organizations" (and with no org cookie) -> no cross-tenant home orgId leak ---
      const foreignAllOrgsCookie = tenantAllOrgsCookie(foreignTenantId)
      const foreignAllJobType = `qa-prog-14874-t2-all-${suffix}`
      const createForeignAllRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: superadminToken,
        headers: { Cookie: foreignAllOrgsCookie },
        data: {
          jobType: foreignAllJobType,
          name: `QA Prog 14874 Tenant 2 All ${suffix}`,
          cancellable: true,
        },
      })
      expect(createForeignAllRes.status(), 'superadmin cross-tenant All organizations creation should return 201').toBe(201)
      const foreignAllJobId = expectId((await readJsonSafe<{ id?: string }>(createForeignAllRes))?.id, 'tenant-2 job id')
      createdJobs.push({ id: foreignAllJobId, cookie: foreignAllOrgsCookie })

      const foreignListRes = await apiRequest(
        request,
        'GET',
        `/api/progress/jobs?includeCompleted=true&jobType=${encodeURIComponent(foreignAllJobType)}`,
        {
          token: superadminToken,
          headers: { Cookie: foreignAllOrgsCookie },
        },
      )
      expect(foreignListRes.status()).toBe(200)
      const foreignList = await readJsonSafe<JobListResponse>(foreignListRes)
      const foreignRow = foreignList?.items?.find((item) => item.id === foreignAllJobId)
      expect(foreignRow, 'job created in tenant 2 should appear in tenant 2 list').toBeDefined()
      expect(foreignRow?.tenantId).toBe(foreignTenantId)
      expect(foreignRow?.organizationId, 'cross-tenant job must have organizationId=null, never Tenant 1 auth.orgId').toBeNull()

      const foreignNoOrgCookie = `om_selected_tenant=${encodeURIComponent(foreignTenantId)}`
      const foreignNoOrgJobType = `qa-prog-14874-t2-noorg-${suffix}`
      const createForeignNoOrgRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: superadminToken,
        headers: { Cookie: foreignNoOrgCookie },
        data: {
          jobType: foreignNoOrgJobType,
          name: `QA Prog 14874 Tenant 2 NoOrg ${suffix}`,
          cancellable: true,
        },
      })
      expect(createForeignNoOrgRes.status(), 'superadmin cross-tenant creation with no org cookie should return 201').toBe(201)
      const foreignNoOrgJobId = expectId((await readJsonSafe<{ id?: string }>(createForeignNoOrgRes))?.id, 'tenant-2 no-org job id')
      createdJobs.push({ id: foreignNoOrgJobId, cookie: foreignAllOrgsCookie })

      const foreignNoOrgDetailRes = await apiRequest(request, 'GET', `/api/progress/jobs/${foreignNoOrgJobId}`, {
        token: superadminToken,
        headers: { Cookie: foreignAllOrgsCookie },
      })
      expect(foreignNoOrgDetailRes.status()).toBe(200)
      const foreignNoOrgDetail = await readJsonSafe<JobDetail>(foreignNoOrgDetailRes)
      expect(foreignNoOrgDetail?.tenantId).toBe(foreignTenantId)
      expect(foreignNoOrgDetail?.organizationId, 'cross-tenant no-org-cookie job must store organizationId=null, never Tenant 1 home orgId').toBeNull()

      // --- Scenario C: Stale/nonexistent om_selected_org -> 422 organization_selection_invalid ---
      const staleOrgId = randomUUID()
      const staleCookie = tenantSelectedOrgCookie(homeTenantId, staleOrgId)

      const staleGetRes = await apiRequest(request, 'GET', '/api/progress/jobs', {
        token: superadminToken,
        headers: { Cookie: staleCookie },
      })
      expect(staleGetRes.status(), 'GET /api/progress/jobs with nonexistent om_selected_org must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleGetRes))?.code).toBe('organization_selection_invalid')
      const staleGetSetCookie = staleGetRes.headers()['set-cookie'] ?? ''
      expect(staleGetSetCookie, 'GET 422 must expire stale om_selected_org cookie').toContain('om_selected_org=;')
      expect(staleGetSetCookie).toMatch(/Max-Age=0/i)

      const stalePostRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: superadminToken,
        headers: { Cookie: staleCookie },
        data: {
          jobType: `qa-prog-14874-stale-${suffix}`,
          name: `QA Prog 14874 Stale ${suffix}`,
        },
      })
      expect(stalePostRes.status(), 'POST /api/progress/jobs with nonexistent om_selected_org must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(stalePostRes))?.code).toBe('organization_selection_invalid')
      expect(stalePostRes.headers()['set-cookie'] ?? '', 'POST 422 must not clear om_selected_org cookie').toBe('')

      // --- Scenario D: Non-superadmin user restricted to [orgB] (home orgA) ---
      scopedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_prog_14874_scoped_${suffix}`,
        tenantId: homeTenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: scopedRoleId,
        features: ['progress.view', 'progress.create', 'progress.cancel'],
        organizations: [orgBId],
      })
      const scopedEmail = `qa-prog-14874-scoped-${suffix}@example.com`
      const scopedPassword = `Fixture-${randomBytes(12).toString('hex')}-Aa1!`
      scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password: scopedPassword,
        organizationId: orgAId,
        roles: [scopedRoleId],
      })
      const scopedToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, scopedEmail, scopedPassword),
      )

      // Selecting inaccessible orgC must fail closed (422 organization_selection_invalid or 403 at dispatcher).
      const foreignOrgGetRes = await apiRequest(request, 'GET', '/api/progress/jobs', {
        token: scopedToken,
        headers: { Cookie: `om_selected_org=${encodeURIComponent(orgCId)}` },
      })
      expect([403, 422], 'GET with inaccessible orgC must fail closed').toContain(foreignOrgGetRes.status())
      if (foreignOrgGetRes.status() === 422) {
        expect((await readJsonSafe<{ code?: string }>(foreignOrgGetRes))?.code).toBe('organization_selection_invalid')
        expect(foreignOrgGetRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')
      }

      const foreignOrgPostRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: scopedToken,
        headers: { Cookie: `om_selected_org=${encodeURIComponent(orgCId)}` },
        data: {
          jobType: `qa-prog-14874-foreign-${suffix}`,
          name: `QA Prog 14874 Foreign ${suffix}`,
        },
      })
      expect([403, 422], 'POST with inaccessible orgC must fail closed').toContain(foreignOrgPostRes.status())
      if (foreignOrgPostRes.status() === 422) {
        expect((await readJsonSafe<{ code?: string }>(foreignOrgPostRes))?.code).toBe('organization_selection_invalid')
        expect(foreignOrgPostRes.headers()['set-cookie'] ?? '').toBe('')
      }

      // Selecting "All organizations" when home orgA is outside allowed [orgB] must not fall back to home orgA.
      const allOrgsFinitePostRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: scopedToken,
        headers: { Cookie: 'om_selected_org=__all__' },
        data: {
          jobType: `qa-prog-14874-all-finite-${suffix}`,
          name: `QA Prog 14874 All Finite ${suffix}`,
        },
      })
      expect(
        allOrgsFinitePostRes.status(),
        'POST with All organizations for finite-scope user whose home org is unauthorized must fail closed with 403',
      ).toBe(403)

      // Selecting authorized orgB succeeds and stamps organizationId=orgB (never home orgA).
      const validScopedCreateRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: scopedToken,
        headers: { Cookie: `om_selected_org=${encodeURIComponent(orgBId)}` },
        data: {
          jobType: `qa-prog-14874-orgb-${suffix}`,
          name: `QA Prog 14874 Org B ${suffix}`,
          cancellable: true,
        },
      })
      expect(validScopedCreateRes.status(), 'POST with authorized orgB should succeed').toBe(201)
      const scopedJobId = expectId((await readJsonSafe<{ id?: string }>(validScopedCreateRes))?.id, 'orgB job id')
      createdJobs.push({ id: scopedJobId, cookie: tenantSelectedOrgCookie(homeTenantId, orgBId) })

      const scopedJobDetailRes = await apiRequest(request, 'GET', `/api/progress/jobs/${scopedJobId}`, {
        token: superadminToken,
        headers: { Cookie: tenantSelectedOrgCookie(homeTenantId, orgBId) },
      })
      expect(scopedJobDetailRes.status()).toBe(200)
      expect((await readJsonSafe<JobDetail>(scopedJobDetailRes))?.organizationId).toBe(orgBId)

      // --- Scenario E: Explicitly empty organization scope (`organizations: []`) -> fails closed ---
      emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_prog_14874_empty_${suffix}`,
        tenantId: homeTenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['progress.view', 'progress.create'],
        organizations: [],
      })
      const emptyEmail = `qa-prog-14874-empty-${suffix}@example.com`
      const emptyPassword = `Fixture-${randomBytes(12).toString('hex')}-Aa1!`
      emptyScopeUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password: emptyPassword,
        organizationId: orgAId,
        roles: [emptyScopeRoleId],
      })
      const emptyToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, emptyEmail, emptyPassword),
      )

      const emptyGetRes = await apiRequest(request, 'GET', '/api/progress/jobs?includeCompleted=true', {
        token: emptyToken,
      })
      expect([200, 403], 'GET with explicitly empty org scope must fail closed').toContain(emptyGetRes.status())
      if (emptyGetRes.status() === 200) {
        const emptyList = await readJsonSafe<JobListResponse>(emptyGetRes)
        expect(emptyList?.items ?? []).toEqual([])
      }

      const emptyPostRes = await apiRequest(request, 'POST', '/api/progress/jobs', {
        token: emptyToken,
        data: {
          jobType: `qa-prog-14874-empty-${suffix}`,
          name: `QA Prog 14874 Empty ${suffix}`,
        },
      })
      expect(emptyPostRes.status(), 'POST with explicitly empty org scope must return 403').toBe(403)
    } finally {
      for (const job of createdJobs) {
        await apiRequest(request, 'DELETE', `/api/progress/jobs/${job.id}`, {
          token: superadminToken,
          headers: { Cookie: job.cookie },
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, emptyScopeUserId)
      await deleteRoleIfExists(request, superadminToken, emptyScopeRoleId)
      await deleteUserIfExists(request, superadminToken, scopedUserId)
      await deleteRoleIfExists(request, superadminToken, scopedRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgCId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', foreignTenantId)
    }
  })
})
