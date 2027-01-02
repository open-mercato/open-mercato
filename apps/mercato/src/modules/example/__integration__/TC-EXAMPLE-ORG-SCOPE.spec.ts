import { randomBytes, randomUUID } from 'node:crypto'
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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'example', 'progress', 'events'],
}

const TODOS_API = '/api/example/todos'
const BULK_COMPLETE_API = '/api/example/todos/bulk-complete'
const SUMMARY_API = '/api/example/todos/summary'
const TAGS_API = '/api/example/tags'
const ORGANIZATIONS_API = '/api/example/organizations'
const ASSIGNEES_API = '/api/example/assignees'
const QA_EVENTS_API = '/api/example/qa-events'

type Cleanup = {
  superadminToken: string | null
  todoRefs: Array<{ id: string; organizationId: string }>
  bulkKeys: string[]
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return {
    superadminToken: null,
    todoRefs: [],
    bulkKeys: [],
    userIds: [],
    roleIds: [],
    organizationIds: [],
  }
}

async function createUserWithRoles(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const email = `tc-example-org-scope-${input.label}-${stamp}@example.com`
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

async function createTodoInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  input: { title: string; label: string },
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', TODOS_API, {
    token,
    selectedOrgId: organizationId,
    data: {
      title: input.title,
      cf_priority: 1,
      cf_severity: 'low',
      cf_labels: [input.label],
    },
  })
  expect(response.status(), `create todo in ${organizationId} failed: ${await response.text()}`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(body?.id).toBeTruthy()
  return body!.id!
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  for (const key of cleanup.bulkKeys) {
    await withClient(async (client) => {
      await client.query('DELETE FROM example_todo_bulk_operations WHERE idempotency_key = $1', [key])
    }).catch(() => undefined)
  }
  if (cleanup.superadminToken) {
    for (const todo of cleanup.todoRefs.reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', TODOS_API, {
        token: cleanup.superadminToken,
        selectedOrgId: todo.organizationId,
        data: { id: todo.id },
      }).catch(() => undefined)
    }
  }
  for (const userId of cleanup.userIds.reverse()) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of cleanup.roleIds.reverse()) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const organizationId of cleanup.organizationIds.reverse()) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

/**
 * TC-EXAMPLE-ORG-SCOPE: Authorized organization scope enforcement across all 6 example API routes.
 *
 * Verifies:
 * 1. An actor with example.todos.* / example.view granted ONLY in Org B (home Org A) selecting Org B
 *    acts strictly in Org B and can never read or mutate home Org A across:
 *    - POST /api/example/todos/bulk-complete
 *    - GET  /api/example/todos/summary
 *    - GET  /api/example/tags
 *    - GET  /api/example/organizations
 *    - GET/POST /api/example/assignees
 *    - GET/DELETE /api/example/qa-events
 * 2. Selecting an unauthorized or nonexistent organization cookie fails closed with 422
 *    (`organization_selection_invalid`), clearing `om_selected_org` on GET and not on POST/DELETE.
 * 3. Explicitly empty organization scope (`organizations: []`) fails closed with 403 across all 6 routes.
 */
test.describe('TC-EXAMPLE-ORG-SCOPE: authorized organization scope across example API routes', () => {
  test.describe.configure({ mode: 'serial' })

  test('enforces authorized selected organization and fails closed on invalid or empty org scope', async ({
    request,
  }) => {
    test.slow()
    const cleanup = createCleanup()

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)

      const stamp = randomUUID().replaceAll('-', '').slice(0, 10)
      // Use two dedicated fixture organizations so parallel Playwright workers (e.g. TC-EXAMPLE-003
      // clearing qa-events in the default seeded org) can never race with our summary or qa-events assertions.
      const orgA = await createOrganizationFixture(request, superadminToken, {
        name: `TC-EXAMPLE-ORG-SCOPE Org A ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgA)

      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-EXAMPLE-ORG-SCOPE Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      const fixtureRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-example-fixtures-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(fixtureRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: fixtureRoleId,
        features: ['example.view', 'example.todos.view', 'example.todos.manage'],
        organizations: [orgA, orgB],
      })
      const { token: adminToken } = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'fixtures',
        homeOrganizationId: orgA,
        roleIds: [fixtureRoleId],
      })

      const orgALabel = `orga-secret-${stamp}`
      const orgBLabel = `orgb-allowed-${stamp}`
      const todoOrgA = await createTodoInOrg(request, adminToken, orgA, {
        title: `TC-EXAMPLE-ORG-SCOPE Home Org A 1 ${stamp}`,
        label: orgALabel,
      })
      cleanup.todoRefs.push({ id: todoOrgA, organizationId: orgA })

      const todoOrgASecond = await createTodoInOrg(request, adminToken, orgA, {
        title: `TC-EXAMPLE-ORG-SCOPE Home Org A 2 ${stamp}`,
        label: orgALabel,
      })
      cleanup.todoRefs.push({ id: todoOrgASecond, organizationId: orgA })

      const todoOrgB = await createTodoInOrg(request, adminToken, orgB, {
        title: `TC-EXAMPLE-ORG-SCOPE Selected Org B ${stamp}`,
        label: orgBLabel,
      })
      cleanup.todoRefs.push({ id: todoOrgB, organizationId: orgB })

      const orgBOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-example-orgb-only-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(orgBOnlyRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBOnlyRoleId,
        features: ['example.view', 'example.todos.view', 'example.todos.manage'],
        organizations: [orgB],
      })

      const emptyScopeRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-example-empty-org-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(emptyScopeRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['example.view', 'example.todos.view', 'example.todos.manage'],
        organizations: [],
      })

      const { token: orgBToken } = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'orgb',
        homeOrganizationId: orgA,
        roleIds: [orgBOnlyRoleId],
      })
      const { token: emptyScopeToken } = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'empty',
        homeOrganizationId: orgA,
        roleIds: [emptyScopeRoleId],
      })

      const nonexistentOrgId = randomUUID()

      // 1. POST /api/example/todos/bulk-complete: orgBUser selecting Org B must NOT touch Org A todo
      const crossOrgBulkKey = randomUUID()
      cleanup.bulkKeys.push(crossOrgBulkKey)
      const crossOrgBulkRes = await apiRequestWithSelectedOrg(request, 'POST', BULK_COMPLETE_API, {
        token: orgBToken,
        selectedOrgId: orgB,
        data: { ids: [todoOrgA], idempotencyKey: crossOrgBulkKey },
      })
      expect(crossOrgBulkRes.status()).toBe(404)

      const homeTodoAfterRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${TODOS_API}?ids=${encodeURIComponent(todoOrgA)}&page=1&pageSize=1`,
        { token: adminToken, selectedOrgId: orgA },
      )
      expect(homeTodoAfterRes.status()).toBe(200)
      const homeTodoAfter = (await readJsonSafe<{ items?: Array<{ is_done?: boolean }> }>(homeTodoAfterRes))?.items?.[0]
      expect(homeTodoAfter?.is_done).toBe(false)

      const validOrgBBulkKey = randomUUID()
      cleanup.bulkKeys.push(validOrgBBulkKey)
      const validOrgBBulkRes = await apiRequestWithSelectedOrg(request, 'POST', BULK_COMPLETE_API, {
        token: orgBToken,
        selectedOrgId: orgB,
        data: { ids: [todoOrgB], idempotencyKey: validOrgBBulkKey },
      })
      expect(validOrgBBulkRes.status()).toBe(202)

      // Rejected selection on POST bulk-complete -> 422 without Set-Cookie
      const rejectedBulkRes = await apiRequestWithSelectedOrg(request, 'POST', BULK_COMPLETE_API, {
        token: orgBToken,
        selectedOrgId: orgA,
        data: { ids: [todoOrgA], idempotencyKey: randomUUID() },
      })
      expect(rejectedBulkRes.status()).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(rejectedBulkRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(rejectedBulkRes.headers()['set-cookie']).toBeUndefined()

      // 2. GET /api/example/todos/summary: orgBUser selecting Org B reads Org B counts (1 todo), not Org A (>=2)
      const orgASummaryRes = await apiRequestWithSelectedOrg(request, 'GET', SUMMARY_API, {
        token: adminToken,
        selectedOrgId: orgA,
      })
      expect(orgASummaryRes.status()).toBe(200)
      const orgASummary = await readJsonSafe<{ total?: number }>(orgASummaryRes)
      expect(orgASummary?.total ?? 0).toBeGreaterThanOrEqual(2)

      const orgBSummaryRes = await apiRequestWithSelectedOrg(request, 'GET', SUMMARY_API, {
        token: orgBToken,
        selectedOrgId: orgB,
      })
      expect(orgBSummaryRes.status()).toBe(200)
      const orgBSummary = await readJsonSafe<{ total?: number }>(orgBSummaryRes)
      expect(orgBSummary?.total).toBe(1)

      const rejectedSummaryRes = await apiRequestWithSelectedOrg(request, 'GET', SUMMARY_API, {
        token: orgBToken,
        selectedOrgId: orgA,
      })
      expect(rejectedSummaryRes.status()).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(rejectedSummaryRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(rejectedSummaryRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      // 3. GET /api/example/tags: orgBUser selecting Org B sees Org B label, never Org A secret label
      const orgBTagsRes = await apiRequestWithSelectedOrg(request, 'GET', TAGS_API, {
        token: orgBToken,
        selectedOrgId: orgB,
      })
      expect(orgBTagsRes.status()).toBe(200)
      const orgBTagValues = ((await readJsonSafe<{ items?: Array<{ value: string }> }>(orgBTagsRes))?.items ?? [])
        .map((item) => item.value)
      expect(orgBTagValues).toContain(orgBLabel)
      expect(orgBTagValues).not.toContain(orgALabel)

      const rejectedTagsRes = await apiRequestWithSelectedOrg(request, 'GET', TAGS_API, {
        token: adminToken,
        selectedOrgId: nonexistentOrgId,
      })
      expect(rejectedTagsRes.status()).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(rejectedTagsRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(rejectedTagsRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      // 4. GET /api/example/organizations: orgBUser selecting Org B resolves only Org B, never Org A
      const orgsRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ORGANIZATIONS_API}?ids=${encodeURIComponent(`${orgA},${orgB}`)}`,
        {
          token: orgBToken,
          selectedOrgId: orgB,
        },
      )
      expect(orgsRes.status()).toBe(200)
      const orgItems = (await readJsonSafe<{ items?: Array<{ id: string }> }>(orgsRes))?.items ?? []
      expect(orgItems.map((item) => item.id)).toEqual([orgB])

      const rejectedOrgsRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ORGANIZATIONS_API}?ids=${encodeURIComponent(orgB)}`,
        {
          token: superadminToken,
          selectedOrgId: nonexistentOrgId,
        },
      )
      expect(rejectedOrgsRes.status()).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(rejectedOrgsRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(rejectedOrgsRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      // 5. GET & POST /api/example/assignees: scoped to selected Org B, rejects targeting home Org A
      const assigneesGetRes = await apiRequestWithSelectedOrg(request, 'GET', ASSIGNEES_API, {
        token: orgBToken,
        selectedOrgId: orgB,
      })
      expect(assigneesGetRes.status()).toBe(200)

      const rejectedAssigneesGetRes = await apiRequestWithSelectedOrg(request, 'GET', ASSIGNEES_API, {
        token: orgBToken,
        selectedOrgId: orgA,
      })
      expect(rejectedAssigneesGetRes.status()).toBe(422)
      expect(rejectedAssigneesGetRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const forbiddenAssigneeProbeRes = await apiRequestWithSelectedOrg(request, 'POST', ASSIGNEES_API, {
        token: orgBToken,
        selectedOrgId: orgB,
        data: {
          eventId: 'example.todo.updated',
          organizationId: orgA,
          payload: { probeId: `cross-org-probe-${stamp}` },
        },
      })
      expect(forbiddenAssigneeProbeRes.status()).toBe(403)

      const orgBProbeId = `orgb-probe-${stamp}`
      const orgBAssigneeProbeRes = await apiRequestWithSelectedOrg(request, 'POST', ASSIGNEES_API, {
        token: orgBToken,
        selectedOrgId: orgB,
        data: {
          eventId: 'example.todo.updated',
          payload: { probeId: orgBProbeId },
        },
      })
      expect(orgBAssigneeProbeRes.status()).toBe(200)
      expect(await readJsonSafe<{ payload?: { organizationId?: string } }>(orgBAssigneeProbeRes)).toMatchObject({
        payload: { organizationId: orgB },
      })

      const rejectedAssigneesPostRes = await apiRequestWithSelectedOrg(request, 'POST', ASSIGNEES_API, {
        token: orgBToken,
        selectedOrgId: orgA,
        data: { eventId: 'example.todo.updated', payload: { probeId: `rejected-${stamp}` } },
      })
      expect(rejectedAssigneesPostRes.status()).toBe(422)
      expect(rejectedAssigneesPostRes.headers()['set-cookie']).toBeUndefined()

      // 6. GET & DELETE /api/example/qa-events (active in integration runtime)
      // Prime the capture tap before emitting probe events so both orgA and orgB events are captured.
      const qaPrimeRes = await apiRequestWithSelectedOrg(request, 'GET', QA_EVENTS_API, {
        token: adminToken,
        selectedOrgId: orgA,
      })
      if (qaPrimeRes.status() !== 404) {
        expect(qaPrimeRes.status()).toBe(200)

        const orgAProbeId = `orga-qa-probe-${stamp}`
        const orgBQaProbeId = `orgb-qa-probe-${stamp}`
        const orgAProbeRes = await apiRequestWithSelectedOrg(request, 'POST', ASSIGNEES_API, {
          token: adminToken,
          selectedOrgId: orgA,
          data: {
            eventId: 'example.todo.updated',
            payload: { probeId: orgAProbeId },
          },
        })
        expect(orgAProbeRes.status()).toBe(200)

        const orgBQaProbeRes = await apiRequestWithSelectedOrg(request, 'POST', ASSIGNEES_API, {
          token: orgBToken,
          selectedOrgId: orgB,
          data: {
            eventId: 'example.todo.updated',
            payload: { probeId: orgBQaProbeId },
          },
        })
        expect(orgBQaProbeRes.status()).toBe(200)

        const qaEventsGetOrgA = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `${QA_EVENTS_API}?prefix=example.todo.`,
          {
            token: adminToken,
            selectedOrgId: orgA,
          },
        )
        expect(qaEventsGetOrgA.status()).toBe(200)
        const qaItemsOrgA = (await readJsonSafe<{ items?: Array<{ payload?: { probeId?: string } }> }>(
          qaEventsGetOrgA,
        ))?.items ?? []
        expect(qaItemsOrgA.some((item) => item.payload?.probeId === orgAProbeId)).toBe(true)

        const qaEventsGetOrgB = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `${QA_EVENTS_API}?prefix=example.todo.`,
          {
            token: orgBToken,
            selectedOrgId: orgB,
          },
        )
        expect(qaEventsGetOrgB.status()).toBe(200)
        const qaItemsOrgB = (await readJsonSafe<{ items?: Array<{ payload?: { probeId?: string } }> }>(
          qaEventsGetOrgB,
        ))?.items ?? []
        expect(qaItemsOrgB.some((item) => item.payload?.probeId === orgBQaProbeId)).toBe(true)
        expect(qaItemsOrgB.some((item) => item.payload?.probeId === orgAProbeId)).toBe(false)

        const qaDeleteOrgB = await apiRequestWithSelectedOrg(request, 'DELETE', QA_EVENTS_API, {
          token: orgBToken,
          selectedOrgId: orgB,
        })
        expect(qaDeleteOrgB.status()).toBe(200)

        // Verify DELETE in Org B cleared Org B events without touching Org A events.
        const qaEventsOrgBAfterDelete = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `${QA_EVENTS_API}?prefix=example.todo.`,
          {
            token: orgBToken,
            selectedOrgId: orgB,
          },
        )
        expect(qaEventsOrgBAfterDelete.status()).toBe(200)
        const qaItemsOrgBAfter = (await readJsonSafe<{ items?: Array<{ payload?: { probeId?: string } }> }>(
          qaEventsOrgBAfterDelete,
        ))?.items ?? []
        expect(qaItemsOrgBAfter.some((item) => item.payload?.probeId === orgBQaProbeId)).toBe(false)

        const qaEventsOrgAAfterOrgBDelete = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `${QA_EVENTS_API}?prefix=example.todo.`,
          {
            token: adminToken,
            selectedOrgId: orgA,
          },
        )
        expect(qaEventsOrgAAfterOrgBDelete.status()).toBe(200)
        const qaItemsOrgAAfter = (await readJsonSafe<{ items?: Array<{ payload?: { probeId?: string } }> }>(
          qaEventsOrgAAfterOrgBDelete,
        ))?.items ?? []
        expect(qaItemsOrgAAfter.some((item) => item.payload?.probeId === orgAProbeId)).toBe(true)

        const rejectedQaGet = await apiRequestWithSelectedOrg(request, 'GET', QA_EVENTS_API, {
          token: orgBToken,
          selectedOrgId: orgA,
        })
        expect(rejectedQaGet.status()).toBe(422)
        expect(rejectedQaGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        const rejectedQaDelete = await apiRequestWithSelectedOrg(request, 'DELETE', QA_EVENTS_API, {
          token: orgBToken,
          selectedOrgId: orgA,
        })
        expect(rejectedQaDelete.status()).toBe(422)
        expect(rejectedQaDelete.headers()['set-cookie']).toBeUndefined()
      }

      // 7. Explicitly empty organization scope fails closed with 403 across all 6 routes
      const emptyResponses = await Promise.all([
        apiRequest(request, 'POST', BULK_COMPLETE_API, {
          token: emptyScopeToken,
          data: { ids: [todoOrgA], idempotencyKey: randomUUID() },
        }),
        apiRequest(request, 'GET', SUMMARY_API, { token: emptyScopeToken }),
        apiRequest(request, 'GET', TAGS_API, { token: emptyScopeToken }),
        apiRequest(request, 'GET', `${ORGANIZATIONS_API}?ids=${encodeURIComponent(orgA)}`, {
          token: emptyScopeToken,
        }),
        apiRequest(request, 'GET', ASSIGNEES_API, { token: emptyScopeToken }),
        apiRequest(request, 'POST', ASSIGNEES_API, {
          token: emptyScopeToken,
          data: { eventId: 'example.todo.updated', payload: { probeId: `empty-${stamp}` } },
        }),
      ])
      for (const response of emptyResponses) {
        expect(response.status()).toBe(403)
      }
      const emptyQaGet = await apiRequest(request, 'GET', QA_EVENTS_API, { token: emptyScopeToken })
      if (emptyQaGet.status() !== 404) {
        expect(emptyQaGet.status()).toBe(403)
      }
      const emptyQaDelete = await apiRequest(request, 'DELETE', QA_EVENTS_API, { token: emptyScopeToken })
      if (emptyQaDelete.status() !== 404) {
        expect(emptyQaDelete.status()).toBe(403)
      }
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
