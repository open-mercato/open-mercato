import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
  findInstanceUserTask,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-13908: Interpolated values in a CALL_API endpoint cannot escape their
 * path segment, inject query/fragment delimiters, or redirect to another
 * `/api/*` route under the starter's permissions (#13908).
 */

export const integrationMeta = { dependsOnModules: ['workflows'] }

type InstanceDetail = {
  id?: string
  status?: string
  errorMessage?: string | null
  context?: Record<string, unknown>
}

function buildTaskCallApiDefinition(
  workflowId: string,
  workflowName: string,
  workerUserId: string,
  endpoint: string,
  fieldName: string,
) {
  return {
    workflowId,
    workflowName,
    version: 1,
    enabled: true,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'input_task',
          stepName: 'Provide Target Value',
          stepType: 'USER_TASK',
          userTaskConfig: {
            assignedTo: workerUserId,
            formSchema: {
              fields: [{ name: fieldName, type: 'text', label: fieldName }],
            },
          },
        },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        {
          transitionId: 'start-to-task',
          fromStepId: 'start',
          toStepId: 'input_task',
          trigger: 'auto',
        },
        {
          transitionId: 'task-to-end',
          fromStepId: 'input_task',
          toStepId: 'end',
          trigger: 'auto',
          activities: [
            {
              activityId: 'call_api',
              activityName: 'Call API',
              activityType: 'CALL_API',
              config: { endpoint, method: 'GET' },
              retryPolicy: { maxAttempts: 1, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 },
            },
          ],
        },
      ],
    },
  }
}

async function fetchInstanceDetail(
  request: APIRequestContext,
  token: string,
  instanceId: string,
): Promise<InstanceDetail> {
  const response = await apiRequest(request, 'GET', `/api/workflows/instances/${encodeURIComponent(instanceId)}`, { token })
  expect(response.status()).toBe(200)
  const payload = await readJsonSafe<{ data?: InstanceDetail }>(response)
  return payload?.data ?? {}
}

test.describe('TC-WF-13908: CALL_API endpoint interpolation traversal guard', () => {
  test('blocks traversal, encoded traversal, slash/query/fragment injection, and dynamic-only endpoints while keeping ordinary interpolation working (#13908)', async ({ request }) => {
    test.setTimeout(180_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const stamp = randomUUID().slice(0, 8)
    const password = `QaWf13908!${stamp}`
    const definitionIds: string[] = []
    const instanceIds: string[] = []

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      let workerRoleId: string | null = null
      let workerUserId: string | null = null

      try {
        const workerEmail = `qa-wf-13908-${stamp}@example.test`
        workerRoleId = await createRoleFixture(provisioning, superadmin, {
          name: `qa-wf-13908-worker-${stamp}`,
          tenantId,
        })
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId: workerRoleId,
          features: [
            'workflows.tasks.view',
            'workflows.tasks.complete',
            'workflows.instances.view',
          ],
          organizations: [organizationId],
        })
        workerUserId = await createUserFixture(provisioning, superadmin, {
          email: workerEmail,
          password,
          organizationId,
          roles: [workerRoleId],
        })
        const workerToken = await getAuthToken(request, workerEmail, password)

        // Control 1: restricted worker cannot call /api/auth/users directly (403)
        const directAuthCheck = await apiRequest(request, 'GET', '/api/auth/users?pageSize=2', { token: workerToken })
        expect(directAuthCheck.status(), 'worker without auth.users rights gets 403 on /api/auth/users').toBe(403)

        // Definition 1: exact #13908 shape — /api/catalog/products/{{context.productId}}
        const productsWorkflowId = `qa-wf-13908-products-${stamp}`
        const productsDefId = await createWorkflowDefinitionFixture(
          request,
          admin,
          buildTaskCallApiDefinition(
            productsWorkflowId,
            `QA WF-13908 Products ${stamp}`,
            workerUserId,
            '/api/catalog/products/{{context.productId}}',
            'productId',
          ),
        )
        definitionIds.push(productsDefId)

        const runWorkerSubmission = async (
          workflowId: string,
          fieldName: string,
          submittedValue: string,
        ): Promise<InstanceDetail> => {
          const instanceId = await startWorkflowInstanceFixture(request, admin, {
            workflowId,
            initialContext: {},
          })
          instanceIds.push(instanceId)
          const task = await findInstanceUserTask(request, workerToken, instanceId, { statuses: ['PENDING'] })
          expect(task?.id, `task created for ${submittedValue}`).toBeTruthy()
          const completeResponse = await apiRequest(
            request,
            'POST',
            `/api/workflows/tasks/${encodeURIComponent(task!.id!)}/complete`,
            {
              token: workerToken,
              data: { formData: { [fieldName]: submittedValue } },
            },
          )
          expect(completeResponse.status(), `task completion succeeds for ${submittedValue}`).toBe(200)
          await pollWorkflowInstance(
            request,
            workerToken,
            instanceId,
            (run) => run.status === 'COMPLETED' || run.status === 'FAILED',
            { timeoutMs: 30_000 },
          )
          return fetchInstanceDetail(request, workerToken, instanceId)
        }

        // Attack scenarios: exact #13908 exploit + encoded traversal + dot + slash + query + fragment injection
        const maliciousPayloads = [
          '../../auth/users?pageSize=2',
          '%2e%2e%2f%2e%2e%2fauth%2fusers?pageSize=2',
          '..',
          'prod/nested',
          'prod-1?pageSize=2',
          'prod-1#frag',
        ]
        for (const payload of maliciousPayloads) {
          const detail = await runWorkerSubmission(productsWorkflowId, 'productId', payload)
          expect(detail.status, `malicious payload "${payload}" must fail the run`).toBe('FAILED')
          expect(detail.errorMessage ?? '', `refusal message for "${payload}"`).toContain(
            'CALL_API refused an interpolated endpoint value',
          )
          const serializedContext = JSON.stringify(detail.context ?? {})
          expect(serializedContext, `no admin/user email leaked for "${payload}"`).not.toContain('admin@acme.com')
          expect(serializedContext, `no worker email leaked for "${payload}"`).not.toContain(workerEmail)
        }

        // Single-placeholder endpoint ({{context.endpoint}}) must also be refused
        const dynamicWorkflowId = `qa-wf-13908-dynamic-${stamp}`
        const dynamicDefId = await createWorkflowDefinitionFixture(
          request,
          admin,
          buildTaskCallApiDefinition(
            dynamicWorkflowId,
            `QA WF-13908 Dynamic ${stamp}`,
            workerUserId,
            '{{context.endpoint}}',
            'endpoint',
          ),
        )
        definitionIds.push(dynamicDefId)
        const dynamicDetail = await runWorkerSubmission(dynamicWorkflowId, 'endpoint', '/api/auth/users?pageSize=2')
        expect(dynamicDetail.status, 'single-placeholder endpoint must be refused').toBe('FAILED')
        expect(dynamicDetail.errorMessage ?? '').toContain(
          'CALL_API endpoint must declare a static /api/* route prefix',
        )
        expect(JSON.stringify(dynamicDetail.context ?? {})).not.toContain('admin@acme.com')

        // Legitimate path interpolation + ordinary non-existent ID control on /api/workflows/definitions/{{context.targetId}}
        const definitionsWorkflowId = `qa-wf-13908-definitions-${stamp}`
        const definitionsDefId = await createWorkflowDefinitionFixture(
          request,
          admin,
          buildTaskCallApiDefinition(
            definitionsWorkflowId,
            `QA WF-13908 Definitions ${stamp}`,
            workerUserId,
            '/api/workflows/definitions/{{context.targetId}}',
            'targetId',
          ),
        )
        definitionIds.push(definitionsDefId)

        const validLookup = await runWorkerSubmission(definitionsWorkflowId, 'targetId', definitionsDefId)
        expect(
          validLookup.status,
          `ordinary valid UUID completes CALL_API (error=${validLookup.errorMessage ?? 'none'})`,
        ).toBe('COMPLETED')
        expect(validLookup.context?.['Call API']).toMatchObject({
          status: 200,
          body: { data: { id: definitionsDefId } },
        })

        const missingUuid = randomUUID()
        const notFoundLookup = await runWorkerSubmission(definitionsWorkflowId, 'targetId', missingUuid)
        expect(notFoundLookup.status, 'ordinary missing UUID returns 404 from target endpoint').toBe('FAILED')
        expect(notFoundLookup.errorMessage ?? '').toContain('status 404')
        expect(notFoundLookup.errorMessage ?? '').not.toContain('CALL_API refused an interpolated endpoint value')

        // Query parameter interpolation encodes &, ?, and # so extra parameters cannot be injected
        const queryWorkflowId = `qa-wf-13908-query-${stamp}`
        const queryDefId = await createWorkflowDefinitionFixture(
          request,
          admin,
          buildTaskCallApiDefinition(
            queryWorkflowId,
            `QA WF-13908 Query ${stamp}`,
            workerUserId,
            '/api/workflows/definitions?search={{context.query}}&limit=1',
            'query',
          ),
        )
        definitionIds.push(queryDefId)

        const queryInjectionAttempt = await runWorkerSubmission(
          queryWorkflowId,
          'query',
          `qa-wf-13908-nonexistent-${stamp}&limit=50#frag`,
        )
        expect(
          queryInjectionAttempt.status,
          `query placeholder with special chars is safely encoded (error=${queryInjectionAttempt.errorMessage ?? 'none'})`,
        ).toBe('COMPLETED')
        const queryCallResult = queryInjectionAttempt.context?.['Call API'] as {
          status?: number
          body?: { data?: unknown[]; pagination?: { limit?: number } }
        } | undefined
        expect(queryCallResult?.status).toBe(200)
        expect(queryCallResult?.body?.pagination?.limit).toBe(1)
        expect(queryCallResult?.body?.data).toEqual([])
      } finally {
        for (const id of instanceIds) await cancelWorkflowInstanceIfExists(request, admin, id)
        for (const id of definitionIds) await deleteWorkflowDefinitionIfExists(request, admin, id)
        await deleteUserIfExists(provisioning, superadmin, workerUserId)
        await deleteRoleIfExists(provisioning, superadmin, workerRoleId)
      }
    })
  })
})
