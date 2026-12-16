import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  buildInspectorUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'workflows', 'directory', 'auth'] }

/**
 * TC-CRM-12644: the customer task lists merge legacy todo links and canonical task interactions
 * with a correct total for an organization-limited actor (PR #12644, compatibility mode).
 *
 * Fixtures in the actor's organization: one person with five live task interactions (plus one
 * deleted), two adapter todos created through `POST /api/customers/todos`, and one workflow user
 * task linked as a legacy todo link. A person with a task in a sibling organization the actor
 * cannot see completes the set.
 *
 * `/api/customers/interactions/tasks` lists every task interaction plus legacy links (8);
 * `/api/customers/todos` lists only adapter todos plus legacy links (3). The actor is a non-superadmin whose role is limited
 * to its home organization.
 */

type TaskRow = { id: string; todoId: string; todoSource: string; customer?: { id?: string | null } | null }
type TaskListResponse = { items?: TaskRow[]; total?: number; totalPages?: number }


async function readList(request: APIRequestContext, token: string, path: string) {
  const response = await apiRequest(request, 'GET', path, { token })
  expect(response.ok(), `GET ${path} returned ${response.status()}`).toBeTruthy()
  return (await readJsonSafe<TaskListResponse>(response)) ?? {}
}

test.describe('TC-CRM-12644: task lists return legacy + canonical tasks with the real total for an org-limited user', () => {
  test.describe.configure({ timeout: 120_000 })

  test('paged totals agree, every visible task appears once, and the sibling organization stays hidden', async ({ request }) => {
    const stamp = Date.now()
    const adminToken = await getAuthToken(request, 'admin')
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    let actor: ScopedActor | null = null
    let personId: string | null = null
    let otherOrgId: string | null = null
    let otherPersonId: string | null = null
    let otherTaskId: string | null = null
    let definitionId: string | null = null
    let instanceId: string | null = null
    const taskIds: string[] = []

    try {
      const personResponse = await apiRequest(request, 'POST', '/api/customers/people', {
        token: adminToken,
        data: { firstName: 'Tasks', lastName: `TC-CRM-12644-${stamp}`, displayName: `QA TC-CRM-12644 ${stamp}` },
      })
      expect(personResponse.ok(), `POST /api/customers/people returned ${personResponse.status()}`).toBeTruthy()
      const person = await readJsonSafe<{ id?: string; entityId?: string }>(personResponse)
      personId = expectId(person?.id ?? person?.entityId, 'person id')

      for (let index = 0; index < 6; index += 1) {
        const taskResponse = await apiRequest(request, 'POST', '/api/customers/interactions', {
          token: adminToken,
          data: { entityId: personId, interactionType: 'task', title: `QA TC-CRM-12644 task ${index} ${stamp}`, status: 'planned' },
        })
        expect(taskResponse.ok(), `POST /api/customers/interactions returned ${taskResponse.status()}`).toBeTruthy()
        taskIds.push(expectId((await readJsonSafe<{ id?: string }>(taskResponse))?.id, 'task id'))
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/customers/interactions', taskIds[5])
      const liveTaskIds = taskIds.slice(0, 5)
      const adapterTodoIds: string[] = []
      for (let index = 0; index < 2; index += 1) {
        const todoResponse = await apiRequest(request, 'POST', '/api/customers/todos', {
          token: adminToken,
          data: { entityId: personId, title: `QA TC-CRM-12644 adapter todo ${index} ${stamp}` },
        })
        expect(todoResponse.status(), 'POST /api/customers/todos').toBe(201)
        const todoId = expectId((await readJsonSafe<{ todoId?: string }>(todoResponse))?.todoId, 'adapter todo id')
        adapterTodoIds.push(todoId)
        taskIds.push(todoId)
      }

      otherOrgId = await createOrganizationFixture(request, superToken, { name: `QA TC-CRM-12644 other ${stamp}`, tenantId })
      const otherPersonResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: superToken,
        selectedOrgId: otherOrgId,
        data: { firstName: 'Hidden', lastName: `TC-CRM-12644-${stamp}`, displayName: `QA TC-CRM-12644 hidden ${stamp}` },
      })
      expect(otherPersonResponse.status(), 'create person in sibling organization').toBe(201)
      const otherPerson = await readJsonSafe<{ id?: string; entityId?: string }>(otherPersonResponse)
      otherPersonId = expectId(otherPerson?.id ?? otherPerson?.entityId, 'other person id')
      const otherTaskResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/interactions', {
        token: superToken,
        selectedOrgId: otherOrgId,
        data: { entityId: otherPersonId, interactionType: 'task', title: `QA TC-CRM-12644 hidden task ${stamp}`, status: 'planned' },
      })
      expect(otherTaskResponse.ok(), 'create task in sibling organization').toBeTruthy()
      otherTaskId = expectId((await readJsonSafe<{ id?: string }>(otherTaskResponse))?.id, 'other task id')

      const definition = buildInspectorUserTaskDefinitionPayload(stamp, {
        suffix: '-crm12644',
        postTaskTrigger: 'manual',
        userTaskConfig: {
          assignedToRoles: ['admin'],
          entityBindings: [{ entityType: 'customers:person', idPath: 'context.customerId' }],
          formSchema: { properties: { outcome: { type: 'string' } } },
        },
      })
      definitionId = await createWorkflowDefinitionFixture(request, adminToken, definition)
      instanceId = await startWorkflowInstanceFixture(request, adminToken, {
        workflowId: definition.workflowId,
        initialContext: { customerId: personId },
      })
      const scopedTasksUrl = `/api/customers/interactions/tasks?entityId=${personId}&page=1&pageSize=100`
      await expect
        .poll(async () => {
          const body = await readList(request, adminToken, scopedTasksUrl)
          return (body.items ?? []).filter((item) => item.todoSource === 'workflows:user_task').length
        }, { message: 'the workflow task should be linked to the person as a legacy todo', timeout: 15_000 })
        .toBe(1)

      actor = await createMinimalRoleUser(request, {
        label: 'crm-12644-tasks',
        features: ['customers.*'],
      })
      const actorToken = actor.token

      const routeExpectations = [
        {
          route: '/api/customers/interactions/tasks',
          total: 8,
          pageSize: 3,
          pageSizes: [3, 3, 2],
          canonicalTodoIds: [...liveTaskIds, ...adapterTodoIds],
        },
        {
          route: '/api/customers/todos',
          total: 3,
          pageSize: 2,
          pageSizes: [2, 1],
          canonicalTodoIds: [...adapterTodoIds],
        },
      ]

      for (const expected of routeExpectations) {
        const { route } = expected
        const pages: TaskListResponse[] = []
        for (let page = 1; page <= expected.pageSizes.length; page += 1) {
          pages.push(await readList(request, actorToken, `${route}?entityId=${personId}&page=${page}&pageSize=${expected.pageSize}`))
        }
        expect(pages.map((page) => page.total), `${route} total is stable across pages`).toEqual(
          expected.pageSizes.map(() => expected.total),
        )
        expect(pages.map((page) => page.totalPages)).toEqual(expected.pageSizes.map(() => expected.pageSizes.length))
        expect(pages.map((page) => page.items?.length ?? 0), `${route} page sizes`).toEqual(expected.pageSizes)
        const listed = pages.flatMap((page) => page.items ?? [])
        expect(new Set(listed.map((item) => item.id)).size, `${route} lists each task once`).toBe(expected.total)
        expect(listed.filter((item) => item.todoSource === 'workflows:user_task'), `${route} legacy workflow link`).toHaveLength(1)
        expect(
          listed.filter((item) => taskIds.includes(item.todoId)).map((item) => item.todoId).sort(),
          `${route} canonical tasks`,
        ).toEqual([...expected.canonicalTodoIds].sort())

        const hiddenScoped = await readList(request, actorToken, `${route}?entityId=${otherPersonId}&page=1&pageSize=10`)
        expect(hiddenScoped.total, `${route} hides the sibling organization person tasks`).toBe(0)
        expect(hiddenScoped.items ?? []).toHaveLength(0)

        const globalPages: TaskListResponse[] = []
        for (const page of [1, 2]) {
          globalPages.push(await readList(request, actorToken, `${route}?page=${page}&pageSize=2`))
        }
        expect(new Set(globalPages.map((page) => page.total)).size, `${route} global total is stable`).toBe(1)

        const globalFirst = await readList(request, actorToken, `${route}?page=1&pageSize=100`)
        const globalTodoIds = (globalFirst.items ?? []).map((item) => item.todoId)
        for (const todoId of expected.canonicalTodoIds) expect(globalTodoIds).toContain(todoId)
        expect(globalTodoIds).not.toContain(taskIds[5])
        expect(globalTodoIds).not.toContain(otherTaskId)
        expect((globalFirst.items ?? []).some((item) => item.customer?.id === otherPersonId)).toBe(false)
      }

      const superView = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/customers/interactions/tasks?entityId=${otherPersonId}&page=1&pageSize=10`,
        { token: superToken, selectedOrgId: otherOrgId },
      )
      expect(superView.ok()).toBeTruthy()
      expect(
        ((await readJsonSafe<TaskListResponse>(superView)) ?? {}).total,
        'the hidden task is visible inside its own organization',
      ).toBe(1)
    } finally {
      await actor?.cleanup()
      await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      for (const taskId of taskIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/customers/interactions', taskId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/customers/people', personId)
      if (otherOrgId) {
        if (otherTaskId) {
          await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/interactions?id=${encodeURIComponent(otherTaskId)}`, {
            token: superToken,
            selectedOrgId: otherOrgId,
          }).catch(() => undefined)
        }
        if (otherPersonId) {
          await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${encodeURIComponent(otherPersonId)}`, {
            token: superToken,
            selectedOrgId: otherOrgId,
          }).catch(() => undefined)
        }
      }
      await deleteOrganizationIfExists(request, superToken, otherOrgId)
    }
  })
})
