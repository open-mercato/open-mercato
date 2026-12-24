import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-AGENT-PROCDEF-009 — event-started processes must not run the bound
 * workflow with the definition author's roles, and binding a workflow requires
 * permission to start it (#13891).
 */

const DEFINITIONS = '/api/agent_orchestrator/processes'
const CALL_API_RETRY = { maxAttempts: 1, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 }

function callApiDefinition() {
  return {
    steps: [
      { stepId: 'start', stepName: 'Start', stepType: 'START' },
      { stepId: 'end', stepName: 'End', stepType: 'END' },
    ],
    transitions: [
      {
        transitionId: 'start-to-end',
        fromStepId: 'start',
        toStepId: 'end',
        trigger: 'auto',
        activities: [
          {
            activityId: 'call_api',
            activityName: 'Call API',
            activityType: 'CALL_API',
            config: { endpoint: '/api/auth/users', method: 'GET' },
            retryPolicy: CALL_API_RETRY,
          },
        ],
      },
    ],
  }
}

function contextContainsUserList(context: Record<string, unknown> | undefined): boolean {
  const serialized = JSON.stringify(context ?? {})
  return serialized.includes('"email"') && serialized.includes('@')
}

async function deleteDefinitionIfExists(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  id: string | null,
): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', `${DEFINITIONS}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined)
}

test.describe('TC-AGENT-PROCDEF-009: process triggers keep workflow identity', () => {
  test('event-started process runs do not borrow the workflow author roles', async ({ request }) => {
    test.setTimeout(120_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const stamp = randomUUID()
    const password = `QaProcess1!${stamp}`
    let workflowDefinitionId: string | null = null
    let processId: string | null = null
    let personId: string | null = null
    let instanceId: string | null = null

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      const roleIds: string[] = []
      const userIds: string[] = []

      try {
        const workflowId = `qa-proc-13891-wf-${stamp}`
        workflowDefinitionId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId,
          workflowName: `QA TC-AGENT-PROCDEF-009 ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })

        const roleId = await createRoleFixture(provisioning, superadmin, {
          name: `qa-proc-13891-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId,
          features: [
            'agent_orchestrator.proposals.view',
            'agent_orchestrator.processes.view',
            'agent_orchestrator.processes.manage',
            'workflows.definitions.view',
            'workflows.instances.view',
            'workflows.instances.create',
          ],
          organizations: [organizationId],
        })
        const email = `qa-proc-13891-${stamp}@example.test`
        userIds.push(await createUserFixture(provisioning, superadmin, {
          email,
          password,
          organizationId,
          roles: [roleId],
        }))
        const editor = await getAuthToken(request, email, password)
        expect((await apiRequest(request, 'GET', '/api/auth/users?pageSize=1', { token: editor })).status()).toBe(403)

        const created = await apiRequest(request, 'POST', DEFINITIONS, {
          token: editor,
          data: {
            name: `TC-PROCDEF-009 ${stamp}`,
            workflowMode: 'workflow',
            workflowId,
            enabled: true,
            triggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
          },
        })
        expect(created.status(), 'editor with start permission can bind the workflow').toBe(201)
        processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
        expect(processId).toBeTruthy()

        personId = await createPersonFixture(request, admin, {
          firstName: 'Process',
          lastName: `Identity ${stamp}`,
          displayName: `Process Identity ${stamp}`,
        })

        await expect.poll(async () => {
          const response = await apiRequest(
            request,
            'GET',
            `/api/workflows/instances?workflowId=${encodeURIComponent(workflowId)}`,
            { token: admin },
          )
          const body = await readJsonSafe<{
            data?: Array<{ id: string; status?: string; metadata?: { initiatedBy?: string } }>
          }>(response)
          const row = body?.data?.[0]
          instanceId = row?.id ?? null
          return row?.status ?? null
        }, { timeout: 45_000 }).toMatch(/COMPLETED|FAILED/)

        expect(instanceId).toBeTruthy()
        const detail = await apiRequest(
          request,
          'GET',
          `/api/workflows/instances/${encodeURIComponent(instanceId!)}`,
          { token: admin },
        )
        const body = await readJsonSafe<{
          data?: {
            status?: string
            context?: Record<string, unknown>
            metadata?: { initiatedBy?: string }
          }
        }>(detail)
        expect(body?.data?.status).toBe('FAILED')
        expect(body?.data?.metadata?.initiatedBy?.startsWith('process:')).toBe(true)
        expect(contextContainsUserList(body?.data?.context)).toBe(false)
      } finally {
        await cancelWorkflowInstanceIfExists(request, admin, instanceId)
        await deleteDefinitionIfExists(request, admin, processId)
        await deleteWorkflowDefinitionIfExists(request, admin, workflowDefinitionId)
        await deletePersonIfExists(request, admin, personId)
        for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
        for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      }
    })
  })

  test('binding a process workflow requires permission to start workflows', async ({ request }) => {
    test.setTimeout(90_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const stamp = randomUUID()
    const password = `QaProcess1!${stamp}`
    let workflowDefinitionId: string | null = null
    let processId: string | null = null

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      const roleIds: string[] = []
      const userIds: string[] = []

      try {
        const workflowId = `qa-proc-13891-bind-${stamp}`
        workflowDefinitionId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId,
          workflowName: `QA TC-AGENT-PROCDEF-009 bind ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })

        const roleId = await createRoleFixture(provisioning, superadmin, {
          name: `qa-proc-13891-bind-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId,
          features: [
            'agent_orchestrator.proposals.view',
            'agent_orchestrator.processes.view',
            'agent_orchestrator.processes.manage',
            'workflows.definitions.view',
          ],
          organizations: [organizationId],
        })
        const email = `qa-proc-13891-bind-${stamp}@example.test`
        userIds.push(await createUserFixture(provisioning, superadmin, {
          email,
          password,
          organizationId,
          roles: [roleId],
        }))
        const editor = await getAuthToken(request, email, password)

        const created = await apiRequest(request, 'POST', DEFINITIONS, {
          token: editor,
          data: {
            name: `TC-PROCDEF-009 bind ${stamp}`,
            workflowMode: 'workflow',
            workflowId,
            enabled: true,
            triggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
          },
        })
        processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
        expect(created.status(), 'binding a workflow without start permission is refused').toBe(403)
      } finally {
        await deleteDefinitionIfExists(request, admin, processId)
        await deleteWorkflowDefinitionIfExists(request, admin, workflowDefinitionId)
        for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
        for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      }
    })
  })
})
