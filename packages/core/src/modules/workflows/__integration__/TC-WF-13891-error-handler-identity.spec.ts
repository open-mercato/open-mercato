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
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = { dependsOnModules: ['workflows'] }

const CALL_API_RETRY = { maxAttempts: 1, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 }

function callApiDefinition(endpoint: string) {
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
            config: { endpoint, method: 'GET' },
            retryPolicy: CALL_API_RETRY,
          },
        ],
      },
    ],
  }
}

function failingDefinition(handlerWorkflowId: string) {
  return {
    ...callApiDefinition('/api/auth/users'),
    errorHandler: { workflowId: handlerWorkflowId },
  }
}

function contextContainsUserList(context: Record<string, unknown> | undefined): boolean {
  const serialized = JSON.stringify(context ?? {})
  return serialized.includes('"email"') && serialized.includes('@')
}

test('error-handler runs do not borrow the handler author roles', async ({ request }) => {
  test.setTimeout(120_000)
  const admin = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(admin)
  const stamp = randomUUID()
  const password = `QaWorkflow1!${stamp}`
  const definitionIds: string[] = []
  const instanceIds: string[] = []

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')
    const roleIds: string[] = []
    const userIds: string[] = []

    try {
      const roleId = await createRoleFixture(provisioning, superadmin, {
        name: `qa-wf-13891-${stamp}`,
        tenantId,
      })
      roleIds.push(roleId)
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId,
        features: [
          'workflows.definitions.view',
          'workflows.definitions.create',
          'workflows.definitions.edit',
          'workflows.instances.view',
          'workflows.instances.create',
        ],
        organizations: [organizationId],
      })
      const email = `qa-wf-13891-${stamp}@example.test`
      userIds.push(await createUserFixture(provisioning, superadmin, {
        email,
        password,
        organizationId,
        roles: [roleId],
      }))
      const editor = await getAuthToken(request, email, password)

      expect((await apiRequest(request, 'GET', '/api/auth/users?pageSize=1', { token: editor })).status()).toBe(403)

      const handlerWorkflowId = `qa-wf-13891-handler-${stamp}`
      definitionIds.push(await createWorkflowDefinitionFixture(request, admin, {
        workflowId: handlerWorkflowId,
        workflowName: `QA TC-WF-13891 handler ${stamp}`,
        version: 1,
        enabled: true,
        definition: callApiDefinition('/api/auth/users'),
      }))

      const parentWorkflowId = `qa-wf-13891-parent-${stamp}`
      definitionIds.push(await createWorkflowDefinitionFixture(request, editor, {
        workflowId: parentWorkflowId,
        workflowName: `QA TC-WF-13891 parent ${stamp}`,
        version: 1,
        enabled: true,
        definition: failingDefinition(handlerWorkflowId),
      }))

      const directId = await startWorkflowInstanceFixture(request, editor, {
        workflowId: handlerWorkflowId,
        initialContext: {},
      })
      instanceIds.push(directId)
      const direct = await pollWorkflowInstance(
        request,
        admin,
        directId,
        (instance) => instance.status === 'COMPLETED' || instance.status === 'FAILED',
        { timeoutMs: 30_000 },
      )
      expect(direct?.status, 'starting the admin workflow directly must not succeed for the editor').toBe('FAILED')

      const parentId = await startWorkflowInstanceFixture(request, editor, {
        workflowId: parentWorkflowId,
        initialContext: {},
      })
      instanceIds.push(parentId)
      await pollWorkflowInstance(
        request,
        admin,
        parentId,
        (instance) => instance.status === 'FAILED',
        { timeoutMs: 30_000 },
      )

      let handlerId: string | null = null
      await expect.poll(async () => {
        const response = await apiRequest(
          request,
          'GET',
          `/api/workflows/instances?workflowId=${encodeURIComponent(handlerWorkflowId)}`,
          { token: admin },
        )
        const body = await readJsonSafe<{
          data?: Array<{ id: string; status?: string; metadata?: { labels?: { errorHandlerForInstanceId?: string } } }>
        }>(response)
        const row = body?.data?.find((item) => item.metadata?.labels?.errorHandlerForInstanceId === parentId)
        handlerId = row?.id ?? null
        return row?.status ?? null
      }, { timeout: 30_000 }).toMatch(/COMPLETED|FAILED/)

      expect(handlerId).toBeTruthy()
      instanceIds.push(handlerId!)
      const handlerResponse = await apiRequest(
        request,
        'GET',
        `/api/workflows/instances/${encodeURIComponent(handlerId!)}`,
        { token: admin },
      )
      expect(handlerResponse.status()).toBe(200)
      const handler = await readJsonSafe<{
        data?: {
          status?: string
          context?: Record<string, unknown>
          metadata?: { initiatedBy?: string }
        }
      }>(handlerResponse)
      expect(handler?.data?.status).toBe('FAILED')
      expect(handler?.data?.metadata?.initiatedBy).toBe(userIds[0])
      expect(contextContainsUserList(handler?.data?.context)).toBe(false)
    } finally {
      for (const id of instanceIds) await cancelWorkflowInstanceIfExists(request, admin, id)
      for (const id of definitionIds) await deleteWorkflowDefinitionIfExists(request, admin, id)
      for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
      for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
    }
  })
})
