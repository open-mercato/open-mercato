import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/modules/core/__integration__/helpers/workflowsFixtures'

/**
 * TC-WF-7929: Synchronous WAIT activities must not sleep past the Postgres
 * `idle_in_transaction_session_timeout` (#7929).
 *
 * - A non-last sync WAIT longer than the safe inline limit fails immediately
 *   with an actionable refusal instead of sitting idle in transaction until
 *   Postgres reaps the connection (and follow-up activities never run).
 * - A sync WAIT inside an AUTOMATED step longer than the safe inline limit
 *   likewise fails immediately with an actionable refusal.
 * - A sync WAIT ending its transition longer than the inline threshold is
 *   queued and parks the run in WAITING_FOR_ACTIVITIES.
 */

type InstanceDetail = {
  status?: string
  errorMessage?: string | null
  context?: Record<string, unknown> | null
}

async function cancelParkedInstanceIfNeeded(
  request: APIRequestContext,
  token: string,
  instanceId: string | null,
  status?: string,
): Promise<void> {
  if (!instanceId) return
  if (status === 'WAITING_FOR_ACTIVITIES') {
    // Single-instance POST /cancel only accepts RUNNING/PAUSED; bulk-replay
    // supports cancelling WAITING_FOR_ACTIVITIES instances.
    await apiRequest(request, 'POST', '/api/workflows/instances/bulk-replay', {
      token,
      data: { action: 'cancel', ids: [instanceId] },
    }).catch(() => undefined)
    await pollWorkflowInstance(
      request,
      token,
      instanceId,
      (data) => data.status === 'CANCELLED',
      { timeoutMs: 5_000, onTimeout: 'returnLast' },
    ).catch(() => undefined)
    return
  }
  await cancelWorkflowInstanceIfExists(request, token, instanceId)
}

async function runDefinition(
  request: APIRequestContext,
  token: string,
  workflowId: string,
  definition: Record<string, unknown>,
  terminalStatuses: string[],
): Promise<InstanceDetail> {
  let definitionId: string | null = null
  let instanceId: string | null = null
  let lastStatus: string | undefined
  try {
    definitionId = await createWorkflowDefinitionFixture(request, token, {
      workflowId,
      workflowName: `QA ${workflowId}`,
      version: 1,
      enabled: true,
      definition,
    })
    instanceId = await startWorkflowInstanceFixture(request, token, {
      workflowId,
      initialContext: {},
    })
    const result = await pollWorkflowInstance(
      request,
      token,
      instanceId,
      (data) => terminalStatuses.includes(String(data.status ?? '')),
      { timeoutMs: 10_000 },
    )
    lastStatus = result?.status
    return (result ?? {}) as InstanceDetail
  } finally {
    await cancelParkedInstanceIfNeeded(request, token, instanceId, lastStatus)
    await deleteWorkflowDefinitionIfExists(request, token, definitionId)
  }
}

test.describe('TC-WF-7929: Sync WAIT respects idle_in_transaction_session_timeout', () => {
  test('refuses a non-last sync WAIT past the idle-in-transaction limit immediately', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const workflowId = `qa-wf-7929-non-last-${Date.now()}`

    const startedAt = Date.now()
    const detail = await runDefinition(
      request,
      token,
      workflowId,
      {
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
                activityId: 'hold',
                activityName: 'Hold',
                activityType: 'WAIT',
                async: false,
                config: { duration: 'PT130S' },
              },
              {
                activityId: 'flag',
                activityName: 'Flag',
                activityType: 'SET_VARIABLE',
                config: { assignments: [{ path: 'afterWait', value: true }] },
              },
            ],
          },
        ],
      },
      ['FAILED', 'COMPLETED'],
    )

    expect(Date.now() - startedAt).toBeLessThan(25_000)
    expect(detail.status).toBe('FAILED')
    expect(detail.errorMessage ?? '').toContain('cannot be slept in-process')
    expect(detail.errorMessage ?? '').toContain('idle_in_transaction_session_timeout=')
    expect(detail.context?.afterWait).toBeUndefined()
  })

  test('refuses a sync WAIT inside an AUTOMATED step past the idle-in-transaction limit immediately', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const workflowId = `qa-wf-7929-automated-${Date.now()}`

    const startedAt = Date.now()
    const detail = await runDefinition(
      request,
      token,
      workflowId,
      {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          {
            stepId: 'auto',
            stepName: 'Automated Wait',
            stepType: 'AUTOMATED',
            activities: [
              {
                activityId: 'hold',
                activityName: 'Hold',
                activityType: 'WAIT',
                async: false,
                config: { duration: 'PT3M' },
              },
            ],
          },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          { transitionId: 'start-to-auto', fromStepId: 'start', toStepId: 'auto', trigger: 'auto' },
          { transitionId: 'auto-to-end', fromStepId: 'auto', toStepId: 'end', trigger: 'auto' },
        ],
      },
      ['FAILED', 'COMPLETED'],
    )

    expect(Date.now() - startedAt).toBeLessThan(25_000)
    expect(detail.status).toBe('FAILED')
    expect(detail.errorMessage ?? '').toContain('cannot be slept in-process')
    expect(detail.errorMessage ?? '').toContain('idle_in_transaction_session_timeout=')
  })

  test('queues a sync WAIT ending its transition instead of sleeping inline past the threshold', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const workflowId = `qa-wf-7929-tail-wait-${Date.now()}`

    const detail = await runDefinition(
      request,
      token,
      workflowId,
      {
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
                activityId: 'hold',
                activityName: 'Hold',
                activityType: 'WAIT',
                async: false,
                config: { duration: 'PT65S' },
              },
            ],
          },
        ],
      },
      ['WAITING_FOR_ACTIVITIES', 'FAILED', 'COMPLETED'],
    )

    expect(detail.status).toBe('WAITING_FOR_ACTIVITIES')
  })
})
