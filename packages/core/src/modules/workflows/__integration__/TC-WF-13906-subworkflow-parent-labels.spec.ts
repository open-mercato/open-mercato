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
  getWorkflowInstanceSnapshot,
  listWorkflowInstanceEvents,
  listWorkflowInstanceSteps,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-13906 [P0] (API / Security): a user with only `workflows.instances.view`
 * and `workflows.instances.create` cannot complete or fail another run's waiting
 * `SUB_WORKFLOW` step by starting an unrelated workflow with forged parent labels.
 *
 * Covers:
 * - Forged `parentInstanceId` / `parentStepId` / `parentStepInstanceId` labels on
 *   `POST /api/workflows/instances` are stripped while unrelated custom labels survive.
 * - Forged COMPLETED and FAILED unrelated runs leave the waiting parent `PAUSED`,
 *   its real child `PAUSED`, and the approval task `PENDING`.
 * - Controls: starting without labels leaves the parent `PAUSED`, and signalling the
 *   parent as the restricted user returns 403.
 * - Real child completion and real child failure both still resume/fail the waiting
 *   parent once the child finishes (skipped only when standalone disables workers).
 */
export const integrationMeta = { dependsOnModules: ['workflows'] }

const IS_STANDALONE_APP = Boolean(process.env.OM_TEST_APP_ROOT?.trim())

type InstanceListItem = {
  id: string
  status?: string
  metadata?: { labels?: Record<string, string> | null } | null
}

type TaskListItem = {
  id: string
  status?: string
  workflowInstanceId?: string
}

async function listDirectChildren(
  request: APIRequestContext,
  token: string,
  parentInstanceId: string,
): Promise<InstanceListItem[]> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/workflows/instances?parentInstanceId=${encodeURIComponent(parentInstanceId)}&limit=50`,
    { token },
  )
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ data?: InstanceListItem[] }>(response)
  return Array.isArray(body?.data) ? body.data : []
}

async function listInstanceTasks(
  request: APIRequestContext,
  token: string,
  workflowInstanceId: string,
): Promise<TaskListItem[]> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/workflows/tasks?workflowInstanceId=${encodeURIComponent(workflowInstanceId)}&limit=50`,
    { token },
  )
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ data?: TaskListItem[] }>(response)
  return Array.isArray(body?.data) ? body.data : []
}

async function waitForDirectChild(
  request: APIRequestContext,
  token: string,
  parentInstanceId: string,
  timeoutMs = 10_000,
): Promise<InstanceListItem> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const children = await listDirectChildren(request, token, parentInstanceId)
    if (children.length > 0) return children[0]
    if (Date.now() >= deadline) {
      throw new Error(`[internal] Timed out waiting for child instance of ${parentInstanceId}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

async function waitForPendingTask(
  request: APIRequestContext,
  token: string,
  workflowInstanceId: string,
  timeoutMs = 10_000,
): Promise<TaskListItem> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const tasks = await listInstanceTasks(request, token, workflowInstanceId)
    const pending = tasks.find((task) => task.status === 'PENDING' || task.status === 'IN_PROGRESS')
    if (pending) return pending
    if (Date.now() >= deadline) {
      throw new Error(`[internal] Timed out waiting for pending task on ${workflowInstanceId}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

function buildApprovalChildPayload(workflowId: string, adminUserId: string, stamp: string) {
  return {
    workflowId,
    workflowName: `QA 13906 Approval Child ${stamp}`,
    version: 1,
    enabled: true,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'review',
          stepName: 'Approval Review',
          stepType: 'USER_TASK',
          userTaskConfig: {
            assignedTo: adminUserId,
            formSchema: {
              fields: [{ name: 'approved', type: 'boolean', label: 'Approved', required: true }],
            },
          },
        },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 'start-review', fromStepId: 'start', toStepId: 'review', trigger: 'auto' },
        { transitionId: 'review-end', fromStepId: 'review', toStepId: 'end', trigger: 'auto' },
      ],
    },
  }
}

function buildParentPayload(workflowId: string, subWorkflowId: string, stamp: string, outputMapping: Record<string, string>) {
  return {
    workflowId,
    workflowName: `QA 13906 Parent ${stamp}`,
    version: 1,
    enabled: true,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'approval',
          stepName: 'Approval Sub-Workflow',
          stepType: 'SUB_WORKFLOW',
          config: { subWorkflowId, version: 1, inputMapping: {}, outputMapping },
        },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 'start-approval', fromStepId: 'start', toStepId: 'approval', trigger: 'auto' },
        { transitionId: 'approval-end', fromStepId: 'approval', toStepId: 'end', trigger: 'auto' },
      ],
    },
  }
}

test.describe('TC-WF-13906: forged sub-workflow parent labels cannot resume or fail a waiting parent', () => {
  test('forged completed and failed runs strip parent labels and leave the waiting parent paused; controls hold', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId: adminUserId } = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 12)
    const password = `QaWf13906!${stamp}`

    const definitionIds: string[] = []
    const instanceIds: string[] = []

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      const roleIds: string[] = []
      const userIds: string[] = []

      try {
        const roleName = `qa-wf-13906-${stamp}`
        const email = `${roleName}@example.test`
        const roleId = await createRoleFixture(provisioning, superadmin, { name: roleName, tenantId })
        roleIds.push(roleId)
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId,
          features: ['workflows.instances.view', 'workflows.instances.create'],
          organizations: [organizationId],
        })
        userIds.push(
          await createUserFixture(provisioning, superadmin, {
            email,
            password,
            organizationId,
            roles: [roleId],
          }),
        )
        const restrictedToken = await getAuthToken(request, email, password)

        const approvalChildWorkflowId = `qa-wf-13906-approval-child-${stamp}`
        const parentWorkflowId = `qa-wf-13906-parent-${stamp}`
        const trivialCompleteWorkflowId = `qa-wf-13906-trivial-ok-${stamp}`
        const trivialFailWorkflowId = `qa-wf-13906-trivial-fail-${stamp}`

        definitionIds.push(
          await createWorkflowDefinitionFixture(
            request,
            adminToken,
            buildApprovalChildPayload(approvalChildWorkflowId, adminUserId, stamp),
          ),
          await createWorkflowDefinitionFixture(
            request,
            adminToken,
            buildParentPayload(parentWorkflowId, approvalChildWorkflowId, stamp, { approved: 'approved' }),
          ),
          await createWorkflowDefinitionFixture(request, adminToken, {
            workflowId: trivialCompleteWorkflowId,
            workflowName: `QA 13906 Trivial Complete ${stamp}`,
            version: 1,
            enabled: true,
            definition: {
              steps: [
                { stepId: 'start', stepName: 'Start', stepType: 'START' },
                { stepId: 'end', stepName: 'End', stepType: 'END' },
              ],
              transitions: [{ transitionId: 'start-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
            },
          }),
          await createWorkflowDefinitionFixture(request, adminToken, {
            workflowId: trivialFailWorkflowId,
            workflowName: `QA 13906 Trivial Fail ${stamp}`,
            version: 1,
            enabled: true,
            definition: {
              steps: [
                { stepId: 'start', stepName: 'Start', stepType: 'START' },
                { stepId: 'end', stepName: 'End', stepType: 'END' },
              ],
              transitions: [
                {
                  transitionId: 'start-end',
                  fromStepId: 'start',
                  toStepId: 'end',
                  trigger: 'auto',
                  activities: [
                    {
                      activityId: 'missing-fn',
                      activityName: 'Missing Function',
                      activityType: 'EXECUTE_FUNCTION',
                      config: { functionName: `qa.nonexistent.decoy.13906.${stamp}` },
                    },
                  ],
                },
              ],
            },
          }),
        )

        const parentId = await startWorkflowInstanceFixture(request, adminToken, {
          workflowId: parentWorkflowId,
          version: 1,
          initialContext: {},
        })
        instanceIds.push(parentId)

        await pollWorkflowInstance(
          request,
          adminToken,
          parentId,
          (inst) => inst.status === 'PAUSED' && inst.currentStepId === 'approval',
          { timeoutMs: 10_000 },
        )

        const realChild = await waitForDirectChild(request, adminToken, parentId)
        instanceIds.push(realChild.id)
        await pollWorkflowInstance(request, adminToken, realChild.id, (inst) => inst.status === 'PAUSED', {
          timeoutMs: 10_000,
        })
        const realTask = await waitForPendingTask(request, adminToken, realChild.id)

        const parentSteps = await listWorkflowInstanceSteps(request, adminToken, parentId)
        const activeApprovalStep = parentSteps.find(
          (step) => step.stepId === 'approval' && step.status === 'ACTIVE',
        )
        expect(activeApprovalStep?.id).toBeTruthy()

        // Attack 1: forged COMPLETED run with reserved parent labels + a custom label
        const forgedCompleteRes = await apiRequest(request, 'POST', '/api/workflows/instances', {
          token: restrictedToken,
          data: {
            workflowId: trivialCompleteWorkflowId,
            version: 1,
            initialContext: { approved: true },
            metadata: {
              labels: {
                parentInstanceId: parentId,
                parentStepId: 'approval',
                parentStepInstanceId: randomUUID(),
                customTag: 'keep-me',
              },
            },
          },
        })
        expect(forgedCompleteRes.status()).toBe(201)
        const forgedCompleteBody = await readJsonSafe<{
          data?: { instance?: { id?: string; metadata?: { labels?: Record<string, string> } } }
        }>(forgedCompleteRes)
        const forgedCompleteId = forgedCompleteBody?.data?.instance?.id
        expect(forgedCompleteId).toBeTruthy()
        instanceIds.push(forgedCompleteId!)
        expect(forgedCompleteBody?.data?.instance?.metadata?.labels).toEqual({ customTag: 'keep-me' })

        const forgedCompleteDone = await pollWorkflowInstance(
          request,
          adminToken,
          forgedCompleteId!,
          (inst) => inst.status === 'COMPLETED' || inst.status === 'FAILED',
          { timeoutMs: 10_000 },
        )
        expect(forgedCompleteDone?.status).toBe('COMPLETED')

        // Attack 2: forged FAILED run carrying even the real active parentStepInstanceId
        const forgedFailRes = await apiRequest(request, 'POST', '/api/workflows/instances', {
          token: restrictedToken,
          data: {
            workflowId: trivialFailWorkflowId,
            version: 1,
            initialContext: {},
            metadata: {
              labels: {
                parentInstanceId: parentId,
                parentStepId: 'approval',
                parentStepInstanceId: activeApprovalStep!.id,
              },
            },
          },
        })
        expect(forgedFailRes.status()).toBe(201)
        const forgedFailBody = await readJsonSafe<{
          data?: { instance?: { id?: string; metadata?: { labels?: Record<string, string> } } }
        }>(forgedFailRes)
        const forgedFailId = forgedFailBody?.data?.instance?.id
        expect(forgedFailId).toBeTruthy()
        instanceIds.push(forgedFailId!)
        expect(forgedFailBody?.data?.instance?.metadata?.labels).toBeUndefined()

        const forgedFailDone = await pollWorkflowInstance(
          request,
          adminToken,
          forgedFailId!,
          (inst) => inst.status === 'COMPLETED' || inst.status === 'FAILED',
          { timeoutMs: 10_000 },
        )
        expect(forgedFailDone?.status).toBe('FAILED')

        // Control 1: starting the trivial workflow without labels leaves parent P paused
        const controlRunId = await startWorkflowInstanceFixture(request, restrictedToken, {
          workflowId: trivialCompleteWorkflowId,
          version: 1,
          initialContext: { approved: true },
        })
        instanceIds.push(controlRunId)
        const controlDone = await pollWorkflowInstance(
          request,
          adminToken,
          controlRunId,
          (inst) => inst.status === 'COMPLETED',
          { timeoutMs: 10_000 },
        )
        expect(controlDone?.status).toBe('COMPLETED')

        // Control 2: signalling parent P as the restricted user returns 403
        const signalAttempt = await apiRequest(
          request,
          'POST',
          `/api/workflows/instances/${encodeURIComponent(parentId)}/signal`,
          {
            token: restrictedToken,
            data: { signalName: 'workflows.sub_workflow.completed', payload: { approved: true } },
          },
        )
        expect(signalAttempt.status()).toBe(403)

        // Allow any async queue delay (INVOKE_AGENT_ENQUEUE_DELAY_MS = 1000ms) to settle
        // with regression headroom before confirming parent P, real child, and task are untouched
        await new Promise((resolve) => setTimeout(resolve, 2_500))

        const parentStillPaused = await getWorkflowInstanceSnapshot(request, adminToken, parentId)
        expect(parentStillPaused?.status).toBe('PAUSED')
        expect(parentStillPaused?.currentStepId).toBe('approval')
        expect(parentStillPaused?.context).not.toHaveProperty('approved')

        const childrenOfParent = await listDirectChildren(request, adminToken, parentId)
        expect(childrenOfParent.map((child) => child.id)).toEqual([realChild.id])

        const realChildStillPaused = await getWorkflowInstanceSnapshot(request, adminToken, realChild.id)
        expect(realChildStillPaused?.status).toBe('PAUSED')
        const tasksStillPending = await listInstanceTasks(request, adminToken, realChild.id)
        expect(tasksStillPending.find((task) => task.id === realTask.id)?.status).toBe('PENDING')
      } finally {
        for (const id of instanceIds) await cancelWorkflowInstanceIfExists(request, adminToken, id)
        for (const id of definitionIds.reverse()) await deleteWorkflowDefinitionIfExists(request, adminToken, id)
        for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
        for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      }
    })
  })

  test('real child completion still resumes its waiting parent', async ({ request }) => {
    test.skip(IS_STANDALONE_APP, 'Sub-workflow resume needs the workflow-activities worker (AUTO_SPAWN_WORKERS=false in standalone)')

    const adminToken = await getAuthToken(request, 'admin')
    const { userId: adminUserId } = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 12)
    const definitionIds: string[] = []
    const instanceIds: string[] = []

    try {
      const childWorkflowId = `qa-wf-13906-real-ok-child-${stamp}`
      const parentWorkflowId = `qa-wf-13906-real-ok-parent-${stamp}`

      definitionIds.push(
        await createWorkflowDefinitionFixture(
          request,
          adminToken,
          buildApprovalChildPayload(childWorkflowId, adminUserId, stamp),
        ),
        await createWorkflowDefinitionFixture(
          request,
          adminToken,
          buildParentPayload(parentWorkflowId, childWorkflowId, stamp, { approved: 'approved' }),
        ),
      )

      const parentId = await startWorkflowInstanceFixture(request, adminToken, {
        workflowId: parentWorkflowId,
        version: 1,
        initialContext: {},
      })
      instanceIds.push(parentId)

      await pollWorkflowInstance(
        request,
        adminToken,
        parentId,
        (inst) => inst.status === 'PAUSED' && inst.currentStepId === 'approval',
        { timeoutMs: 10_000 },
      )
      const realChild = await waitForDirectChild(request, adminToken, parentId)
      instanceIds.push(realChild.id)
      const realTask = await waitForPendingTask(request, adminToken, realChild.id)

      const completeRes = await apiRequest(
        request,
        'POST',
        `/api/workflows/tasks/${encodeURIComponent(realTask.id)}/complete`,
        { token: adminToken, data: { formData: { approved: true } } },
      )
      expect(completeRes.status()).toBe(200)

      const parentCompleted = await pollWorkflowInstance(
        request,
        adminToken,
        parentId,
        (inst) => inst.status === 'COMPLETED' || inst.status === 'FAILED',
        { timeoutMs: 15_000, intervalMs: 250 },
      )
      expect(parentCompleted?.status).toBe('COMPLETED')
      expect(parentCompleted?.context).toMatchObject({ approved: true })

      const completedEvents = await listWorkflowInstanceEvents(request, adminToken, parentId, {
        eventType: 'SUB_WORKFLOW_COMPLETED',
      })
      expect(completedEvents).toHaveLength(1)
      expect(completedEvents[0]?.eventData).toMatchObject({ childInstanceId: realChild.id })
    } finally {
      for (const id of instanceIds) await cancelWorkflowInstanceIfExists(request, adminToken, id)
      for (const id of definitionIds.reverse()) await deleteWorkflowDefinitionIfExists(request, adminToken, id)
    }
  })

  test('real child failure still fails its waiting parent', async ({ request }) => {
    test.skip(IS_STANDALONE_APP, 'Sub-workflow resume needs the workflow-activities worker (AUTO_SPAWN_WORKERS=false in standalone)')

    const adminToken = await getAuthToken(request, 'admin')
    const { userId: adminUserId } = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 12)
    const definitionIds: string[] = []
    const instanceIds: string[] = []

    try {
      const failingChildWorkflowId = `qa-wf-13906-real-fail-child-${stamp}`
      const parentFailWorkflowId = `qa-wf-13906-real-fail-parent-${stamp}`

      definitionIds.push(
        await createWorkflowDefinitionFixture(request, adminToken, {
          workflowId: failingChildWorkflowId,
          workflowName: `QA 13906 Failing Child ${stamp}`,
          version: 1,
          enabled: true,
          definition: {
            steps: [
              { stepId: 'start', stepName: 'Start', stepType: 'START' },
              {
                stepId: 'review',
                stepName: 'Approval Review',
                stepType: 'USER_TASK',
                userTaskConfig: {
                  assignedTo: adminUserId,
                  formSchema: {
                    fields: [{ name: 'proceed', type: 'boolean', label: 'Proceed', required: true }],
                  },
                },
              },
              { stepId: 'boom', stepName: 'Boom', stepType: 'AUTOMATED' },
              { stepId: 'end', stepName: 'End', stepType: 'END' },
            ],
            transitions: [
              { transitionId: 'start-review', fromStepId: 'start', toStepId: 'review', trigger: 'auto' },
              {
                transitionId: 'review-boom',
                fromStepId: 'review',
                toStepId: 'boom',
                trigger: 'auto',
                activities: [
                  {
                    activityId: 'missing-fn',
                    activityName: 'Missing Function',
                    activityType: 'EXECUTE_FUNCTION',
                    config: { functionName: `qa.nonexistent.13906.${stamp}` },
                  },
                ],
              },
              { transitionId: 'boom-end', fromStepId: 'boom', toStepId: 'end', trigger: 'auto' },
            ],
          },
        }),
        await createWorkflowDefinitionFixture(
          request,
          adminToken,
          buildParentPayload(parentFailWorkflowId, failingChildWorkflowId, stamp, {}),
        ),
      )

      const parentFailId = await startWorkflowInstanceFixture(request, adminToken, {
        workflowId: parentFailWorkflowId,
        version: 1,
        initialContext: {},
      })
      instanceIds.push(parentFailId)

      await pollWorkflowInstance(
        request,
        adminToken,
        parentFailId,
        (inst) => inst.status === 'PAUSED' && inst.currentStepId === 'approval',
        { timeoutMs: 10_000 },
      )
      const realFailChild = await waitForDirectChild(request, adminToken, parentFailId)
      instanceIds.push(realFailChild.id)
      const failTask = await waitForPendingTask(request, adminToken, realFailChild.id)

      const completeFailTask = await apiRequest(
        request,
        'POST',
        `/api/workflows/tasks/${encodeURIComponent(failTask.id)}/complete`,
        { token: adminToken, data: { formData: { proceed: true } } },
      )
      expect(completeFailTask.status()).toBe(200)

      const parentFailed = await pollWorkflowInstance(
        request,
        adminToken,
        parentFailId,
        (inst) => inst.status === 'COMPLETED' || inst.status === 'FAILED',
        { timeoutMs: 15_000, intervalMs: 250 },
      )
      expect(parentFailed?.status).toBe('FAILED')

      const failedEvents = await listWorkflowInstanceEvents(request, adminToken, parentFailId, {
        eventType: 'SUB_WORKFLOW_FAILED',
      })
      expect(failedEvents.some((evt) => evt.eventData?.childInstanceId === realFailChild.id)).toBe(true)
    } finally {
      for (const id of instanceIds) await cancelWorkflowInstanceIfExists(request, adminToken, id)
      for (const id of definitionIds.reverse()) await deleteWorkflowDefinitionIfExists(request, adminToken, id)
    }
  })
})
