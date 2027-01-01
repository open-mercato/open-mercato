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

const LEAVE_REQUESTS_PATH = '/api/staff/leave-requests'
const LEAVE_ACCEPT_PATH = '/api/staff/leave-requests/accept'
const LEAVE_REJECT_PATH = '/api/staff/leave-requests/reject'
const TEAM_MEMBERS_PATH = '/api/staff/team-members'
const SELF_MEMBER_PATH = '/api/staff/team-members/self'
const MEMBER_TAG_ASSIGN_PATH = '/api/staff/team-members/tags/assign'
const MEMBER_TAG_UNASSIGN_PATH = '/api/staff/team-members/tags/unassign'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const TASKS_PATH = '/api/staff/timesheets/tasks'
const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const TIME_TAGS_PATH = '/api/staff/timesheets/tags'
const TASK_TAG_ASSIGNMENTS_PATH = '/api/staff/timesheets/tags/task-assignments'
const ENTRY_TAG_ASSIGNMENTS_PATH = '/api/staff/timesheets/tags/entry-assignments'

type CleanupState = {
  superadminToken: string | null
  entries: Array<{ id: string; organizationId: string }>
  tasks: Array<{ id: string; organizationId: string }>
  timeTags: Array<{ id: string; organizationId: string }>
  projects: Array<{ id: string; organizationId: string }>
  customers: Array<{ id: string; organizationId: string }>
  leaveRequests: Array<{ id: string; organizationId: string }>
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
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', TEAM_MEMBERS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { displayName },
  })
  expect(res.status(), `create team member in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created team member id')
}

async function createLeaveRequestInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  memberId: string,
  offsetDays: number,
): Promise<string> {
  const start = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000).toISOString()
  const end = new Date(Date.now() + (offsetDays + 2) * 24 * 60 * 60 * 1000).toISOString()
  const res = await apiRequestWithSelectedOrg(request, 'POST', LEAVE_REQUESTS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { memberId, startDate: start, endDate: end, timezone: 'UTC' },
  })
  expect(res.status(), `create leave request in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created leave request id')
}

async function readLeaveRequestStatus(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  leaveRequestId: string,
): Promise<string | null> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${LEAVE_REQUESTS_PATH}?ids=${encodeURIComponent(leaveRequestId)}`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; status?: string }> }>(res)
  return body?.items?.find((item) => item.id === leaveRequestId)?.status ?? null
}

async function readMemberTags(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  memberId: string,
): Promise<string[]> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${TEAM_MEMBERS_PATH}?ids=${encodeURIComponent(memberId)}`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; tags?: unknown }> }>(res)
  const item = body?.items?.find((entry) => entry.id === memberId)
  return Array.isArray(item?.tags)
    ? item!.tags.filter((tag): tag is string => typeof tag === 'string')
    : []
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
  input: { name: string; code: string; customerId: string },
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
    },
  })
  expect(res.status(), `create time project in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created time project id')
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
  expect(res.status(), `assign employee to project in ${organizationId} should succeed`).toBe(201)
}

async function createTimeEntryInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  input: { staffMemberId: string; timeProjectId: string; notes: string },
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', ENTRIES_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      staffMemberId: input.staffMemberId,
      timeProjectId: input.timeProjectId,
      date: '2026-05-12',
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

async function createTimeTagInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  slug: string,
  label: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', TIME_TAGS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { slug, label },
  })
  expect(res.status(), `create time tag in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created time tag id')
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (cleanup.superadminToken) {
    const token = cleanup.superadminToken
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
    for (const tag of [...cleanup.timeTags].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `${TIME_TAGS_PATH}?id=${encodeURIComponent(tag.id)}`, {
        token,
        selectedOrgId: tag.organizationId,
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
    for (const lr of [...cleanup.leaveRequests].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `${LEAVE_REQUESTS_PATH}?id=${encodeURIComponent(lr.id)}`, {
        token,
        selectedOrgId: lr.organizationId,
      }).catch(() => undefined)
    }
    for (const member of [...cleanup.members].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(member.id)}`, {
        token,
        selectedOrgId: member.organizationId,
      }).catch(() => undefined)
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

test.describe('TC-STAFF-TAGS-LEAVE-AUTHORIZED-ORG-SCOPE: Authorized organization scope on staff leave, self, and tag routes', () => {
  test('enforces authorized org scope, blocks home-org fallback and body mismatch, handles __all__ and stale selections', async ({
    request,
  }) => {
    test.setTimeout(180_000)
    const cleanup: CleanupState = {
      superadminToken: null,
      entries: [],
      tasks: [],
      timeTags: [],
      projects: [],
      customers: [],
      leaveRequests: [],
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
        name: `QA StaffScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA StaffScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA StaffScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      // Seed fixtures in orgA and orgB.
      const memberA = await createTeamMemberInOrg(request, superadminToken, orgA, `QA MemberA ${stamp}`)
      cleanup.members.push({ id: memberA, organizationId: orgA })
      const leaveAcceptA = await createLeaveRequestInOrg(request, superadminToken, orgA, memberA, 20)
      cleanup.leaveRequests.push({ id: leaveAcceptA, organizationId: orgA })
      const leaveRejectA = await createLeaveRequestInOrg(request, superadminToken, orgA, memberA, 30)
      cleanup.leaveRequests.push({ id: leaveRejectA, organizationId: orgA })
      const customerA = await createCustomerInOrg(request, superadminToken, orgA, `QA CustA ${stamp}`)
      cleanup.customers.push({ id: customerA, organizationId: orgA })
      const projectA = await createTimeProjectInOrg(request, superadminToken, orgA, {
        name: `QA ProjA ${stamp}`,
        code: `QSA-${stamp}`,
        customerId: customerA,
      })
      cleanup.projects.push({ id: projectA, organizationId: orgA })
      const taskA = await createTimeTaskInOrg(request, superadminToken, orgA, projectA, `QA TaskA ${stamp}`)
      cleanup.tasks.push({ id: taskA, organizationId: orgA })
      await assignProjectEmployeeInOrg(request, superadminToken, orgA, projectA, memberA)
      const entryA = await createTimeEntryInOrg(request, superadminToken, orgA, {
        staffMemberId: memberA,
        timeProjectId: projectA,
        notes: `QA EntryA ${stamp}`,
      })
      cleanup.entries.push({ id: entryA, organizationId: orgA })
      const timeTagA = await createTimeTagInOrg(request, superadminToken, orgA, `qa-tag-a-${stamp}`, `QA TagA ${stamp}`)
      cleanup.timeTags.push({ id: timeTagA, organizationId: orgA })

      const memberB = await createTeamMemberInOrg(request, superadminToken, orgB, `QA MemberB ${stamp}`)
      cleanup.members.push({ id: memberB, organizationId: orgB })
      const leaveAcceptB = await createLeaveRequestInOrg(request, superadminToken, orgB, memberB, 20)
      cleanup.leaveRequests.push({ id: leaveAcceptB, organizationId: orgB })
      const leaveRejectB = await createLeaveRequestInOrg(request, superadminToken, orgB, memberB, 30)
      cleanup.leaveRequests.push({ id: leaveRejectB, organizationId: orgB })
      const customerB = await createCustomerInOrg(request, superadminToken, orgB, `QA CustB ${stamp}`)
      cleanup.customers.push({ id: customerB, organizationId: orgB })
      const projectB = await createTimeProjectInOrg(request, superadminToken, orgB, {
        name: `QA ProjB ${stamp}`,
        code: `QSB-${stamp}`,
        customerId: customerB,
      })
      cleanup.projects.push({ id: projectB, organizationId: orgB })
      const taskB = await createTimeTaskInOrg(request, superadminToken, orgB, projectB, `QA TaskB ${stamp}`)
      cleanup.tasks.push({ id: taskB, organizationId: orgB })
      await assignProjectEmployeeInOrg(request, superadminToken, orgB, projectB, memberB)
      const entryB = await createTimeEntryInOrg(request, superadminToken, orgB, {
        staffMemberId: memberB,
        timeProjectId: projectB,
        notes: `QA EntryB ${stamp}`,
      })
      cleanup.entries.push({ id: entryB, organizationId: orgB })
      const timeTagB = await createTimeTagInOrg(request, superadminToken, orgB, `qa-tag-b-${stamp}`, `QA TagB ${stamp}`)
      cleanup.timeTags.push({ id: timeTagB, organizationId: orgB })

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-staff-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-staff-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA StaffScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      const staffFeatures = [
        'staff.leave_requests.manage',
        'staff.leave_requests.send',
        'staff.manage_team',
        'staff.timesheets.tasks.manage',
        'staff.timesheets.projects.manage',
      ]
      const roleHomeNonStaff = await createScopedRole('home-nonstaff', ['directory.organizations.view'], [orgA])
      const roleOrgBStaff = await createScopedRole('orgb-staff', staffFeatures, [orgB])
      const roleEmptyScope = await createScopedRole('empty-staff', staffFeatures, [])

      // userOrgBOnly has home orgA (no staff permissions) and staff permissions ONLY in orgB.
      const userOrgBOnly = await createScopedUser('orgb-only', orgA, [roleHomeNonStaff, roleOrgBStaff])
      // userSelfOrgB has home orgB and staff permissions in orgB for POST /team-members/self verification.
      const userSelfOrgB = await createScopedUser('self-orgb', orgB, [roleOrgBStaff])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])

      // 1. Authorized orgB writes succeed for userOrgBOnly (whose home org is orgA).
      const acceptOrgB = await apiRequestWithSelectedOrg(request, 'POST', LEAVE_ACCEPT_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { id: leaveAcceptB, decisionComment: 'Approved in orgB' },
      })
      expect(acceptOrgB.status(), 'accept leave request in authorized orgB should return 200').toBe(200)
      expect(await readLeaveRequestStatus(request, superadminToken, orgB, leaveAcceptB)).toBe('approved')

      const rejectOrgB = await apiRequestWithSelectedOrg(request, 'POST', LEAVE_REJECT_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { id: leaveRejectB, decisionComment: 'Rejected in orgB' },
      })
      expect(rejectOrgB.status(), 'reject leave request in authorized orgB should return 200').toBe(200)
      expect(await readLeaveRequestStatus(request, superadminToken, orgB, leaveRejectB)).toBe('rejected')

      const assignMemberTagB = await apiRequestWithSelectedOrg(request, 'POST', MEMBER_TAG_ASSIGN_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { memberId: memberB, tag: 'scoped-tag' },
      })
      expect(assignMemberTagB.status(), 'assign team member tag in authorized orgB should return 201').toBe(201)
      expect(await readMemberTags(request, superadminToken, orgB, memberB)).toContain('scoped-tag')

      const unassignMemberTagB = await apiRequestWithSelectedOrg(request, 'POST', MEMBER_TAG_UNASSIGN_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { memberId: memberB, tag: 'scoped-tag' },
      })
      expect(unassignMemberTagB.status(), 'unassign team member tag in authorized orgB should return 200').toBe(200)
      expect(await readMemberTags(request, superadminToken, orgB, memberB)).not.toContain('scoped-tag')

      const assignTaskTagB = await apiRequestWithSelectedOrg(request, 'POST', TASK_TAG_ASSIGNMENTS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { taskId: taskB, tagIds: [timeTagB] },
      })
      expect(assignTaskTagB.status(), 'assign task tag in authorized orgB should return 200').toBe(200)

      const unassignTaskTagB = await apiRequestWithSelectedOrg(request, 'DELETE', TASK_TAG_ASSIGNMENTS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { taskId: taskB, tagIds: [timeTagB] },
      })
      expect(unassignTaskTagB.status(), 'unassign task tag in authorized orgB should return 200').toBe(200)

      const assignEntryTagB = await apiRequestWithSelectedOrg(request, 'POST', ENTRY_TAG_ASSIGNMENTS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { timeEntryId: entryB, tagIds: [timeTagB] },
      })
      expect(assignEntryTagB.status(), 'assign entry tag in authorized orgB should return 200').toBe(200)

      const unassignEntryTagB = await apiRequestWithSelectedOrg(request, 'DELETE', ENTRY_TAG_ASSIGNMENTS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { timeEntryId: entryB, tagIds: [timeTagB] },
      })
      expect(unassignEntryTagB.status(), 'unassign entry tag in authorized orgB should return 200').toBe(200)

      // 2. Self profile create and read in authorized orgB succeed.
      const createSelfOrgB = await apiRequestWithSelectedOrg(request, 'POST', SELF_MEMBER_PATH, {
        token: userSelfOrgB.token,
        selectedOrgId: orgB,
        data: { displayName: `QA SelfB ${stamp}` },
      })
      expect(createSelfOrgB.status(), 'POST self team member in authorized orgB should return 201').toBe(201)
      const selfCreatedBody = await readJsonSafe<{ id?: string }>(createSelfOrgB)
      if (selfCreatedBody?.id) {
        cleanup.members.push({ id: selfCreatedBody.id, organizationId: orgB })
      }
      const getSelfOrgB = await apiRequestWithSelectedOrg(request, 'GET', SELF_MEMBER_PATH, {
        token: userSelfOrgB.token,
        selectedOrgId: orgB,
      })
      expect(getSelfOrgB.status()).toBe(200)
      expect((await readJsonSafe<{ member?: { organizationId?: string } }>(getSelfOrgB))?.member?.organizationId).toBe(orgB)

      // 3. Selecting unauthorized home orgA is denied (403) across ALL 7 routes and never mutates orgA records.
      for (const attempt of [
        { method: 'POST', path: LEAVE_ACCEPT_PATH, data: { id: leaveAcceptA, decisionComment: 'denied' } },
        { method: 'POST', path: LEAVE_REJECT_PATH, data: { id: leaveRejectA, decisionComment: 'denied' } },
        { method: 'GET', path: SELF_MEMBER_PATH, data: undefined },
        { method: 'POST', path: SELF_MEMBER_PATH, data: { displayName: `QA DeniedA ${stamp}` } },
        { method: 'POST', path: MEMBER_TAG_ASSIGN_PATH, data: { memberId: memberA, tag: 'denied-tag' } },
        { method: 'POST', path: MEMBER_TAG_UNASSIGN_PATH, data: { memberId: memberA, tag: 'denied-tag' } },
        { method: 'POST', path: TASK_TAG_ASSIGNMENTS_PATH, data: { taskId: taskA, tagIds: [timeTagA] } },
        { method: 'DELETE', path: TASK_TAG_ASSIGNMENTS_PATH, data: { taskId: taskA, tagIds: [timeTagA] } },
        { method: 'POST', path: ENTRY_TAG_ASSIGNMENTS_PATH, data: { timeEntryId: entryA, tagIds: [timeTagA] } },
        { method: 'DELETE', path: ENTRY_TAG_ASSIGNMENTS_PATH, data: { timeEntryId: entryA, tagIds: [timeTagA] } },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgA,
          ...(attempt.data !== undefined ? { data: attempt.data } : {}),
        })
        expect(res.status(), `${attempt.method} ${attempt.path} in unauthorized home orgA must be 403`).toBe(403)
      }
      expect(await readLeaveRequestStatus(request, superadminToken, orgA, leaveAcceptA)).toBe('pending')
      expect(await readLeaveRequestStatus(request, superadminToken, orgA, leaveRejectA)).toBe('pending')
      expect(await readMemberTags(request, superadminToken, orgA, memberA)).toEqual([])

      // 4. Explicit body organizationId mismatch (orgA while selectedOrgId is orgB) is rejected with 403.
      for (const attempt of [
        { method: 'POST', path: LEAVE_ACCEPT_PATH, data: { id: leaveAcceptA, organizationId: orgA } },
        { method: 'POST', path: LEAVE_REJECT_PATH, data: { id: leaveRejectA, organizationId: orgA } },
        { method: 'POST', path: SELF_MEMBER_PATH, data: { displayName: `QA BodyMismatch ${stamp}`, organizationId: orgA } },
        { method: 'POST', path: MEMBER_TAG_ASSIGN_PATH, data: { memberId: memberA, tag: 'x', organizationId: orgA } },
        { method: 'POST', path: MEMBER_TAG_UNASSIGN_PATH, data: { memberId: memberA, tag: 'x', organizationId: orgA } },
        { method: 'POST', path: TASK_TAG_ASSIGNMENTS_PATH, data: { taskId: taskA, tagIds: [timeTagA], organizationId: orgA } },
        { method: 'DELETE', path: TASK_TAG_ASSIGNMENTS_PATH, data: { taskId: taskA, tagIds: [timeTagA], organizationId: orgA } },
        { method: 'POST', path: ENTRY_TAG_ASSIGNMENTS_PATH, data: { timeEntryId: entryA, tagIds: [timeTagA], organizationId: orgA } },
        { method: 'DELETE', path: ENTRY_TAG_ASSIGNMENTS_PATH, data: { timeEntryId: entryA, tagIds: [timeTagA], organizationId: orgA } },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: attempt.data,
        })
        expect(res.status(), `${attempt.method} ${attempt.path} body organizationId mismatch must be 403`).toBe(403)
      }

      // 5. Explicit om_selected_org=__all__ is rejected with 400 organization_scope_required on all write routes.
      for (const attempt of [
        { method: 'POST', path: LEAVE_ACCEPT_PATH, data: { id: leaveAcceptA } },
        { method: 'POST', path: LEAVE_REJECT_PATH, data: { id: leaveRejectA } },
        { method: 'POST', path: SELF_MEMBER_PATH, data: { displayName: `QA AllOrgs ${stamp}` } },
        { method: 'POST', path: MEMBER_TAG_ASSIGN_PATH, data: { memberId: memberA, tag: 'all-orgs' } },
        { method: 'POST', path: MEMBER_TAG_UNASSIGN_PATH, data: { memberId: memberA, tag: 'all-orgs' } },
        { method: 'POST', path: TASK_TAG_ASSIGNMENTS_PATH, data: { taskId: taskA, tagIds: [timeTagA] } },
        { method: 'DELETE', path: TASK_TAG_ASSIGNMENTS_PATH, data: { taskId: taskA, tagIds: [timeTagA] } },
        { method: 'POST', path: ENTRY_TAG_ASSIGNMENTS_PATH, data: { timeEntryId: entryA, tagIds: [timeTagA] } },
        { method: 'DELETE', path: ENTRY_TAG_ASSIGNMENTS_PATH, data: { timeEntryId: entryA, tagIds: [timeTagA] } },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: attempt.data,
        })
        expect(res.status(), `${attempt.method} ${attempt.path} under __all__ must be 400`).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_scope_required')
      }

      // 6. No om_selected_org cookie with userOrgBOnly (home orgA unauthorized, staff features only in orgB)
      //    must NEVER fall back to raw auth.orgId (orgA).
      await withCredentialIsolatedRequest(async (isolated) => {
        const noCookieAccept = await apiRequest(isolated, 'POST', LEAVE_ACCEPT_PATH, {
          token: userOrgBOnly.token,
          data: { id: leaveAcceptA },
        })
        expect(
          [400, 403].includes(noCookieAccept.status()),
          `POST ${LEAVE_ACCEPT_PATH} without selected org must refuse (400/403), got ${noCookieAccept.status()}`,
        ).toBe(true)

        const noCookieAssignTag = await apiRequest(isolated, 'POST', MEMBER_TAG_ASSIGN_PATH, {
          token: userOrgBOnly.token,
          data: { memberId: memberA, tag: 'no-cookie-denied' },
        })
        expect(
          [400, 403].includes(noCookieAssignTag.status()),
          `POST ${MEMBER_TAG_ASSIGN_PATH} without selected org must refuse (400/403), got ${noCookieAssignTag.status()}`,
        ).toBe(true)
      })
      expect(await readLeaveRequestStatus(request, superadminToken, orgA, leaveAcceptA)).toBe('pending')
      expect(await readMemberTags(request, superadminToken, orgA, memberA)).toEqual([])

      // 7. Empty organization scope user is denied with 403.
      await withCredentialIsolatedRequest(async (isolated) => {
        const emptyGetSelf = await apiRequest(isolated, 'GET', SELF_MEMBER_PATH, { token: userEmptyScope.token })
        expect(emptyGetSelf.status(), 'empty scope GET self must be 403').toBe(403)
        const emptyAccept = await apiRequest(isolated, 'POST', LEAVE_ACCEPT_PATH, {
          token: userEmptyScope.token,
          data: { id: leaveAcceptA },
        })
        expect(emptyAccept.status(), 'empty scope POST accept must be 403').toBe(403)
      })

      // 8. Out-of-scope orgC for userOrgBOnly fails closed (403 or 422), and stale/non-existent org
      //    selection returns 422 organization_selection_invalid — clearing om_selected_org cookie on
      //    GET only, never on POST/DELETE.
      const outOfScopeAccept = await apiRequestWithSelectedOrg(request, 'POST', LEAVE_ACCEPT_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgC,
        data: { id: leaveAcceptA },
      })
      expect([403, 422]).toContain(outOfScopeAccept.status())

      const staleOrgId = randomUUID()
      const staleGetSelf = await apiRequestWithSelectedOrg(request, 'GET', SELF_MEMBER_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleGetSelf.status(), 'stale org GET self must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleGetSelf))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleGetSelf), 'stale GET self must clear om_selected_org cookie').toBe(true)

      for (const attempt of [
        { method: 'POST', path: LEAVE_ACCEPT_PATH, data: { id: leaveAcceptA } },
        { method: 'POST', path: SELF_MEMBER_PATH, data: { displayName: `QA Stale ${stamp}` } },
        { method: 'POST', path: MEMBER_TAG_ASSIGN_PATH, data: { memberId: memberA, tag: 'stale' } },
        { method: 'POST', path: TASK_TAG_ASSIGNMENTS_PATH, data: { taskId: taskA, tagIds: [timeTagA] } },
        { method: 'POST', path: ENTRY_TAG_ASSIGNMENTS_PATH, data: { timeEntryId: entryA, tagIds: [timeTagA] } },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
          data: attempt.data,
        })
        expect(res.status(), `stale org ${attempt.method} ${attempt.path} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(
          hasExpiredSelectedOrgCookie(res),
          `stale ${attempt.method} ${attempt.path} must NOT clear om_selected_org cookie`,
        ).toBe(false)
      }

      // 9. Unauthenticated requests return 401 (isolated context with empty cookie jar).
      await withCredentialIsolatedRequest(async (isolated) => {
        const unauthRes = await isolated.fetch(LEAVE_ACCEPT_PATH, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          data: { id: leaveAcceptA },
        })
        expect(unauthRes.status()).toBe(401)
      })
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
