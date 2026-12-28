import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  listWorkflowInstanceEvents,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-13993 [P0] (API / Security): parallel retries or step reruns of a FAILED
 * workflow instance must never reopen the run more than once or repeat queued
 * async activities.
 *
 * Covers:
 * - Parallel `POST /api/workflows/instances/[id]/retry` (8 concurrent requests)
 *   on a FAILED run whose cause was fixed: exactly 1 returns 200, the remaining
 *   7 are rejected (409/400), the queued async activity completes once, and the
 *   run completes once with `retryCount === 1`.
 * - Sequential control: retrying the already-COMPLETED run returns 400 and does
 *   not re-execute any activity.
 * - Parallel `POST /api/workflows/instances/[id]/rerun-step` (6 concurrent
 *   requests) on a FAILED run: exactly 1 returns 200, the remaining 5 return
 *   409, and exactly 1 `STEP_RERUN` event is recorded.
 */
export const integrationMeta = { dependsOnModules: ['workflows'] }

function buildRetryRaceDefinition(workflowId: string, stamp: string, fixedActivity: Record<string, unknown> | null) {
  return {
    workflowId,
    workflowName: `QA 13993 Parallel Retry Race ${stamp}`,
    version: 1,
    enabled: true,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        { stepId: 'work', stepName: 'Work', stepType: 'AUTOMATED' },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 'start-to-work', fromStepId: 'start', toStepId: 'work', trigger: 'auto' },
        {
          transitionId: 'work-to-end',
          fromStepId: 'work',
          toStepId: 'end',
          trigger: 'auto',
          activities: [
            fixedActivity ?? {
              activityId: 'failing-fn',
              activityName: 'Failing Function',
              activityType: 'EXECUTE_FUNCTION',
              config: { functionName: `qa.nonexistent.13993.${stamp}` },
            },
          ],
        },
      ],
    },
  }
}

test.describe('TC-WF-13993: parallel retry and rerun-step race on FAILED workflow runs', () => {
  test('parallel retries elect exactly one winner, run queued async activities once, and reject a sequential follow-up with 400', async ({
    request,
  }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 10)
    const workflowId = `qa-wf-13993-retry-${stamp}`
    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      // 1. Start with a failing activity so the run genuinely lands in FAILED at `work`.
      definitionId = await createWorkflowDefinitionFixture(
        request,
        token,
        buildRetryRaceDefinition(workflowId, stamp, null),
      )

      instanceId = await startWorkflowInstanceFixture(request, token, {
        workflowId,
        version: 1,
        initialContext: { marker: stamp },
      })

      const failed = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (inst) => inst.status === 'FAILED',
        { timeoutMs: 15_000 },
      )
      expect(failed?.status).toBe('FAILED')

      // 2. Fix the cause in place (non-structural activity update on a non-active run)
      //    using a queued async activity so duplicate reopenings would enqueue duplicate jobs.
      const fixedPayload = buildRetryRaceDefinition(workflowId, stamp, {
        activityId: 'queued_notify',
        activityName: 'Queued Notify',
        activityType: 'EMIT_EVENT',
        async: true,
        config: {
          eventName: 'workflows.example.approval_requested',
          payload: { marker: '{{context.marker}}' },
        },
      })
      const updateRes = await apiRequest(
        request,
        'PUT',
        `/api/workflows/definitions/${encodeURIComponent(definitionId)}`,
        { token, data: { definition: fixedPayload.definition } },
      )
      expect(updateRes.status(), `PUT definition should succeed (got ${updateRes.status()})`).toBe(200)

      // 3. Fire 8 parallel retry requests against the same FAILED instance.
      const responses = await Promise.all(
        Array.from({ length: 8 }, () =>
          apiRequest(request, 'POST', `/api/workflows/instances/${encodeURIComponent(instanceId!)}/retry`, { token }),
        ),
      )
      const statuses = responses.map((res) => res.status())
      const succeeded = statuses.filter((status) => status === 200)
      const rejected = statuses.filter((status) => status === 409 || status === 400)

      expect(succeeded, `Expected exactly 1 retry to return 200, got statuses: ${JSON.stringify(statuses)}`).toHaveLength(1)
      expect(rejected, `Expected remaining 7 retries to return 409 or 400, got statuses: ${JSON.stringify(statuses)}`).toHaveLength(7)

      // 4. Let the queued async activity finish and confirm exactly one execution and completion.
      await drainIntegrationQueue('workflow-activities')
      const completed = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (inst) => inst.status === 'COMPLETED' || inst.status === 'FAILED',
        { timeoutMs: 20_000, intervalMs: 250 },
      )
      expect(completed?.status).toBe('COMPLETED')
      expect(completed?.retryCount).toBe(1)

      const completedEvents = await listWorkflowInstanceEvents(request, token, instanceId, {
        eventType: 'WORKFLOW_COMPLETED',
      })
      expect(completedEvents).toHaveLength(1)

      const activityCompletedEvents = await listWorkflowInstanceEvents(request, token, instanceId, {
        eventType: 'ACTIVITY_COMPLETED',
      })
      const queuedCompletions = activityCompletedEvents.filter(
        (evt) => evt.eventData?.activityId === 'queued_notify',
      )
      expect(queuedCompletions).toHaveLength(1)

      // 5. Control: a sequential retry after completion must return 400 and not re-run anything.
      const sequentialRetry = await apiRequest(
        request,
        'POST',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/retry`,
        { token },
      )
      expect(sequentialRetry.status()).toBe(400)
      const sequentialBody = await readJsonSafe<{ error?: string }>(sequentialRetry)
      expect(sequentialBody?.error).toBeTruthy()

      const completedEventsAfterControl = await listWorkflowInstanceEvents(request, token, instanceId, {
        eventType: 'WORKFLOW_COMPLETED',
      })
      expect(completedEventsAfterControl).toHaveLength(1)
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })

  test('parallel rerun-step requests on a FAILED run elect one winner and audit once', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 10)
    const workflowId = `qa-wf-13993-rerun-${stamp}`
    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      definitionId = await createWorkflowDefinitionFixture(
        request,
        token,
        buildRetryRaceDefinition(workflowId, stamp, null),
      )

      instanceId = await startWorkflowInstanceFixture(request, token, {
        workflowId,
        version: 1,
        initialContext: { marker: stamp },
      })

      const failed = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (inst) => inst.status === 'FAILED',
        { timeoutMs: 15_000 },
      )
      expect(failed?.status).toBe('FAILED')

      const fixedPayload = buildRetryRaceDefinition(workflowId, stamp, {
        activityId: 'set_done',
        activityName: 'Set Done',
        activityType: 'SET_VARIABLE',
        config: { assignments: [{ path: 'retried', value: true }] },
      })
      const updateRes = await apiRequest(
        request,
        'PUT',
        `/api/workflows/definitions/${encodeURIComponent(definitionId)}`,
        { token, data: { definition: fixedPayload.definition } },
      )
      expect(updateRes.status()).toBe(200)

      const responses = await Promise.all(
        Array.from({ length: 6 }, () =>
          apiRequest(request, 'POST', `/api/workflows/instances/${encodeURIComponent(instanceId!)}/rerun-step`, {
            token,
            data: { stepId: 'work' },
          }),
        ),
      )
      const statuses = responses.map((res) => res.status())
      expect(statuses.filter((status) => status === 200), `Statuses: ${JSON.stringify(statuses)}`).toHaveLength(1)
      expect(statuses.filter((status) => status === 409), `Statuses: ${JSON.stringify(statuses)}`).toHaveLength(5)

      const completed = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (inst) => inst.status === 'COMPLETED' || inst.status === 'FAILED',
        { timeoutMs: 15_000 },
      )
      expect(completed?.status).toBe('COMPLETED')
      expect(completed?.retryCount).toBe(1)

      const rerunEvents = await listWorkflowInstanceEvents(request, token, instanceId, {
        eventType: 'STEP_RERUN',
      })
      expect(rerunEvents).toHaveLength(1)

      const completedEvents = await listWorkflowInstanceEvents(request, token, instanceId, {
        eventType: 'WORKFLOW_COMPLETED',
      })
      expect(completedEvents).toHaveLength(1)
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })
})
