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
import { WorkflowBranchInstance, WorkflowDefinition, WorkflowInstance } from '../../data/entities'

const mockExecuteActivities = jest.fn()
const mockReconcileWorkflowAfterActivities = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))
jest.mock('../activity-executor', () => ({
  executeActivities: (...args: unknown[]) => mockExecuteActivities(...args),
}))
jest.mock('../workflow-executor', () => ({
  reconcileWorkflowAfterActivities: (...args: unknown[]) => mockReconcileWorkflowAfterActivities(...args),
}))
jest.mock('../step-handler', () => ({
  executeStep: jest.fn(),
}))
jest.mock('../../../business_rules/lib/rule-evaluator', () => ({}))

import { branchToken } from '../execution-token'
import { executeTransition, executeTransitionForToken } from '../transition-handler'

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'
const BRANCH_ID = '55555555-5555-4555-8555-555555555555'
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

  const branch = {
    id: BRANCH_ID,
    workflowInstanceId: INSTANCE_ID,
    branchKey: 'branch-a',
    status: 'ACTIVE',
    currentStepId: 'start',
    contextNamespace: {},
    pendingTransition: null,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    updatedAt: new Date(),
  } as unknown as WorkflowBranchInstance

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

  return { instance, branch, definition }
}

function makeEm(definition: WorkflowDefinition, transactionContext: unknown, useIsInTransaction = true): EntityManager {
  const em = {
    findOne: jest.fn(async (entity: unknown) => (entity === WorkflowDefinition ? definition : null)),
    create: jest.fn((_entity: unknown, payload: unknown) => payload),
    persist: jest.fn(() => em),
    flush: jest.fn(async () => undefined),
    ...(useIsInTransaction ? { isInTransaction: jest.fn(() => Boolean(transactionContext)) } : {}),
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
    mockReconcileWorkflowAfterActivities.mockReset()
    mockReportError.mockReset()
  })

  test('reconciles immediately outside a transaction and reports pausedForActivities: false when resumed', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockReconcileWorkflowAfterActivities.mockResolvedValueOnce({ outcome: 'resumed', waitCleared: true })

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(instance.status).toBe('WAITING_FOR_ACTIVITIES')
    expect(em.flush).toHaveBeenCalled()
    expect(mockReconcileWorkflowAfterActivities).toHaveBeenCalledTimes(1)
    expect(mockReconcileWorkflowAfterActivities).toHaveBeenCalledWith(em, container, INSTANCE_ID, null)
    expect(result).toMatchObject({ success: true, pausedForActivities: false })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('reports pausedForActivities: false when immediate reconcile marks the run FAILED', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockReconcileWorkflowAfterActivities.mockResolvedValueOnce({ outcome: 'failed', waitCleared: true })

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(result).toMatchObject({ success: true, pausedForActivities: false })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('reports pausedForActivities: false when a worker resumed between flush and reconcile', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockReconcileWorkflowAfterActivities.mockResolvedValueOnce({ outcome: 'not_waiting', waitCleared: false })

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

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

    expect(mockReconcileWorkflowAfterActivities).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: true, pausedForActivities: true })
  })

  test('skips immediate reconcile when no pending job ids were returned', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockExecuteActivities.mockResolvedValueOnce([
      { activityId: 'notify', activityType: 'SEND_EMAIL', success: true, async: true, retryCount: 0, executionTimeMs: 0 },
    ])

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(mockReconcileWorkflowAfterActivities).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: true, pausedForActivities: true })
  })

  test('keeps pausedForActivities: true when activities are still pending', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined, false)
    mockReconcileWorkflowAfterActivities.mockResolvedValueOnce({ outcome: 'pending', waitCleared: false })

    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })

    expect(result).toMatchObject({ success: true, pausedForActivities: true })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('honors branch reconcile outcome outside a transaction', async () => {
    const { instance, branch, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    mockReconcileWorkflowAfterActivities
      .mockResolvedValueOnce({ outcome: 'resumed', waitCleared: true })
      .mockResolvedValueOnce({ outcome: 'pending', waitCleared: false })

    const resumed = await executeTransitionForToken(em, container, branchToken(instance, branch), 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })
    expect(mockReconcileWorkflowAfterActivities).toHaveBeenCalledWith(em, container, INSTANCE_ID, BRANCH_ID)
    expect(resumed).toMatchObject({ success: true, pausedForActivities: false })

    const stillPending = await executeTransitionForToken(em, container, branchToken(instance, branch), 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })
    expect(stillPending).toMatchObject({ success: true, pausedForActivities: true })
  })

  test('reports pre-commit and post-commit reconcile errors with accurate pausedForActivities', async () => {
    const { instance, definition } = makeFixtures()
    const em = makeEm(definition, undefined)
    const preCommitError = new Error('connection reset')
    const postCommitError = new Error('downstream execution failed')
    mockReconcileWorkflowAfterActivities
      .mockResolvedValueOnce({ outcome: 'error', waitCleared: false, error: preCommitError })
      .mockResolvedValueOnce({ outcome: 'resumed', waitCleared: true, error: postCommitError })

    const pre = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })
    expect(pre).toMatchObject({ success: true, pausedForActivities: true })
    expect(mockReportError).toHaveBeenCalledWith(preCommitError, {
      module: 'workflows',
      code: 'workflows.async_activity_reconcile_failed',
    })

    const post = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: 'user-1',
    })
    expect(post).toMatchObject({ success: true, pausedForActivities: false })
    expect(mockReportError).toHaveBeenCalledWith(postCommitError, {
      module: 'workflows',
      code: 'workflows.async_activity_reconcile_failed',
    })
  })
})
