import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  listWorkflowInstanceEvents,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-8693: concurrent starts of a workflow whose transition queues multiple
 * fast async activities must always resume out of WAITING_FOR_ACTIVITIES and
 * create the next USER_TASK, never stalling when activities complete before
 * the transition transaction commits.
 *
 * Needs the workflow-activities worker (AUTO_SPAWN_WORKERS=true) — same skip
 * condition as TC-WF-016 and TC-WF-071.
 */
const IS_STANDALONE_APP = Boolean(process.env.OM_TEST_APP_ROOT?.trim())
const SETTLED_STATUSES = new Set(['PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'])

test.describe('TC-WF-8693: concurrent async activity completion resumes to user task', () => {
  test('10 concurrent starts with two fast async activities all reach the user task', async ({ request }) => {
    test.skip(IS_STANDALONE_APP, 'Async resume needs the workflow-activities worker (AUTO_SPAWN_WORKERS=false in standalone)')
    test.setTimeout(180_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const workflowId = `qa-wf-8693-resume-${stamp}`
    const instanceIds: string[] = []
    let definitionId: string | null = null

    try {
      definitionId = await createWorkflowDefinitionFixture(request, token, {
        workflowId,
        workflowName: `QA TC-WF-8693 async resume ${stamp}`,
        version: 1,
        enabled: true,
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            {
              stepId: 'approval',
              stepName: 'Pending Approval',
              stepType: 'USER_TASK',
              userTaskConfig: { assignedTo: 'admin' },
            },
            { stepId: 'end', stepName: 'Complete', stepType: 'END' },
          ],
          transitions: [
            {
              transitionId: 'start_to_approval',
              fromStepId: 'start',
              toStepId: 'approval',
              trigger: 'auto',
              activities: [
                {
                  activityId: 'emit_first',
                  activityName: 'Emit First Event',
                  activityType: 'EMIT_EVENT',
                  async: true,
                  config: {
                    eventName: 'workflows.example.approval_requested',
                    payload: { requestId: '{{context.request.id}}', sequence: 1 },
                  },
                },
                {
                  activityId: 'emit_second',
                  activityName: 'Emit Second Event',
                  activityType: 'EMIT_EVENT',
                  async: true,
                  config: {
                    eventName: 'workflows.example.approval_requested',
                    payload: { requestId: '{{context.request.id}}', sequence: 2 },
                  },
                },
              ],
            },
            { transitionId: 'approval_to_end', fromStepId: 'approval', toStepId: 'end', trigger: 'manual' },
          ],
        },
      })

      const started = await Promise.all(
        Array.from({ length: 10 }, async (_, index) => {
          const instanceId = await startWorkflowInstanceFixture(request, token, {
            workflowId,
            initialContext: { request: { id: `QA-WF-8693-${stamp}-${index + 1}` } },
          })
          instanceIds.push(instanceId)
          return instanceId
        }),
      )

      const results = await Promise.all(
        started.map(async (instanceId) => {
          const settled = await pollWorkflowInstance(
            request,
            token,
            instanceId,
            (instance) => SETTLED_STATUSES.has(instance.status ?? ''),
            { timeoutMs: 90_000 },
          )
          const events = await listWorkflowInstanceEvents(request, token, instanceId)
          const tasksRes = await apiRequest(
            request,
            'GET',
            `/api/workflows/tasks?workflowInstanceId=${encodeURIComponent(instanceId)}`,
            { token },
          )
          const tasksBody = await readJsonSafe<{ data?: Array<{ id?: string; status?: string }> }>(tasksRes)
          return {
            instanceId,
            status: settled?.status,
            currentStepId: settled?.currentStepId,
            completedActivityCount: events.filter((event) => event.eventType === 'ACTIVITY_COMPLETED').length,
            resumedCount: events.filter((event) => event.eventType === 'WORKFLOW_RESUMED').length,
            tasksStatus: tasksRes.status(),
            taskCount: Array.isArray(tasksBody?.data) ? tasksBody.data.length : -1,
          }
        }),
      )

      for (const item of results) {
        expect(item.status, `instance ${item.instanceId} stayed at ${item.status} (${item.currentStepId})`).toBe('PAUSED')
        expect(item.currentStepId, `instance ${item.instanceId} current step`).toBe('approval')
        expect(item.completedActivityCount, `instance ${item.instanceId} completed activities`).toBe(2)
        expect(item.resumedCount, `instance ${item.instanceId} WORKFLOW_RESUMED count`).toBe(1)
        expect(item.tasksStatus, `instance ${item.instanceId} tasks fetch`).toBe(200)
        expect(item.taskCount, `instance ${item.instanceId} user task count`).toBe(1)
      }
    } finally {
      for (const instanceId of instanceIds) {
        await cancelWorkflowInstanceIfExists(request, token, instanceId)
      }
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })

  test('a failing async activity still fails the instance without creating a user task', async ({ request }) => {
    test.skip(IS_STANDALONE_APP, 'Async resume needs the workflow-activities worker (AUTO_SPAWN_WORKERS=false in standalone)')
    test.setTimeout(120_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const workflowId = `qa-wf-8693-fail-${stamp}`
    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      definitionId = await createWorkflowDefinitionFixture(request, token, {
        workflowId,
        workflowName: `QA TC-WF-8693 async fail ${stamp}`,
        version: 1,
        enabled: true,
        definition: {
          interpolation: 'lenient',
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            {
              stepId: 'approval',
              stepName: 'Pending Approval',
              stepType: 'USER_TASK',
              userTaskConfig: { assignedTo: 'admin' },
            },
            { stepId: 'end', stepName: 'Complete', stepType: 'END' },
          ],
          transitions: [
            {
              transitionId: 'start_to_approval',
              fromStepId: 'start',
              toStepId: 'approval',
              trigger: 'auto',
              activities: [
                {
                  activityId: 'emit_ok',
                  activityName: 'Emit OK',
                  activityType: 'EMIT_EVENT',
                  async: true,
                  config: {
                    eventName: 'workflows.example.approval_requested',
                    payload: { requestId: `QA-WF-8693-FAIL-${stamp}` },
                  },
                },
                {
                  activityId: 'emit_bad',
                  activityName: 'Emit Bad',
                  activityType: 'EMIT_EVENT',
                  async: true,
                  config: {
                    eventName: 'workflows.example.approval_requested',
                    payload: {
                      requestId: '{{context.missing_required_value}}',
                      tenantId: 'authored-tenant',
                    },
                  },
                },
              ],
            },
            { transitionId: 'approval_to_end', fromStepId: 'approval', toStepId: 'end', trigger: 'manual' },
          ],
        },
      })

      instanceId = await startWorkflowInstanceFixture(request, token, { workflowId, initialContext: {} })

      const settled = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => SETTLED_STATUSES.has(instance.status ?? ''),
        { timeoutMs: 60_000 },
      )
      expect(settled?.status).toBe('FAILED')

      const tasksRes = await apiRequest(
        request,
        'GET',
        `/api/workflows/tasks?workflowInstanceId=${encodeURIComponent(instanceId)}`,
        { token },
      )
      const tasksBody = await readJsonSafe<{ data?: Array<unknown> }>(tasksRes)
      expect(tasksRes.status()).toBe(200)
      expect(Array.isArray(tasksBody?.data) ? tasksBody.data : []).toHaveLength(0)
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })
})
