/**
 * Unit tests for post-flush async-activity reconciliation in `executeTransition` (#8693).
 *
 * Unlocked callers (`signal-handler`, `task-handler`, `timer-handler`,
 * `condition-handler`) invoke `executeTransition` outside a database
 * transaction, so a fast worker can complete every enqueued job and see the
 * pre-flush RUNNING row before `em.flush()` commits WAITING_FOR_ACTIVITIES.
 */

import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { WorkflowDefinition, WorkflowInstance } from '../../data/entities'

const mockExecuteActivities = jest.fn()
const mockResumeWorkflowAfterActivities = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/telemetry', () => ({
  reportError: (...args: unknown[]) => mockReportError(...args),
}))
jest.mock('../activity-executor', () => ({
  executeActivities: (...args: unknown[]) => mockExecuteActivities(...args),
}))
jest.mock('../workflow-executor', () => ({
  resumeWorkflowAfterActivities: (...args: unknown[]) => mockResumeWorkflowAfterActivities(...args),
}))
jest.mock('../step-handler', () => ({
  executeStep: jest.fn(),
}))
jest.mock('../../../business_rules/lib/rule-evaluator', () => ({}))

import { executeTransition } from '../transition-handler'

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'
const DEFINITION_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const ORG_ID = '44444444-4444-4444-8444-444444444444'

function makeFixtures() {
  const instance = {
    id: INSTANCE_ID,
    definitionId: DEFINITION_ID,
    workflowId: 'wf-reconcile',
    version: 1,
    status: 'RUNNING',
    currentStepId: 'start',
    context: {},
    pendingTransition: null,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    updatedAt: new Date(),
  } as unknown as WorkflowInstance

  const definition = {
    id: DEFINITION_ID,
    workflowId: 'wf-reconcile',
    version: 1,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        { stepId: 'approval', stepName: 'Approval', stepType: 'USER_TASK' },
      ],
      transitions: [
        {
          transitionId: 'start_to_approval',
          fromStepId: 'start',
          toStepId: 'approval',
          trigger: 'auto',
          activities: [
            { activityId: 'notify', activityType: 'SEND_EMAIL', async: true, config: {} },
            { activityId: 'emit', activityType: 'EMIT_EVENT', async: true, config: {} },
          ],
        },
      ],
    },
  } as unknown as WorkflowDefinition

  return { instance, definition }
}

function makeEm(definition: WorkflowDefinition, transactionContext: unknown): EntityManager {
  const em = {
    findOne: jest.fn(async (entity: unknown) => (entity === WorkflowDefinition ? definition : null)),
    create: jest.fn((_entity: unknown, payload: unknown) => payload),
    persist: jest.fn(() => em),
    flush: jest.fn(async () => undefined),
    getContext: jest.fn(() => ({ getTransactionContext: () => transactionContext })),
  }
  return em as unknown as EntityManager
}

describe('executeTransition async-activity post-flush reconciliation (#8693)', () => {
  const container = { resolve: jest.fn() } as unknown as AwilixContainer

  beforeEach(() => {
    mockExecuteActivities.mockReset().mockResolvedValue([
      { activityId: 'notify', activityType: 'SEND_EMAIL', success: true, async: true, jobId: 'job-1', retryCount: 0, executionTimeMs: 0 },
      { activityId: 'emit', activityType: 'EMIT_EVENT', success: true, async: true, jobId: 'job-2', retryCount: 0, executionTimeMs: 0 },
    ])
    mockResumeWorkflowAfterActivities.mockReset()
    mockReportError.mockReset()
  })

  test('reconciles immediately outside a transaction and reports pausedForActivities: false when resumed', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockResumeWorkflowAfterActivities.mockResolvedValueOnce(undefined)

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(instance.status).toBe('WAITING_FOR_ACTIVITIES')
    expect(em.flush).toHaveBeenCalled()
    expect(mockResumeWorkflowAfterActivities).toHaveBeenCalledTimes(1)
    expect(mockResumeWorkflowAfterActivities).toHaveBeenCalledWith(em, container, INSTANCE_ID, null)
    expect(result).toMatchObject({ success: true, pausedForActivities: false })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('skips immediate reconcile inside an open transaction so the worker waits on the row lock', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, { txId: 'active-tx' })

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(mockResumeWorkflowAfterActivities).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: true, pausedForActivities: true })
  })

  test('keeps pausedForActivities: true when activities are still pending', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockResumeWorkflowAfterActivities.mockRejectedValueOnce(new Error('Activities still pending'))

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(result).toMatchObject({ success: true, pausedForActivities: true })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('treats an already-resumed race cleanly without reporting an error', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockResumeWorkflowAfterActivities.mockRejectedValueOnce(new Error('Workflow instance not waiting for activities'))

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(result).toMatchObject({ success: true, pausedForActivities: true })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('reports unexpected reconcile errors without discarding the committed wait state', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    const unexpected = new Error('connection reset')
    mockResumeWorkflowAfterActivities.mockRejectedValueOnce(unexpected)

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(result).toMatchObject({ success: true, pausedForActivities: true })
    expect(mockReportError).toHaveBeenCalledWith(unexpected, {
      module: 'workflows',
      code: 'workflows.async_activity_reconcile_failed',
    })
  })
})
