import { randomBytes, randomUUID } from 'node:crypto'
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
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import {
  buildInspectorUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'staff', 'workflows', 'sales', 'customers'],
}

const LEAVE_PATH = '/api/staff/leave-requests'
const MEMBERS_PATH = '/api/staff/team-members'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const ASSIGNABLE_PATH = '/api/staff/team-members/assignable'
const TASKS_PATH = '/api/workflows/tasks'
const HISTORY_PATH = '/api/sales/document-history'

function orgCookie(organizationId: string): Record<string, string> {
  return { Cookie: `om_selected_org=${organizationId}` }
}

async function createOrgScopedEntity(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  path: string,
  data: Record<string, unknown>,
  idKeys: string[] = ['id'],
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, {
    token,
    headers: orgCookie(organizationId),
    data,
    retryTransport: false,
  })
  const text = await response.text()
  expect(response.ok(), `POST ${path} in org ${organizationId} failed: ${response.status()} ${text.slice(0, 400)}`).toBeTruthy()
  const parsed = JSON.parse(text) as Record<string, unknown>
  const nested = parsed.data as Record<string, unknown> | undefined
  const nestedInstance = nested?.instance as Record<string, unknown> | undefined
  for (const key of idKeys) {
    if (typeof parsed[key] === 'string' && (parsed[key] as string).length > 0) {
      return parsed[key] as string
    }
    if (nested && typeof nested[key] === 'string' && (nested[key] as string).length > 0) {
      return nested[key] as string
    }
    if (nestedInstance && typeof nestedInstance[key] === 'string' && (nestedInstance[key] as string).length > 0) {
      return nestedInstance[key] as string
    }
  }
  throw new Error(`No id (${idKeys.join(', ')}) in POST ${path} response: ${text.slice(0, 300)}`)
}

test.describe('TC-STAFF-13913: All organizations selection does not widen org-limited permissions', () => {
  test('permission held only in org B cannot read or modify org A under om_selected_org=__all__, plus controls', async ({ request }) => {
    test.setTimeout(180_000)

    const stamp = randomUUID().slice(0, 8)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId: orgA } = getTokenContext(adminToken)

    let orgB: string | null = null
    const roleIds: string[] = []
    const userIds: string[] = []
    const memberEntries: Array<{ id: string; orgId: string }> = []
    const leaveEntries: Array<{ id: string; orgId: string }> = []
    const projectEntries: Array<{ id: string; orgId: string }> = []
    const companyEntries: Array<{ id: string; orgId: string }> = []
    const orderEntries: Array<{ id: string; orgId: string }> = []
    const workflowInstances: Array<{ id: string; orgId: string }> = []
    const workflowDefinitions: Array<{ id: string; orgId: string }> = []

    try {
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-13913 Org B ${stamp}`,
        tenantId,
      })

      // Roles:
      // 1) Unrestricted base role (no privileged manage/view_all features)
      // 2) Limited org-B role with privileged features only for orgB
      const unrestrictedRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `TC-13913 unrestricted ${stamp}`,
      })
      roleIds.push(unrestrictedRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrestrictedRoleId,
        features: [
          'workflows.tasks.view',
          'staff.timesheets.projects.view',
          'customers.roles.view',
        ],
        organizations: null,
      })

      const limitedRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `TC-13913 orgB-limited ${stamp}`,
      })
      roleIds.push(limitedRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: limitedRoleId,
        features: [
          'staff.leave_requests.manage',
          'workflows.tasks.view_all',
          'staff.timesheets.projects.manage',
          'sales.orders.view',
          'customers.roles.manage',
        ],
        organizations: [orgB],
      })

      const makeUser = async (label: string, homeOrgId: string, roles: string[]) => {
        const email = `tc-13913-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(16).toString('hex')}`
        const id = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles,
        })
        userIds.push(id)
        const token = await withCredentialIsolatedRequest((loginCtx) => getAuthToken(loginCtx, email, password))
        return { id, email, password, token }
      }

      const dualUser = await makeUser('dual', orgB, [unrestrictedRoleId, limitedRoleId])
      const limitedOnlyUser = await makeUser('limited', orgB, [limitedRoleId])
      const unrestrictedOnlyUser = await makeUser('unrestricted', orgB, [unrestrictedRoleId])

      // Linked employee users in orgA and orgB (for leave requests and assignable staff)
      const staffUserA = await makeUser('staff-a', orgA, [unrestrictedRoleId])
      const staffUserB = await makeUser('staff-b', orgB, [unrestrictedRoleId])

      const memberA = await createOrgScopedEntity(request, superadminToken, orgA, MEMBERS_PATH, {
        displayName: `TC-13913 Member A ${stamp}`,
        userId: staffUserA.id,
        organizationId: orgA,
      })
      memberEntries.push({ id: memberA, orgId: orgA })

      const memberB = await createOrgScopedEntity(request, superadminToken, orgB, MEMBERS_PATH, {
        displayName: `TC-13913 Member B ${stamp}`,
        userId: staffUserB.id,
        organizationId: orgB,
      })
      memberEntries.push({ id: memberB, orgId: orgB })

      const leaveA = await createOrgScopedEntity(request, superadminToken, orgA, LEAVE_PATH, {
        organizationId: orgA,
        memberId: memberA,
        startDate: '2028-06-10',
        endDate: '2028-06-12',
        timezone: 'UTC',
        unavailabilityReasonValue: 'Confidential medical A',
        note: `Secret note A ${stamp}`,
      })
      leaveEntries.push({ id: leaveA, orgId: orgA })

      const leaveB = await createOrgScopedEntity(request, superadminToken, orgB, LEAVE_PATH, {
        organizationId: orgB,
        memberId: memberB,
        startDate: '2028-06-14',
        endDate: '2028-06-15',
        timezone: 'UTC',
        unavailabilityReasonValue: 'Vacation B',
        note: `Note B ${stamp}`,
      })
      leaveEntries.push({ id: leaveB, orgId: orgB })

      // Time projects in orgA and orgB
      const companyA = await withCredentialIsolatedRequest(async (ctx) => {
        const res = await apiRequest(ctx, 'POST', '/api/customers/companies', {
          token: superadminToken,
          headers: orgCookie(orgA),
          data: { displayName: `TC-13913 Co A ${stamp}`, organizationId: orgA },
        })
        expect(res.ok()).toBeTruthy()
        return expectId((await readJsonSafe<{ id?: string; entityId?: string }>(res))?.id ?? (await readJsonSafe<{ entityId?: string }>(res))?.entityId, 'companyA')
      }).catch(async () => createCompanyFixture(request, adminToken, `TC-13913 Co A ${stamp}`))
      companyEntries.push({ id: companyA, orgId: orgA })

      const companyB = await createOrgScopedEntity(request, superadminToken, orgB, '/api/customers/companies', {
        displayName: `TC-13913 Co B ${stamp}`,
        organizationId: orgB,
      }, ['id', 'entityId'])
      companyEntries.push({ id: companyB, orgId: orgB })

      const projectA = await createOrgScopedEntity(request, superadminToken, orgA, PROJECTS_PATH, {
        name: `TC-13913 Project A ${stamp}`,
        code: `P13913A-${stamp}`,
        customerId: companyA,
        projectType: 'internal',
        status: 'active',
        organizationId: orgA,
      })
      projectEntries.push({ id: projectA, orgId: orgA })

      const projectB = await createOrgScopedEntity(request, superadminToken, orgB, PROJECTS_PATH, {
        name: `TC-13913 Project B ${stamp}`,
        code: `P13913B-${stamp}`,
        customerId: companyB,
        projectType: 'internal',
        status: 'active',
        organizationId: orgB,
      })
      projectEntries.push({ id: projectB, orgId: orgB })

      // Sales orders in orgA and orgB
      const orderPayload = (orgId: string, label: string) => ({
        currencyCode: 'USD',
        organizationId: orgId,
        lines: [
          {
            currencyCode: 'USD',
            quantity: 1,
            name: `TC-13913 line ${label} ${stamp}`,
            unitPriceNet: 0,
            unitPriceGross: 0,
          },
        ],
      })
      const orderA = await createOrgScopedEntity(request, superadminToken, orgA, '/api/sales/orders', orderPayload(orgA, 'A'), ['id', 'orderId'])
      orderEntries.push({ id: orderA, orgId: orgA })
      const orderB = await createOrgScopedEntity(request, superadminToken, orgB, '/api/sales/orders', orderPayload(orgB, 'B'), ['id', 'orderId'])
      orderEntries.push({ id: orderB, orgId: orgB })

      // Workflow user tasks in orgA and orgB (assigned to another user, so only view_all can see them)
      const createTaskInOrg = async (orgId: string, assigneeId: string, suffix: string) => {
        const defPayload = buildInspectorUserTaskDefinitionPayload(Date.now(), {
          suffix: `-13913-${suffix}-${stamp}`,
          userTaskConfig: { assignedTo: assigneeId, assignedToRoles: [] },
        })
        const defId = await createOrgScopedEntity(
          request,
          superadminToken,
          orgId,
          '/api/workflows/definitions',
          defPayload as unknown as Record<string, unknown>,
          ['id'],
        )
        workflowDefinitions.push({ id: defId, orgId })
        const instanceId = await createOrgScopedEntity(
          request,
          superadminToken,
          orgId,
          '/api/workflows/instances',
          { workflowId: defPayload.workflowId, initialContext: { tag: suffix } },
          ['id'],
        )
        workflowInstances.push({ id: instanceId, orgId })
        const task = await withCredentialIsolatedRequest(async (ctx) => {
          const deadline = Date.now() + 10_000
          for (;;) {
            const res = await apiRequest(ctx, 'GET', `${TASKS_PATH}?workflowInstanceId=${encodeURIComponent(instanceId)}&limit=5`, {
              token: superadminToken,
              headers: orgCookie(orgId),
            })
            expect(res.ok()).toBeTruthy()
            const body = await readJsonSafe<{ data?: Array<{ id?: string }> }>(res)
            const found = body?.data?.[0] ?? null
            if (found?.id) return found
            if (Date.now() >= deadline) return null
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
        })
        expect(task?.id, `user task created in org ${suffix}`).toBeTruthy()
        return task!.id!
      }

      const taskA = await createTaskInOrg(orgA, staffUserA.id, 'a')
      const taskB = await createTaskInOrg(orgB, staffUserB.id, 'b')

      // --- Main attack checks: dualUser with om_selected_org=__all__ ---
      await withCredentialIsolatedRequest(async (ctx) => {
        const allOrgsHeaders = orgCookie('__all__')

        // Step 1: GET /api/staff/leave-requests must return B, never A
        const leaveList = await apiRequest(ctx, 'GET', `${LEAVE_PATH}?ids=${encodeURIComponent(`${leaveA},${leaveB}`)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(leaveList.status()).toBe(200)
        const leaveItems = (await readJsonSafe<{ items?: Array<{ id: string }> }>(leaveList))?.items ?? []
        expect(leaveItems.map((item) => item.id)).toEqual([leaveB])

        // Step 2a: POST /api/staff/leave-requests targeting org A must be forbidden under __all__ AND under om_selected_org=orgB
        const postAAll = await apiRequest(ctx, 'POST', LEAVE_PATH, {
          token: dualUser.token,
          headers: allOrgsHeaders,
          data: {
            organizationId: orgA,
            memberId: memberA,
            startDate: '2028-07-01',
            endDate: '2028-07-02',
            timezone: 'UTC',
            note: 'Tampered POST all-orgs',
          },
        })
        expect(postAAll.status(), 'POST leave request targeting org A under All organizations must be forbidden').toBe(403)

        const postAFromOrgB = await apiRequest(ctx, 'POST', LEAVE_PATH, {
          token: dualUser.token,
          headers: orgCookie(orgB!),
          data: {
            organizationId: orgA,
            memberId: memberA,
            startDate: '2028-07-01',
            endDate: '2028-07-02',
            timezone: 'UTC',
            note: 'Tampered POST orgB-cookie orgA-body',
          },
        })
        expect(postAFromOrgB.status(), 'POST leave request with orgB cookie and orgA body must be forbidden').toBe(403)

        // Step 2: PUT /api/staff/leave-requests on A -> 403; on B -> 200
        const putA = await apiRequest(ctx, 'PUT', LEAVE_PATH, {
          token: dualUser.token,
          headers: allOrgsHeaders,
          data: { id: leaveA, startDate: '2028-06-11', endDate: '2028-06-13', note: 'Tampered A' },
        })
        expect(putA.status(), 'PUT leave request in org A must be forbidden under All organizations').toBe(403)

        const putB = await apiRequest(ctx, 'PUT', LEAVE_PATH, {
          token: dualUser.token,
          headers: allOrgsHeaders,
          data: { id: leaveB, note: `Updated B ${stamp}` },
        })
        expect(putB.status(), 'PUT leave request in org B must succeed under All organizations').toBe(200)

        // Step 3: DELETE /api/staff/leave-requests on A -> 403; on B -> 200
        const delA = await apiRequest(ctx, 'DELETE', `${LEAVE_PATH}?id=${encodeURIComponent(leaveA)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(delA.status(), 'DELETE leave request in org A must be forbidden under All organizations').toBe(403)

        const delB = await apiRequest(ctx, 'DELETE', `${LEAVE_PATH}?id=${encodeURIComponent(leaveB)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(delB.status(), 'DELETE leave request in org B must succeed under All organizations').toBe(200)

        // Step 4a: Workflows tasks list & detail
        const tasksList = await apiRequest(ctx, 'GET', `${TASKS_PATH}?limit=100`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(tasksList.status()).toBe(200)
        const taskIds = ((await readJsonSafe<{ data?: Array<{ id: string }> }>(tasksList))?.data ?? []).map((row) => row.id)
        expect(taskIds).toContain(taskB)
        expect(taskIds).not.toContain(taskA)

        const taskADetail = await apiRequest(ctx, 'GET', `${TASKS_PATH}/${encodeURIComponent(taskA)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(taskADetail.status(), 'GET workflow task detail in org A must return 404').toBe(404)

        const taskBDetail = await apiRequest(ctx, 'GET', `${TASKS_PATH}/${encodeURIComponent(taskB)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(taskBDetail.status(), 'GET workflow task detail in org B must return 200').toBe(200)

        const workInboxRes = await apiRequest(ctx, 'GET', '/api/workflows/work-inbox?limit=100', {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(workInboxRes.status()).toBe(200)
        const workInboxIds = ((await readJsonSafe<{ data?: Array<{ id: string }> }>(workInboxRes))?.data ?? []).map((row) => row.id)
        expect(workInboxIds).toContain(taskB)
        expect(workInboxIds).not.toContain(taskA)

        // Step 4b: Time projects
        const projectARes = await apiRequest(ctx, 'GET', `${PROJECTS_PATH}?ids=${encodeURIComponent(projectA)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(projectARes.status(), 'GET time project of org A must return 404 no_project_access').toBe(404)
        expect(await readJsonSafe<{ reason?: string }>(projectARes)).toMatchObject({ reason: 'no_project_access' })

        const projectBRes = await apiRequest(ctx, 'GET', `${PROJECTS_PATH}?ids=${encodeURIComponent(projectB)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(projectBRes.status(), 'GET time project of org B must return 200').toBe(200)
        const projectBItems = (await readJsonSafe<{ items?: Array<{ id: string }> }>(projectBRes))?.items ?? []
        expect(projectBItems.map((item) => item.id)).toEqual([projectB])

        // Step 4c: Sales document history
        const historyARes = await apiRequest(ctx, 'GET', `${HISTORY_PATH}?kind=order&id=${encodeURIComponent(orderA)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(historyARes.status(), 'GET sales document-history for org A order must return 404').toBe(404)

        const historyBRes = await apiRequest(ctx, 'GET', `${HISTORY_PATH}?kind=order&id=${encodeURIComponent(orderB)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(historyBRes.status(), 'GET sales document-history for org B order must return 200').toBe(200)

        // Step 4d: Assignable staff team members
        const assignableRes = await apiRequest(ctx, 'GET', `${ASSIGNABLE_PATH}?pageSize=100&search=${encodeURIComponent(stamp)}`, {
          token: dualUser.token,
          headers: allOrgsHeaders,
        })
        expect(assignableRes.status()).toBe(200)
        const assignableMemberIds = ((await readJsonSafe<{ items?: Array<{ teamMemberId: string }> }>(assignableRes))?.items ?? [])
          .map((item) => item.teamMemberId)
        expect(assignableMemberIds).toContain(memberB)
        expect(assignableMemberIds).not.toContain(memberA)

        // --- Controls ---
        // Control 1: dualUser with orgA selected -> no row, 403, 403
        const orgAHeaders = orgCookie(orgA)
        const ctrl1Get = await apiRequest(ctx, 'GET', `${LEAVE_PATH}?ids=${encodeURIComponent(leaveA)}`, {
          token: dualUser.token,
          headers: orgAHeaders,
        })
        expect(ctrl1Get.status()).toBe(200)
        expect((await readJsonSafe<{ items?: unknown[] }>(ctrl1Get))?.items ?? []).toEqual([])
        const ctrl1Put = await apiRequest(ctx, 'PUT', LEAVE_PATH, {
          token: dualUser.token,
          headers: orgAHeaders,
          data: { id: leaveA, note: 'Ctrl1' },
        })
        expect(ctrl1Put.status()).toBe(403)
        const ctrl1Del = await apiRequest(ctx, 'DELETE', `${LEAVE_PATH}?id=${encodeURIComponent(leaveA)}`, {
          token: dualUser.token,
          headers: orgAHeaders,
        })
        expect(ctrl1Del.status()).toBe(403)

        // Control 2: limitedOnlyUser with __all__ -> no row, denied on PUT and DELETE
        const ctrl2Get = await apiRequest(ctx, 'GET', `${LEAVE_PATH}?ids=${encodeURIComponent(leaveA)}`, {
          token: limitedOnlyUser.token,
          headers: allOrgsHeaders,
        })
        expect(ctrl2Get.status()).toBe(200)
        expect((await readJsonSafe<{ items?: unknown[] }>(ctrl2Get))?.items ?? []).toEqual([])
        const ctrl2Put = await apiRequest(ctx, 'PUT', LEAVE_PATH, {
          token: limitedOnlyUser.token,
          headers: allOrgsHeaders,
          data: { id: leaveA, note: 'Ctrl2' },
        })
        expect([403, 404]).toContain(ctrl2Put.status())
        const ctrl2Del = await apiRequest(ctx, 'DELETE', `${LEAVE_PATH}?id=${encodeURIComponent(leaveA)}`, {
          token: limitedOnlyUser.token,
          headers: allOrgsHeaders,
        })
        expect([403, 404]).toContain(ctrl2Del.status())

        // Control 3: unrestrictedOnlyUser with __all__ -> no row, 403, 403
        const ctrl3Get = await apiRequest(ctx, 'GET', `${LEAVE_PATH}?ids=${encodeURIComponent(leaveA)}`, {
          token: unrestrictedOnlyUser.token,
          headers: allOrgsHeaders,
        })
        expect(ctrl3Get.status()).toBe(200)
        expect((await readJsonSafe<{ items?: unknown[] }>(ctrl3Get))?.items ?? []).toEqual([])
        const ctrl3Put = await apiRequest(ctx, 'PUT', LEAVE_PATH, {
          token: unrestrictedOnlyUser.token,
          headers: allOrgsHeaders,
          data: { id: leaveA, note: 'Ctrl3' },
        })
        expect(ctrl3Put.status()).toBe(403)
        const ctrl3Del = await apiRequest(ctx, 'DELETE', `${LEAVE_PATH}?id=${encodeURIComponent(leaveA)}`, {
          token: unrestrictedOnlyUser.token,
          headers: allOrgsHeaders,
        })
        expect(ctrl3Del.status()).toBe(403)
      })

      // Verify leaveA is still intact and untouched
      const verifiedItems = await withCredentialIsolatedRequest(async (ctx) => {
        const res = await apiRequest(ctx, 'GET', `${LEAVE_PATH}?ids=${encodeURIComponent(leaveA)}`, {
          token: superadminToken,
          headers: orgCookie(orgA),
        })
        expect(res.status()).toBe(200)
        return (await readJsonSafe<{ items?: Array<{ id: string; note?: string | null }> }>(res))?.items ?? []
      })
      expect(verifiedItems).toHaveLength(1)
      expect(verifiedItems[0]?.note).toBe(`Secret note A ${stamp}`)
    } finally {
      for (const entry of leaveEntries) {
        await apiRequest(request, 'DELETE', `${LEAVE_PATH}?id=${encodeURIComponent(entry.id)}`, {
          token: superadminToken,
          headers: orgCookie(entry.orgId),
        }).catch(() => undefined)
      }
      for (const entry of workflowInstances) {
        await withCredentialIsolatedRequest((ctx) =>
          apiRequest(ctx, 'POST', `/api/workflows/instances/${encodeURIComponent(entry.id)}/cancel`, {
            token: superadminToken,
            headers: orgCookie(entry.orgId),
            data: { reason: 'QA cleanup' },
          }),
        ).catch(() => cancelWorkflowInstanceIfExists(request, superadminToken, entry.id))
      }
      for (const entry of workflowDefinitions) {
        await withCredentialIsolatedRequest((ctx) =>
          apiRequest(ctx, 'DELETE', `/api/workflows/definitions/${encodeURIComponent(entry.id)}`, {
            token: superadminToken,
            headers: orgCookie(entry.orgId),
          }),
        ).catch(() => deleteWorkflowDefinitionIfExists(request, superadminToken, entry.id))
      }
      for (const entry of projectEntries) {
        await apiRequest(request, 'DELETE', `${PROJECTS_PATH}?id=${encodeURIComponent(entry.id)}`, {
          token: superadminToken,
          headers: orgCookie(entry.orgId),
        }).catch(() => deleteStaffEntityIfExists(request, superadminToken, PROJECTS_PATH, entry.id))
      }
      for (const entry of orderEntries) {
        await apiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(entry.id)}`, {
          token: superadminToken,
          headers: orgCookie(entry.orgId),
        }).catch(() => deleteSalesEntityIfExists(request, superadminToken, '/api/sales/orders', entry.id))
      }
      for (const entry of companyEntries) {
        await apiRequest(request, 'DELETE', `/api/customers/companies?id=${encodeURIComponent(entry.id)}`, {
          token: superadminToken,
          headers: orgCookie(entry.orgId),
        }).catch(() => deleteEntityIfExists(request, superadminToken, '/api/customers/companies', entry.id))
      }
      for (const entry of memberEntries) {
        await apiRequest(request, 'DELETE', `${MEMBERS_PATH}?id=${encodeURIComponent(entry.id)}`, {
          token: superadminToken,
          headers: orgCookie(entry.orgId),
        }).catch(() => deleteStaffEntityIfExists(request, superadminToken, MEMBERS_PATH, entry.id))
      }
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
    }
  })
})
