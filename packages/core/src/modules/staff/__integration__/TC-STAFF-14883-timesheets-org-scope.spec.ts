import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'configs', 'customers', 'directory', 'staff'],
}

const TENANTS_PATH = '/api/directory/tenants'
const SETTINGS_PATH = '/api/staff/timesheets/settings'
const REPORTS_PATH = '/api/staff/timesheets/reports'
const MEMBERS_PATH = '/api/staff/team-members'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const COMPANIES_PATH = '/api/customers/companies'

const SETTINGS_FEATURES = ['staff.view', 'staff.timesheets.view', 'staff.timesheets.settings.manage']
const REPORT_MANAGER_FEATURES = [
  'staff.view',
  'staff.timesheets.view',
  'staff.timesheets.manage_all',
  'staff.timesheets.projects.view',
  'staff.timesheets.projects.manage',
  'staff.timesheets.reports.view',
  'staff.timesheets.reports.manage',
  'staff.timesheets.lock',
  'staff.timesheets.reports.unlock',
]

function selectedOrgCookie(orgId: string): Record<string, string> {
  return { Cookie: `om_selected_org=${encodeURIComponent(orgId)}` }
}

async function createOrgScopedReportFixture(input: {
  request: APIRequestContext
  token: string
  organizationId: string
  stamp: string
  label: string
  today: string
}): Promise<{
  customerId: string
  staffMemberId: string
  projectId: string
  entryId: string
  reportId: string
}> {
  const headers = selectedOrgCookie(input.organizationId)

  const companyRes = await apiRequest(input.request, 'POST', COMPANIES_PATH, {
    token: input.token,
    headers,
    data: { displayName: `QA Staff 14883 Customer ${input.label} ${input.stamp}` },
  })
  expect(companyRes.status(), `POST ${COMPANIES_PATH} (${input.label}) should return 201`).toBe(201)
  const companyBody = await readJsonSafe<{ id?: string; entityId?: string }>(companyRes)
  const customerId = expectId(
    companyBody?.id ?? companyBody?.entityId,
    `customer id (${input.label})`,
  )

  const memberRes = await apiRequest(input.request, 'POST', MEMBERS_PATH, {
    token: input.token,
    headers,
    data: { displayName: `QA Staff 14883 Member ${input.label} ${input.stamp}` },
  })
  expect(memberRes.status(), `POST ${MEMBERS_PATH} (${input.label}) should return 201`).toBe(201)
  const staffMemberId = expectId(
    (await readJsonSafe<{ id?: string }>(memberRes))?.id,
    `staff member id (${input.label})`,
  )

  const projectRes = await apiRequest(input.request, 'POST', PROJECTS_PATH, {
    token: input.token,
    headers,
    data: {
      name: `QA Staff 14883 Project ${input.label} ${input.stamp}`,
      code: `QA14883-${input.label}-${input.stamp}`,
      customerId,
      projectType: 'internal',
      status: 'active',
    },
  })
  expect(projectRes.status(), `POST ${PROJECTS_PATH} (${input.label}) should return 201`).toBe(201)
  const projectId = expectId(
    (await readJsonSafe<{ id?: string }>(projectRes))?.id,
    `time project id (${input.label})`,
  )

  const assignRes = await apiRequest(
    input.request,
    'POST',
    `${PROJECTS_PATH}/${encodeURIComponent(projectId)}/employees`,
    {
      token: input.token,
      headers,
      data: { staffMemberId, status: 'active', assignedStartDate: input.today },
    },
  )
  expect(assignRes.ok(), `Assign member to project (${input.label}) should succeed: ${assignRes.status()}`).toBeTruthy()

  const entryRes = await apiRequest(input.request, 'POST', ENTRIES_PATH, {
    token: input.token,
    headers,
    data: {
      staffMemberId,
      timeProjectId: projectId,
      date: input.today,
      durationMinutes: 60,
      isBillable: true,
      source: 'manual',
    },
  })
  expect(entryRes.status(), `POST ${ENTRIES_PATH} (${input.label}) should return 201`).toBe(201)
  const entryId = expectId(
    (await readJsonSafe<{ id?: string }>(entryRes))?.id,
    `time entry id (${input.label})`,
  )

  const reportRes = await apiRequest(input.request, 'POST', REPORTS_PATH, {
    token: input.token,
    headers,
    data: {
      customerId,
      title: `QA Staff 14883 Report ${input.label} ${input.stamp}`,
      periodKind: 'custom',
      periodFrom: input.today,
      periodTo: input.today,
      timeProjectIds: [projectId],
      grouping: 'project_task',
      nonbillableMode: 'exclude',
    },
  })
  expect(reportRes.status(), `POST ${REPORTS_PATH} (${input.label}) should return 201`).toBe(201)
  const reportId = expectId(
    (await readJsonSafe<{ id?: string }>(reportRes))?.id,
    `report id (${input.label})`,
  )

  return { customerId, staffMemberId, projectId, entryId, reportId }
}

async function readReportStatus(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  reportId: string,
): Promise<string | null> {
  const res = await apiRequest(request, 'GET', `${REPORTS_PATH}?id=${encodeURIComponent(reportId)}`, {
    token,
    headers: selectedOrgCookie(organizationId),
  })
  expect(res.ok(), `GET ${REPORTS_PATH} should succeed: ${res.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; status?: string }> }>(res)
  return body?.items?.find((item) => item.id === reportId)?.status ?? null
}

/**
 * TC-STAFF-14883: Verify GHSA-gc7f-6wj9-chc2 authorized organization scope enforcement across:
 * 1. GET / PUT /api/staff/timesheets/settings (422 + expire cookie on GET, 422 keep cookie on PUT,
 *    403 on empty scope, unrestricted all-orgs save works without raw auth.orgId).
 * 2. POST /api/staff/timesheets/reports/[id]/close and /unlock (422 on unauthorized/stale selected org,
 *    403 on empty scope, cross-org isolation, authorized selected-org close/unlock works).
 */
test.describe('TC-STAFF-14883: staff timesheets settings and report close/unlock org scope', () => {
  test('enforces authorized organization scope on settings GET/PUT', async ({ request }) => {
    test.slow()
    const stamp = randomUUID().slice(0, 8)
    const password = `QA-${randomUUID()}!aA1`
    const superadminToken = await getAuthToken(request, 'superadmin')

    let tenantId: string | null = null
    let orgAId: string | null = null
    let orgBId: string | null = null
    const roleIds: string[] = []
    const userIds: string[] = []

    try {
      const tenantRes = await apiRequest(request, 'POST', TENANTS_PATH, {
        token: superadminToken,
        data: { name: `QA Staff 14883 Tenant ${stamp}` },
      })
      expect(tenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'disposable tenant id')

      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Staff 14883 Settings Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Staff 14883 Settings Org B ${stamp}`,
        tenantId,
      })

      // 1. Unrestricted admin in disposable tenant
      const adminRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-staff-14883-admin-${stamp}`,
        tenantId,
      })
      roleIds.push(adminRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: adminRoleId,
        organizations: null,
        features: SETTINGS_FEATURES,
      })
      const adminEmail = `qa-staff-14883-admin-${stamp}@example.com`
      userIds.push(
        await createUserFixture(request, superadminToken, {
          email: adminEmail,
          password,
          organizationId: orgAId,
          roles: [adminRoleId],
          name: `QA 14883 Admin ${stamp}`,
        }),
      )

      // 2. Scoped viewer limited to orgA
      const scopedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-staff-14883-scoped-${stamp}`,
        tenantId,
      })
      roleIds.push(scopedRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: scopedRoleId,
        organizations: [orgAId],
        features: ['staff.view', 'staff.timesheets.view'],
      })
      const scopedEmail = `qa-staff-14883-scoped-${stamp}@example.com`
      userIds.push(
        await createUserFixture(request, superadminToken, {
          email: scopedEmail,
          password,
          organizationId: orgAId,
          roles: [scopedRoleId],
          name: `QA 14883 Scoped ${stamp}`,
        }),
      )

      // 3. Empty-scope user (organizations: [])
      const emptyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-staff-14883-empty-${stamp}`,
        tenantId,
      })
      roleIds.push(emptyRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        organizations: [],
        features: SETTINGS_FEATURES,
      })
      const emptyEmail = `qa-staff-14883-empty-${stamp}@example.com`
      userIds.push(
        await createUserFixture(request, superadminToken, {
          email: emptyEmail,
          password,
          organizationId: orgAId,
          roles: [emptyRoleId],
          name: `QA 14883 Empty ${stamp}`,
        }),
      )

      // Scoped user selecting unauthorized orgB gets 422 + expired om_selected_org on GET
      await withCredentialIsolatedRequest(async (scopedRequest) => {
        const scopedToken = await getAuthToken(scopedRequest, scopedEmail, password)
        const unauthorizedGet = await apiRequest(scopedRequest, 'GET', SETTINGS_PATH, {
          token: scopedToken,
          headers: selectedOrgCookie(orgBId!),
        })
        expect(unauthorizedGet.status(), 'GET settings with unauthorized orgB should return 422').toBe(422)
        const unauthorizedBody = await readJsonSafe<{ code?: string }>(unauthorizedGet)
        expect(unauthorizedBody?.code).toBe('organization_selection_invalid')
        const setCookie = unauthorizedGet.headers()['set-cookie'] ?? ''
        expect(setCookie).toContain('om_selected_org=;')
        expect(setCookie).toContain('Max-Age=0')

        // Valid authorized orgA returns 200
        const validGet = await apiRequest(scopedRequest, 'GET', SETTINGS_PATH, {
          token: scopedToken,
          headers: selectedOrgCookie(orgAId!),
        })
        expect(validGet.status(), 'GET settings with authorized orgA should return 200').toBe(200)
      })

      // Empty-scope user fails closed with 403 on GET and PUT
      await withCredentialIsolatedRequest(async (emptyRequest) => {
        const emptyToken = await getAuthToken(emptyRequest, emptyEmail, password)
        const emptyGet = await apiRequest(emptyRequest, 'GET', SETTINGS_PATH, { token: emptyToken })
        expect(emptyGet.status(), 'GET settings with empty org scope should return 403').toBe(403)

        const emptyPut = await apiRequest(emptyRequest, 'PUT', `${SETTINGS_PATH}?changedKeys=targets.dailyHours`, {
          token: emptyToken,
          data: { targets: { dailyHours: 6 } },
        })
        expect(emptyPut.status(), 'PUT settings with empty org scope should return 403').toBe(403)
      })

      // Unrestricted admin: stale org -> 422 (clears cookie on GET, keeps cookie on PUT); __all__ & orgB -> 200
      await withCredentialIsolatedRequest(async (adminRequest) => {
        const adminToken = await getAuthToken(adminRequest, adminEmail, password)
        const staleOrgId = randomUUID()

        const staleGet = await apiRequest(adminRequest, 'GET', SETTINGS_PATH, {
          token: adminToken,
          headers: selectedOrgCookie(staleOrgId),
        })
        expect(staleGet.status(), 'GET settings with stale org should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(staleGet))?.code).toBe('organization_selection_invalid')
        expect(staleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        const stalePut = await apiRequest(adminRequest, 'PUT', `${SETTINGS_PATH}?changedKeys=targets.dailyHours`, {
          token: adminToken,
          headers: selectedOrgCookie(staleOrgId),
          data: { targets: { dailyHours: 5 } },
        })
        expect(stalePut.status(), 'PUT settings with stale org should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(stalePut))?.code).toBe('organization_selection_invalid')
        expect(stalePut.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        // Verify stale PUT did not persist
        const afterStalePut = await apiRequest(adminRequest, 'GET', SETTINGS_PATH, {
          token: adminToken,
          headers: selectedOrgCookie('__all__'),
        })
        expect(afterStalePut.status(), 'GET settings under __all__ should return 200').toBe(200)
        const baseline = await readJsonSafe<{ targets?: { dailyHours?: number | null } }>(afterStalePut)
        expect(baseline?.targets?.dailyHours).toBe(8)

        // Valid PUT under __all__ succeeds and persists
        const allOrgsPut = await apiRequest(adminRequest, 'PUT', `${SETTINGS_PATH}?changedKeys=targets.dailyHours`, {
          token: adminToken,
          headers: selectedOrgCookie('__all__'),
          data: { targets: { dailyHours: 7 } },
        })
        expect(allOrgsPut.status(), 'PUT settings under __all__ should return 200').toBe(200)
        const updated = await readJsonSafe<{ targets?: { dailyHours?: number | null } }>(allOrgsPut)
        expect(updated?.targets?.dailyHours).toBe(7)

        // Valid GET under orgB sees updated tenant settings
        const orgBGet = await apiRequest(adminRequest, 'GET', SETTINGS_PATH, {
          token: adminToken,
          headers: selectedOrgCookie(orgBId!),
        })
        expect(orgBGet.status(), 'GET settings under orgB should return 200').toBe(200)
        expect((await readJsonSafe<{ targets?: { dailyHours?: number | null } }>(orgBGet))?.targets?.dailyHours).toBe(7)
      })
    } finally {
      try {
        if (tenantId) {
          await withClient(async (client) => {
            await client.query('delete from module_configs where tenant_id = $1 and module_id = $2', [
              tenantId,
              'staff.time_tracking',
            ])
          })
        }
      } finally {
        for (const id of userIds) await deleteUserIfExists(request, superadminToken, id)
        for (const id of roleIds) await deleteRoleIfExists(request, superadminToken, id)
        await deleteOrganizationIfExists(request, superadminToken, orgBId)
        await deleteOrganizationIfExists(request, superadminToken, orgAId)
        await deleteGeneralEntityIfExists(request, superadminToken, TENANTS_PATH, tenantId)
      }
    }
  })

  test('enforces authorized organization scope on report close and unlock', async ({ request }) => {
    test.slow()
    const stamp = randomUUID().slice(0, 8)
    const today = new Date().toISOString().slice(0, 10)
    const password = `QA-${randomUUID()}!aA1`
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    expectId(tenantId, 'superadmin token should carry a tenant id')

    let orgAId: string | null = null
    let orgBId: string | null = null
    let fixtureA: Awaited<ReturnType<typeof createOrgScopedReportFixture>> | null = null
    let fixtureB: Awaited<ReturnType<typeof createOrgScopedReportFixture>> | null = null
    const roleIds: string[] = []
    const userIds: string[] = []

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Staff 14883 Reports Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Staff 14883 Reports Org B ${stamp}`,
        tenantId,
      })

      fixtureA = await createOrgScopedReportFixture({
        request,
        token: superadminToken,
        organizationId: orgAId,
        stamp,
        label: 'A',
        today,
      })
      fixtureB = await createOrgScopedReportFixture({
        request,
        token: superadminToken,
        organizationId: orgBId,
        stamp,
        label: 'B',
        today,
      })

      // 1. Manager scoped only to orgA (home org = orgA)
      const orgARoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-staff-14883-orga-${stamp}`,
        tenantId,
      })
      roleIds.push(orgARoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgARoleId,
        organizations: [orgAId],
        features: REPORT_MANAGER_FEATURES,
      })
      const orgAEmail = `qa-staff-14883-orga-${stamp}@example.com`
      userIds.push(
        await createUserFixture(request, superadminToken, {
          email: orgAEmail,
          password,
          organizationId: orgAId,
          roles: [orgARoleId],
          name: `QA 14883 OrgA Manager ${stamp}`,
        }),
      )

      // 2. Multi-org manager (home org = orgA, authorized for [orgA, orgB])
      const multiOrgRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-staff-14883-multi-${stamp}`,
        tenantId,
      })
      roleIds.push(multiOrgRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: multiOrgRoleId,
        organizations: [orgAId, orgBId],
        features: REPORT_MANAGER_FEATURES,
      })
      const multiOrgEmail = `qa-staff-14883-multi-${stamp}@example.com`
      userIds.push(
        await createUserFixture(request, superadminToken, {
          email: multiOrgEmail,
          password,
          organizationId: orgAId,
          roles: [multiOrgRoleId],
          name: `QA 14883 MultiOrg Manager ${stamp}`,
        }),
      )

      // 3. Empty-scope manager (home org = orgA, organizations: [])
      const emptyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-staff-14883-rep-empty-${stamp}`,
        tenantId,
      })
      roleIds.push(emptyRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        organizations: [],
        features: REPORT_MANAGER_FEATURES,
      })
      const emptyEmail = `qa-staff-14883-rep-empty-${stamp}@example.com`
      userIds.push(
        await createUserFixture(request, superadminToken, {
          email: emptyEmail,
          password,
          organizationId: orgAId,
          roles: [emptyRoleId],
          name: `QA 14883 Empty Report Manager ${stamp}`,
        }),
      )

      // Empty-scope manager cannot close reportA (never falls back to home auth.orgId)
      await withCredentialIsolatedRequest(async (emptyRequest) => {
        const emptyToken = await getAuthToken(emptyRequest, emptyEmail, password)
        const emptyClose = await apiRequest(
          emptyRequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureA!.reportId)}/close`,
          { token: emptyToken },
        )
        expect(emptyClose.status(), 'Empty-scope close should return 403').toBe(403)
      })
      expect(await readReportStatus(request, superadminToken, orgAId, fixtureA.reportId)).toBe('draft')

      // OrgA-only manager: unauthorized orgB selection -> 422 (never silently closes orgA report);
      // cross-org close of reportB -> 404; authorized orgA close -> 200; unauthorized orgB unlock -> 422;
      // authorized orgA unlock -> 200.
      await withCredentialIsolatedRequest(async (orgARequest) => {
        const orgAToken = await getAuthToken(orgARequest, orgAEmail, password)

        const rejectedClose = await apiRequest(
          orgARequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureA!.reportId)}/close`,
          { token: orgAToken, headers: selectedOrgCookie(orgBId!) },
        )
        expect(rejectedClose.status(), 'Close with unauthorized orgB cookie should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(rejectedClose))?.code).toBe('organization_selection_invalid')
        expect(rejectedClose.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')
        expect(await readReportStatus(request, superadminToken, orgAId!, fixtureA!.reportId)).toBe('draft')

        const crossOrgClose = await apiRequest(
          orgARequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureB!.reportId)}/close`,
          { token: orgAToken, headers: selectedOrgCookie(orgAId!) },
        )
        expect(crossOrgClose.status(), 'Closing orgB report while scoped to orgA should return 404').toBe(404)
        expect(await readReportStatus(request, superadminToken, orgBId!, fixtureB!.reportId)).toBe('draft')

        const okClose = await apiRequest(
          orgARequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureA!.reportId)}/close`,
          { token: orgAToken, headers: selectedOrgCookie(orgAId!) },
        )
        expect(okClose.status(), 'Closing orgA report under authorized orgA should return 200').toBe(200)
        expect(await readReportStatus(request, superadminToken, orgAId!, fixtureA!.reportId)).toBe('closed')

        const rejectedUnlock = await apiRequest(
          orgARequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureA!.reportId)}/unlock`,
          {
            token: orgAToken,
            headers: selectedOrgCookie(orgBId!),
            data: { reason: 'Should fail on rejected org selection' },
          },
        )
        expect(rejectedUnlock.status(), 'Unlock with unauthorized orgB cookie should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(rejectedUnlock))?.code).toBe('organization_selection_invalid')
        expect(rejectedUnlock.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')
        expect(await readReportStatus(request, superadminToken, orgAId!, fixtureA!.reportId)).toBe('closed')

        const okUnlock = await apiRequest(
          orgARequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureA!.reportId)}/unlock`,
          {
            token: orgAToken,
            headers: selectedOrgCookie(orgAId!),
            data: { reason: 'Authorized orgA unlock' },
          },
        )
        expect(okUnlock.status(), 'Unlocking orgA report under authorized orgA should return 200').toBe(200)
        expect(await readReportStatus(request, superadminToken, orgAId!, fixtureA!.reportId)).toBe('draft')
      })

      // Multi-org manager (home orgA) operating in selected orgB closes and unlocks reportB cleanly
      await withCredentialIsolatedRequest(async (multiRequest) => {
        const multiToken = await getAuthToken(multiRequest, multiOrgEmail, password)

        const closeB = await apiRequest(
          multiRequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureB!.reportId)}/close`,
          { token: multiToken, headers: selectedOrgCookie(orgBId!) },
        )
        expect(closeB.status(), 'Multi-org manager closing reportB under selected orgB should return 200').toBe(200)
        expect(await readReportStatus(request, superadminToken, orgBId!, fixtureB!.reportId)).toBe('closed')

        const unlockB = await apiRequest(
          multiRequest,
          'POST',
          `${REPORTS_PATH}/${encodeURIComponent(fixtureB!.reportId)}/unlock`,
          {
            token: multiToken,
            headers: selectedOrgCookie(orgBId!),
            data: { reason: 'Authorized selected orgB unlock' },
          },
        )
        expect(unlockB.status(), 'Multi-org manager unlocking reportB under selected orgB should return 200').toBe(200)
        expect(await readReportStatus(request, superadminToken, orgBId!, fixtureB!.reportId)).toBe('draft')
      })
    } finally {
      const cleanupOrgFixture = async (
        orgId: string | null,
        fixture: Awaited<ReturnType<typeof createOrgScopedReportFixture>> | null,
      ) => {
        if (!orgId || !fixture) return
        const headers = selectedOrgCookie(orgId)
        await apiRequest(request, 'POST', `${REPORTS_PATH}/${encodeURIComponent(fixture.reportId)}/unlock`, {
          token: superadminToken,
          headers,
          data: { reason: 'Cleanup unlock' },
        }).catch(() => {})
        await apiRequest(request, 'DELETE', `${REPORTS_PATH}?id=${encodeURIComponent(fixture.reportId)}`, {
          token: superadminToken,
          headers,
        }).catch(() => {})
        await apiRequest(request, 'DELETE', `${ENTRIES_PATH}?id=${encodeURIComponent(fixture.entryId)}`, {
          token: superadminToken,
          headers,
        }).catch(() => {})
        await apiRequest(request, 'DELETE', `${PROJECTS_PATH}?id=${encodeURIComponent(fixture.projectId)}`, {
          token: superadminToken,
          headers,
        }).catch(() => {})
        await apiRequest(request, 'DELETE', `${MEMBERS_PATH}?id=${encodeURIComponent(fixture.staffMemberId)}`, {
          token: superadminToken,
          headers,
        }).catch(() => {})
        await apiRequest(request, 'DELETE', `${COMPANIES_PATH}?id=${encodeURIComponent(fixture.customerId)}`, {
          token: superadminToken,
          headers,
        }).catch(() => {})
      }
      await cleanupOrgFixture(orgBId, fixtureB)
      await cleanupOrgFixture(orgAId, fixtureA)
      for (const id of userIds) await deleteUserIfExists(request, superadminToken, id)
      for (const id of roleIds) await deleteRoleIfExists(request, superadminToken, id)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
    }
  })
})
