import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { resolveListCountCap } from '@open-mercato/shared/lib/query/count-cap'
import { STAFF_TIME_PROJECT_ENTITY_ID } from '../lib/recordLinks'
import { createTestTimeProject } from './fixtures'
import { addProjectMember, Cleanup, createStaffPerson } from './support/fixtures'

export const integrationMeta = { dependsOnModules: ['staff', 'customers', 'dashboards', 'search'] }

const reportsPath = '/api/staff/timesheets/reports'
const entriesPath = '/api/staff/timesheets/time-entries'
const widgetsPath = '/api/dashboards/widgets/data'

const widget = (entityType: string, ids: string[]) => ({
  entityType,
  metric: { field: 'id', aggregate: 'count' },
  filters: [{ field: 'id', operator: 'in', value: ids }],
})

test('project membership scopes search, dashboard counts and report operations', async ({ request }) => {
  test.slow()
  const admin = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(admin)
  const stamp = randomUUID().slice(0, 8)
  const cleanup = new Cleanup()
  const date = new Date().toISOString().slice(0, 10)

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')
    try {
      const roleName = `qa-staff-report-${stamp}`
      const role = await createRoleFixture(provisioning, superadmin, { name: roleName, tenantId })
      cleanup.add(() => deleteRoleIfExists(provisioning, superadmin, role))
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: role,
        organizations: [organizationId],
        features: [
          'analytics.view', 'search.view', 'staff.timesheets.view', 'staff.timesheets.manage_own',
          'staff.timesheets.projects.view', 'staff.timesheets.reports.view', 'staff.timesheets.reports.manage',
          'staff.timesheets.reports.unlock', 'staff.timesheets.lock',
        ],
      })
      const member = await createStaffPerson(request, admin, cleanup, 'report-scope', [roleName])
      const projectA = await createTestTimeProject(request, admin, { name: `QA${stamp} Alpha`, code: `A${stamp}` })
      cleanup.add(() => projectA.cleanup())
      const projectB = await createTestTimeProject(request, admin, { name: `QA${stamp} Beta`, code: `B${stamp}`, customer: projectA.customer })
      cleanup.add(() => projectB.cleanup())
      const assignment = await addProjectMember(request, admin, projectA.id, member.staffMemberId)
      cleanup.add(() => apiRequest(request, 'DELETE', `/api/staff/timesheets/time-projects/${projectA.id}/employees?id=${assignment}`, { token: admin }))

      const projectIds = [projectA.id, projectB.id].sort()
      const search = async (token: string) => {
        const params = new URLSearchParams({ q: `QA${stamp}`, entityTypes: STAFF_TIME_PROJECT_ENTITY_ID })
        const response = await apiRequest(request, 'GET', `/api/search/search?${params}`, { token })
        expect(response.status()).toBe(200)
        const results = (await readJsonSafe<{ results: { recordId: string }[] }>(response))?.results ?? []
        return results.map(({ recordId }) => recordId).filter((id) => projectIds.includes(id)).sort()
      }
      await expect.poll(() => search(admin)).toEqual(projectIds)
      expect(await search(member.token)).toEqual([projectA.id])

      const reportDraft = (timeProjectIds: string[], title: string) => ({
        customerId: projectA.customer.id, title, timeProjectIds,
        periodKind: 'custom', periodFrom: date, periodTo: date,
      })
      const postReport = async (token: string, selectedProjects: string[], title: string) => {
        const response = await apiRequest(request, 'POST', reportsPath, { token, data: reportDraft(selectedProjects, title) })
        const status = response.status()
        if (status !== 201) return { status, id: null }
        const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'draft report')
        cleanup.add(() => apiRequest(request, 'DELETE', `${reportsPath}?id=${id}`, { token: admin }))
        cleanup.add(() => apiRequest(request, 'POST', `${reportsPath}/${id}/unlock`, {
          token: admin, data: { reason: 'QA cleanup' },
        }))
        return { status, id }
      }
      const createEntry = async (timeProjectId: string) => {
        const response = await apiRequest(request, 'POST', entriesPath, {
          token: admin,
          data: {
            staffMemberId: member.staffMemberId, timeProjectId, date,
            durationMinutes: 60, source: 'manual', isBillable: false,
          },
        })
        expect(response.status()).toBe(201)
        const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'time entry')
        cleanup.add(() => apiRequest(request, 'DELETE', `${entriesPath}?id=${id}`, { token: admin }))
        return id
      }
      const entryId = await createEntry(projectA.id)
      const hiddenEntryId = await createEntry(projectB.id)
      const ownReport = await postReport(member.token, [projectA.id], 'QA project A')
      expect(ownReport.status).toBe(201)
      const own = expectId(ownReport.id, 'member report')
      const mixedReport = await postReport(admin, projectIds, 'QA both projects')
      expect(mixedReport.status).toBe(201)
      const mixed = expectId(mixedReport.id, 'mixed-project report')
      expect((await postReport(member.token, projectIds, 'QA project access denial')).status).toBe(404)
      const updateProjects = (id: string, timeProjectIds: string[]) => apiRequest(request, 'PUT', reportsPath, {
        token: member.token, data: { id, timeProjectIds },
      })
      const retainedProject = await updateProjects(own, [projectA.id])
      expect(retainedProject.status(), await retainedProject.text()).toBe(200)
      expect((await updateProjects(own, projectIds)).status()).toBe(404)
      expect((await updateProjects(mixed, [projectA.id])).status()).toBe(404)
      expect((await apiRequest(request, 'DELETE', `${reportsPath}?id=${mixed}`, { token: member.token })).status()).toBe(404)

      const historyPrefix = `qa-scope-history-${stamp}-`
      cleanup.add(() => withClient(async (client) => {
        const scope = [tenantId, organizationId, `${historyPrefix}%`, projectA.customer.id]
        await client.query(`DELETE FROM staff_time_report_projects
          WHERE tenant_id = $1 AND organization_id = $2 AND report_id IN (
            SELECT id FROM staff_time_reports
            WHERE tenant_id = $1 AND organization_id = $2 AND reference LIKE $3 AND customer_id = $4
          )`, scope)
        await client.query(`DELETE FROM staff_time_reports
          WHERE tenant_id = $1 AND organization_id = $2 AND reference LIKE $3 AND customer_id = $4`, scope)
      }))
      await withClient(async (client) => {
        await client.query(`WITH history AS (
          SELECT gen_random_uuid() AS id FROM generate_series(1, 20001)
        ), inserted AS (
          INSERT INTO staff_time_reports
          SELECT (jsonb_populate_record(NULL::staff_time_reports,
            to_jsonb(template) || jsonb_build_object('id', history.id, 'reference', $4::text || history.id::text))).*
          FROM staff_time_reports template CROSS JOIN history
          WHERE template.id = $1 AND template.tenant_id = $2 AND template.organization_id = $3
          RETURNING id
        )
        INSERT INTO staff_time_report_projects (id, tenant_id, organization_id, report_id, time_project_id, created_at)
        SELECT gen_random_uuid(), $2::uuid, $3::uuid, inserted.id, $5::uuid, now() FROM inserted`,
        [own, tenantId, organizationId, historyPrefix, projectA.id])
      })

      const listParams = new URLSearchParams({ customerId: projectA.customer.id, page: '2001', pageSize: '10' })
      const list = await apiRequest(request, 'GET', `${reportsPath}?${listParams}`, { token: member.token })
      expect(list.status()).toBe(200)
      const listBody = await readJsonSafe<{ items: { id: string }[]; total: number; totalIsCapped?: boolean }>(list)
      const expectedTotal = 20_002
      const countCap = resolveListCountCap() ?? expectedTotal
      expect(listBody?.total).toBe(Math.min(expectedTotal, countCap))
      expect(Boolean(listBody?.totalIsCapped)).toBe(expectedTotal > countCap)
      expect(listBody?.items).toHaveLength(2)
      expect(listBody?.items.map(({ id }) => id)).not.toContain(mixed)

      const projectsWidget = widget('staff:staff_time_projects', [projectA.id, projectB.id])
      const reportsWidget = widget('staff:staff_time_reports', [own, mixed])
      const entriesWidget = widget('staff:staff_time_entries', [entryId, hiddenEntryId])
      const hiddenEntryWidget = widget('staff:staff_time_entries', [hiddenEntryId])
      for (const [token, count] of [[admin, 2], [member.token, 1]] as const) {
        const single = await apiRequest(request, 'POST', widgetsPath, { token, data: projectsWidget })
        expect(single.status()).toBe(200)
        expect(await readJsonSafe(single)).toMatchObject({ value: count })
        const singleReport = await apiRequest(request, 'POST', widgetsPath, { token, data: reportsWidget })
        expect(singleReport.status()).toBe(200)
        expect(await readJsonSafe(singleReport)).toMatchObject({ value: count })
        const singleEntries = await apiRequest(request, 'POST', widgetsPath, { token, data: entriesWidget })
        expect(singleEntries.status()).toBe(200)
        expect(await readJsonSafe(singleEntries)).toMatchObject({ value: count })
        const batch = await apiRequest(request, 'POST', `${widgetsPath}/batch`, {
          token,
          data: { requests: [
            { id: 'projects', request: projectsWidget },
            { id: 'reports', request: reportsWidget },
            { id: 'hidden-entry', request: hiddenEntryWidget },
          ] },
        })
        expect(batch.status()).toBe(200)
        expect(await readJsonSafe(batch)).toMatchObject({ results: [
          { id: 'projects', ok: true, data: { value: count } },
          { id: 'reports', ok: true, data: { value: count } },
          { id: 'hidden-entry', ok: true, data: { value: count - 1 } },
        ] })
      }

      for (const endpoint of ['sheet', 'export?format=csv']) {
        expect((await apiRequest(request, 'GET', `${reportsPath}/${own}/${endpoint}`, { token: member.token })).status()).toBe(200)
        expect((await apiRequest(request, 'GET', `${reportsPath}/${mixed}/${endpoint}`, { token: member.token })).status()).toBe(404)
      }
      const close = (token: string, id: string) => apiRequest(request, 'POST', `${reportsPath}/${id}/close`, { token, data: {} })
      const unlock = (token: string, id: string) => apiRequest(request, 'POST', `${reportsPath}/${id}/unlock`, {
        token, data: { reason: 'QA scope verification' },
      })
      expect((await close(member.token, mixed)).status()).toBe(404)
      expect((await close(admin, mixed)).status()).toBe(200)
      expect((await unlock(member.token, mixed)).status()).toBe(404)
      expect((await unlock(admin, mixed)).status()).toBe(200)
      const segmentPath = `${entriesPath}/${entryId}/segments`
      const addSegment = (startedAt: string, endedAt: string) => apiRequest(request, 'POST', segmentPath, {
        token: member.token, data: { startedAt, endedAt, segmentType: 'work' },
      })
      const segmentTimes = [`${date}T10:00:00.000Z`, `${date}T11:00:00.000Z`] as const
      const segmentCount = async () => withClient(async (client) => {
        const result = await client.query<{ total: number }>(
          `select count(*)::int as total from staff_time_entry_segments
           where tenant_id = $1 and organization_id = $2 and time_entry_id = $3 and deleted_at is null`,
          [tenantId, organizationId, entryId],
        )
        return result.rows[0].total
      })
      const before = await segmentCount()
      const [closed, segment] = await Promise.all([close(member.token, own), addSegment(...segmentTimes)])
      expect(closed.status()).toBe(200)
      expect([201, 409]).toContain(segment.status())
      if (segment.status() === 409) expect(await readJsonSafe(segment)).toMatchObject({ code: 'time_entry_locked' })
      expect(await segmentCount()).toBe(before + (segment.status() === 201 ? 1 : 0))

      const whileClosed = await addSegment(`${date}T12:00:00.000Z`, `${date}T13:00:00.000Z`)
      expect(whileClosed.status()).toBe(409)
      expect(await readJsonSafe(whileClosed)).toMatchObject({ code: 'time_entry_locked' })
      expect(await segmentCount()).toBe(before + (segment.status() === 201 ? 1 : 0))

      expect((await unlock(member.token, own)).status()).toBe(200)
      expect((await addSegment(`${date}T12:00:00.000Z`, `${date}T13:00:00.000Z`)).status()).toBe(201)
    } finally {
      await cleanup.run()
    }
  })
})

test('all-organizations project search and entry widgets check grants in each organization', async () => {
  test.slow()
  await withCredentialIsolatedRequest(async (request) => {
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const operator = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID().slice(0, 8)
    const searchTerm = `QAProject${stamp}`
    const cleanup = new Cleanup()
    try {
      const otherOrg = await createOrganizationFixture(request, operator, { tenantId, name: `QA project org ${stamp}` })
      cleanup.add(() => deleteOrganizationIfExists(request, operator, otherOrg))
      const names = [`qa-staff-split-a-${stamp}`, `qa-staff-split-b-${stamp}`]
      const scopeA = ['analytics.view', 'search.view', 'staff.timesheets.projects.view', 'staff.timesheets.view']
      const scopeB = ['analytics.view', 'search.view', 'staff.timesheets.manage_all']
      for (const [index, selectedOrgId] of [organizationId, otherOrg].entries()) {
        const roleId = await createRoleFixture(request, operator, { tenantId, name: names[index] })
        cleanup.add(() => deleteRoleIfExists(request, operator, roleId))
        await setRoleAclFeatures(request, operator, {
          roleId, organizations: [selectedOrgId], features: index === 0 ? scopeA : scopeB,
        })
      }
      const email = `qa-staff-split-${stamp}@example.test`
      const password = `QaStaffSplit!${randomUUID()}`
      const userId = await createUserFixture(request, operator, { email, password, organizationId, roles: names })
      cleanup.add(() => deleteUserIfExists(request, operator, userId))
      const memberToken = await getAuthToken(request, email, password)
      const fixtureIds: string[] = []
      const entryIds: string[] = []
      const date = new Date().toISOString().slice(0, 10)
      for (const [index, selectedOrgId] of [organizationId, otherOrg].entries()) {
        const create = async (path: string, data: Record<string, unknown>) => {
          const response = await apiRequestWithSelectedOrg(request, 'POST', path, { token: operator, selectedOrgId, data })
          expect(response.status(), `POST ${path}`).toBe(201)
          const value = await readJsonSafe<{ id?: string; entityId?: string }>(response)
          const id = expectId(value?.entityId ?? value?.id, `POST ${path} fixture`)
          cleanup.add(() => apiRequestWithSelectedOrg(request, 'DELETE', `${path}?id=${id}`, {
            token: operator, selectedOrgId,
          }))
          return id
        }
        const customerId = await create('/api/customers/companies', { displayName: `QA customer ${stamp} ${index}` })
        const memberId = await create('/api/staff/team-members', {
          displayName: `QA member ${stamp} ${index}`, ...(index === 0 ? { userId } : {}), isActive: true,
        })
        if (index !== 0) {
          const linked = await withClient((client) => client.query(
            'update staff_team_members set user_id = $1 where id = $2 and tenant_id = $3 and organization_id = $4',
            [userId, memberId, tenantId, selectedOrgId],
          ))
          expect(linked.rowCount).toBe(1)
        }
        const projectId = await create('/api/staff/timesheets/time-projects', {
          name: `${searchTerm} ${index}`, code: `Q${index}${stamp}`, customerId, projectType: 'internal', status: 'active',
        })
        await create(`/api/staff/timesheets/time-projects/${projectId}/employees`, {
          staffMemberId: memberId, status: 'active', assignedStartDate: '2020-01-01',
        })
        fixtureIds.push(projectId)
        entryIds.push(await create(entriesPath, {
          staffMemberId: memberId, timeProjectId: projectId, date,
          durationMinutes: 60, source: 'manual', isBillable: false,
        }))
      }

      const search = async (token: string, selectedOrgId: string) => {
        const query = new URLSearchParams({ q: searchTerm, entityTypes: STAFF_TIME_PROJECT_ENTITY_ID })
        const response = await apiRequestWithSelectedOrg(request, 'GET', `/api/search/search?${query}`, { token, selectedOrgId })
        expect(response.status()).toBe(200)
        const results = (await readJsonSafe<{ results: { recordId: string }[] }>(response))?.results ?? []
        return results.map(({ recordId }) => recordId).filter(id => fixtureIds.includes(id)).sort()
      }
      for (const [index, selectedOrgId] of [organizationId, otherOrg].entries()) {
        await expect.poll(() => search(operator, selectedOrgId)).toEqual([fixtureIds[index]])
      }
      expect(await search(memberToken, '__all__')).toEqual([fixtureIds[0]])
      const entryCounts = async (token: string) => {
        const response = await apiRequestWithSelectedOrg(request, 'POST', `${widgetsPath}/batch`, {
          token, selectedOrgId: '__all__',
          data: { requests: entryIds.map((id) => ({ id, request: widget('staff:staff_time_entries', [id]) })) },
        })
        expect(response.status()).toBe(200)
        return await readJsonSafe(response)
      }
      expect(await entryCounts(operator)).toMatchObject({ results: entryIds.map((id) => ({ id, ok: true, data: { value: 1 } })) })
      expect(await entryCounts(memberToken)).toMatchObject({ results: [
        { id: entryIds[0], ok: true, data: { value: 1 } },
        { id: entryIds[1], ok: true, data: { value: 0 } },
      ] })
      const controlRole = `qa-staff-split-control-${stamp}`
      const controlRoleId = await createRoleFixture(request, operator, { tenantId, name: controlRole })
      cleanup.add(() => deleteRoleIfExists(request, operator, controlRoleId))
      await setRoleAclFeatures(request, operator, { roleId: controlRoleId, organizations: [otherOrg], features: scopeA })
      const controlEmail = `qa-staff-split-control-${stamp}@example.test`
      const controlUser = await createUserFixture(request, operator, {
        email: controlEmail, password, organizationId: otherOrg, roles: [controlRole],
      })
      cleanup.add(() => deleteUserIfExists(request, operator, controlUser))
      const scopedWrite = (method: string, path: string, data?: Record<string, unknown>) =>
        apiRequestWithSelectedOrg(request, method, path, { token: operator, selectedOrgId: otherOrg, data })
      const member = await scopedWrite('POST', '/api/staff/team-members', {
        displayName: `QA control member ${stamp}`, userId: controlUser, isActive: true,
      })
      expect(member.status()).toBe(201)
      const memberId = expectId((await readJsonSafe<{ id: string }>(member))?.id, 'control member')
      cleanup.add(() => scopedWrite('DELETE', `/api/staff/team-members?id=${memberId}`))
      const assignmentsPath = `/api/staff/timesheets/time-projects/${fixtureIds[1]}/employees`
      const assignment = await scopedWrite('POST', assignmentsPath, {
        staffMemberId: memberId, status: 'active', assignedStartDate: '2020-01-01',
      })
      expect(assignment.status()).toBe(201)
      const assignmentId = expectId((await readJsonSafe<{ id: string }>(assignment))?.id, 'control assignment')
      cleanup.add(() => scopedWrite('DELETE', `${assignmentsPath}?id=${assignmentId}`))
      const controlToken = await getAuthToken(request, controlEmail, password)
      expect(await search(controlToken, otherOrg)).toEqual([fixtureIds[1]])
    } finally {
      await cleanup.run()
    }
  })
})
