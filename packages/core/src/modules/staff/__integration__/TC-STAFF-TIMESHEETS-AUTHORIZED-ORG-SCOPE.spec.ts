import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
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
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customers', 'staff'],
}

const ALL_ORGS = '__all__'

const TEAM_MEMBERS_PATH = '/api/staff/team-members'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const TASKS_PATH = '/api/staff/timesheets/tasks'
const TASK_STATUSES_PATH = '/api/staff/timesheets/task-statuses'
const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const START_TIMER_PATH = '/api/staff/timesheets/time-entries/start-timer'
const COPY_DAY_PATH = '/api/staff/timesheets/time-entries/copy-day'
const REPORTS_PATH = '/api/staff/timesheets/reports'

type CleanupState = {
  superadminToken: string | null
  reports: Array<{ id: string; organizationId: string }>
  entries: Array<{ id: string; organizationId: string }>
  tasks: Array<{ id: string; organizationId: string }>
  projects: Array<{ id: string; organizationId: string }>
  customers: Array<{ id: string; organizationId: string }>
  members: Array<{ id: string; organizationId: string }>
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

async function createTeamMemberInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  displayName: string,
  userId?: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', TEAM_MEMBERS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { displayName, ...(userId ? { userId } : {}) },
  })
  expect(res.status(), `create team member in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created team member id')
}

async function createCustomerInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  displayName: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
    token,
    selectedOrgId: organizationId,
    data: { displayName },
  })
  expect(res.status(), `create customer in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string; entityId?: string; companyId?: string }>(res)
  return expectId(body?.id ?? body?.entityId ?? body?.companyId, 'created customer id')
}

async function createTimeProjectInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  input: { name: string; code: string; customerId: string; currencyCode?: string },
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', PROJECTS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      name: input.name,
      code: input.code,
      customerId: input.customerId,
      projectType: 'internal',
      status: 'active',
      currencyCode: input.currencyCode ?? 'USD',
    },
  })
  expect(res.status(), `create time project in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created time project id')
}

async function assignProjectEmployeeInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  projectId: string,
  staffMemberId: string,
): Promise<void> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', `${PROJECTS_PATH}/${projectId}/employees`, {
    token,
    selectedOrgId: organizationId,
    data: { staffMemberId, status: 'active', assignedStartDate: '2026-05-01' },
  })
  expect(res.status(), `assign employee to project in ${organizationId} should return 201`).toBe(201)
}

async function createTimeTaskInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  timeProjectId: string,
  title: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', TASKS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { timeProjectId, title },
  })
  expect(res.status(), `create time task in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created time task id')
}

async function listTaskStatusIdsInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  timeProjectId: string,
): Promise<string[]> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${TASK_STATUSES_PATH}?timeProjectId=${encodeURIComponent(timeProjectId)}`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status(), `list task statuses in ${organizationId} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(res)
  return (body?.items ?? [])
    .map((item) => item.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
}

async function createTimeEntryInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  input: { staffMemberId: string; timeProjectId: string; date: string; notes: string },
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', ENTRIES_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      staffMemberId: input.staffMemberId,
      timeProjectId: input.timeProjectId,
      date: input.date,
      durationMinutes: 60,
      source: 'manual',
      isBillable: true,
      notes: input.notes,
    },
  })
  expect(res.status(), `create time entry in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created time entry id')
}

async function createReportInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  input: { customerId: string; timeProjectIds: string[]; title: string },
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', REPORTS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      customerId: input.customerId,
      timeProjectIds: input.timeProjectIds,
      title: input.title,
      periodKind: 'custom',
      periodFrom: '2026-05-01',
      periodTo: '2026-05-31',
    },
  })
  expect(res.status(), `create report in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created report id')
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (cleanup.superadminToken) {
    const token = cleanup.superadminToken
    for (const report of [...cleanup.reports].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `${REPORTS_PATH}?id=${encodeURIComponent(report.id)}`, {
        token,
        selectedOrgId: report.organizationId,
      }).catch(() => undefined)
    }
    for (const entry of [...cleanup.entries].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `${ENTRIES_PATH}?id=${encodeURIComponent(entry.id)}`, {
        token,
        selectedOrgId: entry.organizationId,
      }).catch(() => undefined)
    }
    for (const task of [...cleanup.tasks].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `${TASKS_PATH}?id=${encodeURIComponent(task.id)}`, {
        token,
        selectedOrgId: task.organizationId,
      }).catch(() => undefined)
    }
    for (const project of [...cleanup.projects].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `${PROJECTS_PATH}?id=${encodeURIComponent(project.id)}`, {
        token,
        selectedOrgId: project.organizationId,
      }).catch(() => undefined)
    }
    for (const customer of [...cleanup.customers].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/customers/companies?id=${encodeURIComponent(customer.id)}`,
        { token, selectedOrgId: customer.organizationId },
      ).catch(() => undefined)
    }
    for (const member of [...cleanup.members].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(member.id)}`,
        { token, selectedOrgId: member.organizationId },
      ).catch(() => undefined)
    }
    for (const userId of [...cleanup.userIds].reverse()) {
      await deleteUserIfExists(request, token, userId)
    }
    for (const roleId of [...cleanup.roleIds].reverse()) {
      await deleteRoleIfExists(request, token, roleId)
    }
    for (const orgId of [...cleanup.organizationIds].reverse()) {
      await deleteOrganizationIfExists(request, token, orgId)
    }
  }
}

test.describe('TC-STAFF-TIMESHEETS-AUTHORIZED-ORG-SCOPE', () => {
  test('enforces authorized organization scope across staff timesheet task, entry, project, and report routes', async ({
    request,
  }) => {
    const cleanup: CleanupState = {
      superadminToken: null,
      reports: [],
      entries: [],
      tasks: [],
      projects: [],
      customers: [],
      members: [],
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)
      expectId(tenantId, 'superadmin tenantId')

      const stamp = randomUUID().slice(0, 8)
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA TimesheetsScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA TimesheetsScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA TimesheetsScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      const staffFeatures = [
        'staff.timesheets.view',
        'staff.timesheets.manage_own',
        'staff.timesheets.manage_all',
        'staff.timesheets.tasks.view',
        'staff.timesheets.tasks.manage',
        'staff.timesheets.projects.view',
        'staff.timesheets.projects.manage',
        'staff.timesheets.reports.view',
        'staff.timesheets.reports.manage',
        'staff.timesheets.rates.view',
      ]

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-ts-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-ts-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA TimesheetsScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      const roleHomeNonStaff = await createScopedRole('home-nonstaff', ['directory.organizations.view'], [orgA])
      const roleOrgBStaff = await createScopedRole('orgb-staff', staffFeatures, [orgB])
      const roleEmptyScope = await createScopedRole('empty-staff', staffFeatures, [])

      // userOrgBOnly has home orgA (no staff grants) and full timesheet grants ONLY in orgB.
      const userOrgBOnly = await createScopedUser('orgb-only', orgA, [roleHomeNonStaff, roleOrgBStaff])
      // userSelfOrgB has home orgB and full timesheet grants in orgB (linked to memberB for owner-only timer/segment routes).
      const userSelfOrgB = await createScopedUser('self-orgb', orgB, [roleOrgBStaff])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])

      // Seed fixtures in Org A.
      const memberA = await createTeamMemberInOrg(request, superadminToken, orgA, `QA MemberA ${stamp}`)
      cleanup.members.push({ id: memberA, organizationId: orgA })
      const customerA = await createCustomerInOrg(request, superadminToken, orgA, `QA CustA ${stamp}`)
      cleanup.customers.push({ id: customerA, organizationId: orgA })
      const projectA = await createTimeProjectInOrg(request, superadminToken, orgA, {
        name: `QA ProjA ${stamp}`,
        code: `QTA${stamp.slice(0, 4).toUpperCase()}`,
        customerId: customerA,
      })
      cleanup.projects.push({ id: projectA, organizationId: orgA })
      await assignProjectEmployeeInOrg(request, superadminToken, orgA, projectA, memberA)
      const taskA = await createTimeTaskInOrg(request, superadminToken, orgA, projectA, `QA TaskA ${stamp}`)
      cleanup.tasks.push({ id: taskA, organizationId: orgA })
      const statusesA = await listTaskStatusIdsInOrg(request, superadminToken, orgA, projectA)
      expect(statusesA.length).toBeGreaterThan(0)
      const entryA = await createTimeEntryInOrg(request, superadminToken, orgA, {
        staffMemberId: memberA,
        timeProjectId: projectA,
        date: '2026-05-12',
        notes: `QA EntryA ${stamp}`,
      })
      cleanup.entries.push({ id: entryA, organizationId: orgA })
      const reportA = await createReportInOrg(request, superadminToken, orgA, {
        customerId: customerA,
        timeProjectIds: [projectA],
        title: `QA ReportA ${stamp}`,
      })
      cleanup.reports.push({ id: reportA, organizationId: orgA })

      // Seed fixtures in Org B linked to userSelfOrgB (whose home org is Org B).
      const memberB = await createTeamMemberInOrg(
        request,
        superadminToken,
        orgB,
        `QA MemberB ${stamp}`,
        userSelfOrgB.userId,
      )
      cleanup.members.push({ id: memberB, organizationId: orgB })
      const customerB = await createCustomerInOrg(request, superadminToken, orgB, `QA CustB ${stamp}`)
      cleanup.customers.push({ id: customerB, organizationId: orgB })
      const projectB = await createTimeProjectInOrg(request, superadminToken, orgB, {
        name: `QA ProjB ${stamp}`,
        code: `QTB${stamp.slice(0, 4).toUpperCase()}`,
        customerId: customerB,
      })
      cleanup.projects.push({ id: projectB, organizationId: orgB })
      await assignProjectEmployeeInOrg(request, superadminToken, orgB, projectB, memberB)
      const taskB = await createTimeTaskInOrg(request, superadminToken, orgB, projectB, `QA TaskB ${stamp}`)
      cleanup.tasks.push({ id: taskB, organizationId: orgB })
      const statusesB = await listTaskStatusIdsInOrg(request, superadminToken, orgB, projectB)
      expect(statusesB.length).toBeGreaterThan(0)
      const targetStatusB = statusesB[statusesB.length - 1]
      const entryB = await createTimeEntryInOrg(request, superadminToken, orgB, {
        staffMemberId: memberB,
        timeProjectId: projectB,
        date: '2026-05-12',
        notes: `QA EntryB ${stamp}`,
      })
      cleanup.entries.push({ id: entryB, organizationId: orgB })
      const reportB = await createReportInOrg(request, superadminToken, orgB, {
        customerId: customerB,
        timeProjectIds: [projectB],
        title: `QA ReportB ${stamp}`,
      })
      cleanup.reports.push({ id: reportB, organizationId: orgB })

      // 1. Valid Org B operations succeed for userOrgBOnly with om_selected_org=orgB.
      const listProjectsB = await apiRequestWithSelectedOrg(request, 'GET', `${PROJECTS_PATH}?ids=${projectB}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listProjectsB.status()).toBe(200)
      expect((await readJsonSafe<{ items?: Array<{ id?: string }> }>(listProjectsB))?.items?.map((i) => i.id)).toContain(
        projectB,
      )

      const listEmployeesB = await apiRequestWithSelectedOrg(request, 'GET', `${PROJECTS_PATH}/${projectB}/employees`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listEmployeesB.status()).toBe(200)

      const listTasksB = await apiRequestWithSelectedOrg(request, 'GET', `${TASKS_PATH}?ids=${taskB}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listTasksB.status()).toBe(200)
      expect((await readJsonSafe<{ items?: Array<{ id?: string }> }>(listTasksB))?.items?.map((i) => i.id)).toContain(taskB)

      const createCommentB = await apiRequestWithSelectedOrg(request, 'POST', `${TASKS_PATH}/${taskB}/comments`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { body: `Org B comment ${stamp}` },
      })
      expect(createCommentB.status()).toBe(201)

      const listCommentsB = await apiRequestWithSelectedOrg(request, 'GET', `${TASKS_PATH}/${taskB}/comments`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listCommentsB.status()).toBe(200)

      const moveStatusB = await apiRequestWithSelectedOrg(request, 'PATCH', `${TASKS_PATH}/${taskB}/status`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { taskStatusId: targetStatusB },
      })
      expect(moveStatusB.status()).toBe(200)

      const listEntriesB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ENTRIES_PATH}?ids=${entryB}&includeTotals=true`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(listEntriesB.status()).toBe(200)
      expect((await readJsonSafe<{ items?: Array<{ id?: string }> }>(listEntriesB))?.items?.map((i) => i.id)).toContain(
        entryB,
      )

      const startTimerB = await apiRequestWithSelectedOrg(request, 'POST', START_TIMER_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { staffMemberId: memberB, timeProjectId: projectB, date: '2026-05-13', notes: `QA TimerB ${stamp}` },
      })
      expect(startTimerB.status()).toBe(201)
      const timerEntryB = expectId((await readJsonSafe<{ id?: string }>(startTimerB))?.id, 'started timer entry id')
      cleanup.entries.push({ id: timerEntryB, organizationId: orgB })

      const stopTimerB = await apiRequestWithSelectedOrg(request, 'POST', `${ENTRIES_PATH}/${timerEntryB}/timer-stop`, {
        token: userSelfOrgB.token,
        selectedOrgId: orgB,
      })
      expect(stopTimerB.status()).toBe(200)

      const restartTimerB = await apiRequestWithSelectedOrg(request, 'POST', `${ENTRIES_PATH}/${entryB}/timer-start`, {
        token: userSelfOrgB.token,
        selectedOrgId: orgB,
      })
      expect(restartTimerB.status()).toBe(200)

      const stopRestartedB = await apiRequestWithSelectedOrg(request, 'POST', `${ENTRIES_PATH}/${entryB}/timer-stop`, {
        token: userSelfOrgB.token,
        selectedOrgId: orgB,
      })
      expect(stopRestartedB.status()).toBe(200)

      const addSegmentB = await apiRequestWithSelectedOrg(request, 'POST', `${ENTRIES_PATH}/${entryB}/segments`, {
        token: userSelfOrgB.token,
        selectedOrgId: orgB,
        data: {
          startedAt: '2026-05-12T08:00:00.000Z',
          endedAt: '2026-05-12T08:30:00.000Z',
          segmentType: 'work',
        },
      })
      expect(addSegmentB.status()).toBe(201)

      const duplicateB = await apiRequestWithSelectedOrg(request, 'POST', `${ENTRIES_PATH}/${entryB}/duplicate`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { date: '2026-05-14' },
      })
      expect(duplicateB.status()).toBe(201)
      const dupIdB = (await readJsonSafe<{ id?: string }>(duplicateB))?.id
      if (dupIdB) cleanup.entries.push({ id: dupIdB, organizationId: orgB })

      const copyDayB = await apiRequestWithSelectedOrg(request, 'POST', COPY_DAY_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { fromDate: '2026-05-12', toDate: '2026-05-15', staffMemberId: memberB },
      })
      expect(copyDayB.status()).toBe(200)
      const copyDayBody = await readJsonSafe<{ created?: Array<{ id?: string }> }>(copyDayB)
      for (const created of copyDayBody?.created ?? []) {
        if (created.id) cleanup.entries.push({ id: created.id, organizationId: orgB })
      }

      const changeCurrencyB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `${PROJECTS_PATH}/${projectB}/change-currency`,
        {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: { currencyCode: 'EUR', acknowledged: true },
        },
      )
      expect(changeCurrencyB.status()).toBe(200)

      const listReportsB = await apiRequestWithSelectedOrg(request, 'GET', `${REPORTS_PATH}?ids=${reportB}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listReportsB.status()).toBe(200)
      expect((await readJsonSafe<{ items?: Array<{ id?: string }> }>(listReportsB))?.items?.map((i) => i.id)).toContain(
        reportB,
      )

      // 2. Cross-org isolation: userOrgBOnly (with Org B selected) CANNOT read or mutate Org A records.
      const readProjectsA = await apiRequestWithSelectedOrg(request, 'GET', `${PROJECTS_PATH}?ids=${projectA}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect([200, 404]).toContain(readProjectsA.status())
      if (readProjectsA.status() === 200) {
        expect((await readJsonSafe<{ items?: unknown[] }>(readProjectsA))?.items ?? []).toHaveLength(0)
      }

      const readTasksA = await apiRequestWithSelectedOrg(request, 'GET', `${TASKS_PATH}?ids=${taskA}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(readTasksA.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(readTasksA))?.items ?? []).toHaveLength(0)

      const readEntriesA = await apiRequestWithSelectedOrg(request, 'GET', `${ENTRIES_PATH}?ids=${entryA}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(readEntriesA.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(readEntriesA))?.items ?? []).toHaveLength(0)

      const readReportsA = await apiRequestWithSelectedOrg(request, 'GET', `${REPORTS_PATH}?ids=${reportA}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(readReportsA.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(readReportsA))?.items ?? []).toHaveLength(0)

      for (const crossOrgAttempt of [
        { method: 'GET', path: `${TASKS_PATH}/${taskA}/comments` },
        { method: 'POST', path: `${TASKS_PATH}/${taskA}/comments`, data: { body: 'cross-org' } },
        { method: 'PATCH', path: `${TASKS_PATH}/${taskA}/status`, data: { taskStatusId: statusesA[0] } },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/duplicate`, data: { date: '2026-05-16' } },
        {
          method: 'POST',
          path: `${ENTRIES_PATH}/${entryA}/segments`,
          data: { startedAt: '2026-05-12T08:00:00.000Z', endedAt: '2026-05-12T08:15:00.000Z', segmentType: 'work' },
        },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/timer-start` },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/timer-stop` },
        {
          method: 'POST',
          path: `${PROJECTS_PATH}/${projectA}/change-currency`,
          data: { currencyCode: 'EUR', acknowledged: true },
        },
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, crossOrgAttempt.method, crossOrgAttempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          ...('data' in crossOrgAttempt ? { data: crossOrgAttempt.data } : {}),
        })
        expect(res.status(), `cross-org ${crossOrgAttempt.method} ${crossOrgAttempt.path} must be 404`).toBe(404)
      }

      // 3. Body organizationId smuggling toward home Org A is rejected with 403.
      for (const bodyAttempt of [
        { method: 'POST', path: `${TASKS_PATH}/${taskB}/comments`, data: { body: 'smuggle', organizationId: orgA } },
        {
          method: 'PATCH',
          path: `${TASKS_PATH}/${taskB}/status`,
          data: { taskStatusId: targetStatusB, organizationId: orgA },
        },
        {
          method: 'POST',
          path: START_TIMER_PATH,
          data: { staffMemberId: memberB, timeProjectId: projectB, date: '2026-05-16', organizationId: orgA },
        },
        {
          method: 'POST',
          path: COPY_DAY_PATH,
          data: { fromDate: '2026-05-12', toDate: '2026-05-17', organizationId: orgA },
        },
        {
          method: 'POST',
          path: `${ENTRIES_PATH}/${entryB}/duplicate`,
          data: { date: '2026-05-18', organizationId: orgA },
        },
        {
          method: 'POST',
          path: `${ENTRIES_PATH}/${entryB}/segments`,
          data: {
            startedAt: '2026-05-12T10:00:00.000Z',
            endedAt: '2026-05-12T10:15:00.000Z',
            segmentType: 'work',
            organizationId: orgA,
          },
        },
        {
          method: 'POST',
          path: `${PROJECTS_PATH}/${projectB}/change-currency`,
          data: { currencyCode: 'EUR', acknowledged: true, organizationId: orgA },
        },
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, bodyAttempt.method, bodyAttempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: bodyAttempt.data,
        })
        expect(res.status(), `${bodyAttempt.method} ${bodyAttempt.path} body orgA mismatch must be 403`).toBe(403)
      }

      // 4. Explicit om_selected_org=__all__ is rejected with 400 organization_scope_required on single-org routes.
      for (const allOrgsAttempt of [
        { method: 'GET', path: `${TASKS_PATH}/${taskA}/comments` },
        { method: 'POST', path: `${TASKS_PATH}/${taskA}/comments`, data: { body: 'all-orgs' } },
        { method: 'PATCH', path: `${TASKS_PATH}/${taskA}/status`, data: { taskStatusId: statusesA[0] } },
        { method: 'POST', path: START_TIMER_PATH, data: { staffMemberId: memberA, timeProjectId: projectA, date: '2026-05-16' } },
        { method: 'POST', path: COPY_DAY_PATH, data: { fromDate: '2026-05-12', toDate: '2026-05-19' } },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/duplicate`, data: { date: '2026-05-19' } },
        {
          method: 'POST',
          path: `${ENTRIES_PATH}/${entryA}/segments`,
          data: { startedAt: '2026-05-12T10:00:00.000Z', endedAt: '2026-05-12T10:15:00.000Z', segmentType: 'work' },
        },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/timer-start` },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/timer-stop` },
        {
          method: 'POST',
          path: `${PROJECTS_PATH}/${projectA}/change-currency`,
          data: { currencyCode: 'EUR', acknowledged: true },
        },
        { method: 'GET', path: `${PROJECTS_PATH}/${projectA}/employees` },
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, allOrgsAttempt.method, allOrgsAttempt.path, {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          ...('data' in allOrgsAttempt ? { data: allOrgsAttempt.data } : {}),
        })
        expect(res.status(), `${allOrgsAttempt.method} ${allOrgsAttempt.path} under __all__ must be 400`).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_scope_required')
      }

      // 5. Missing om_selected_org cookie with home Org A unauthorized must NEVER fall back to Org A.
      await withCredentialIsolatedRequest(async (isolated) => {
        const noCookieStartTimer = await apiRequest(isolated, 'POST', START_TIMER_PATH, {
          token: userOrgBOnly.token,
          data: { staffMemberId: memberA, timeProjectId: projectA, date: '2026-05-16' },
        })
        expect([400, 403]).toContain(noCookieStartTimer.status())

        const noCookieTasks = await apiRequest(isolated, 'GET', `${TASKS_PATH}?ids=${taskA}`, {
          token: userOrgBOnly.token,
        })
        expect([200, 400, 403]).toContain(noCookieTasks.status())
        if (noCookieTasks.status() === 200) {
          expect((await readJsonSafe<{ items?: unknown[] }>(noCookieTasks))?.items ?? []).toHaveLength(0)
        }

        // 6. Explicitly empty scope user is denied on single-org routes and sees zero items on list routes.
        const emptyComments = await apiRequest(isolated, 'GET', `${TASKS_PATH}/${taskA}/comments`, {
          token: userEmptyScope.token,
        })
        expect(emptyComments.status()).toBe(403)

        const emptyStartTimer = await apiRequest(isolated, 'POST', START_TIMER_PATH, {
          token: userEmptyScope.token,
          data: { staffMemberId: memberA, timeProjectId: projectA, date: '2026-05-16' },
        })
        expect(emptyStartTimer.status()).toBe(403)

        const emptyTasks = await apiRequest(isolated, 'GET', TASKS_PATH, {
          token: userEmptyScope.token,
        })
        expect([200, 403]).toContain(emptyTasks.status())
        if (emptyTasks.status() === 200) {
          expect((await readJsonSafe<{ items?: unknown[] }>(emptyTasks))?.items ?? []).toHaveLength(0)
        }
      })

      // 7. Out-of-scope org C for userOrgBOnly fails closed (403 or 422), and stale org UUID returns
      //    422 organization_selection_invalid — clearing om_selected_org cookie on GET only.
      const outOfScopeStatus = await apiRequestWithSelectedOrg(request, 'PATCH', `${TASKS_PATH}/${taskA}/status`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgC,
        data: { taskStatusId: statusesA[0] },
      })
      expect([403, 422]).toContain(outOfScopeStatus.status())

      const staleOrgId = randomUUID()
      for (const staleGetPath of [
        `${TASKS_PATH}/${taskA}/comments`,
        `${PROJECTS_PATH}?ids=${projectA}`,
        `${PROJECTS_PATH}/${projectA}/employees`,
        TASKS_PATH,
        ENTRIES_PATH,
        REPORTS_PATH,
      ]) {
        const res = await apiRequestWithSelectedOrg(request, 'GET', staleGetPath, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
        })
        expect(res.status(), `stale org GET ${staleGetPath} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(res), `stale org GET ${staleGetPath} must expire om_selected_org`).toBe(true)
      }

      for (const staleWrite of [
        { method: 'POST', path: `${TASKS_PATH}/${taskA}/comments`, data: { body: 'stale' } },
        { method: 'PATCH', path: `${TASKS_PATH}/${taskA}/status`, data: { taskStatusId: statusesA[0] } },
        { method: 'POST', path: START_TIMER_PATH, data: { staffMemberId: memberA, timeProjectId: projectA, date: '2026-05-16' } },
        { method: 'POST', path: COPY_DAY_PATH, data: { fromDate: '2026-05-12', toDate: '2026-05-20' } },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/duplicate`, data: { date: '2026-05-20' } },
        {
          method: 'POST',
          path: `${ENTRIES_PATH}/${entryA}/segments`,
          data: { startedAt: '2026-05-12T11:00:00.000Z', endedAt: '2026-05-12T11:15:00.000Z', segmentType: 'work' },
        },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/timer-start` },
        { method: 'POST', path: `${ENTRIES_PATH}/${entryA}/timer-stop` },
        {
          method: 'POST',
          path: `${PROJECTS_PATH}/${projectA}/change-currency`,
          data: { currencyCode: 'EUR', acknowledged: true },
        },
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, staleWrite.method, staleWrite.path, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
          ...('data' in staleWrite ? { data: staleWrite.data } : {}),
        })
        expect(res.status(), `stale org ${staleWrite.method} ${staleWrite.path} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(
          hasExpiredSelectedOrgCookie(res),
          `stale org ${staleWrite.method} ${staleWrite.path} must NOT clear om_selected_org`,
        ).toBe(false)
      }
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
