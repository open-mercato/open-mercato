/** @jest-environment node */

const mockLoggerInstance = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  child: jest.fn(),
}
mockLoggerInstance.child.mockImplementation(() => mockLoggerInstance)

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => mockLoggerInstance),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('../../lib/event-logger', () => ({
  logWorkflowEvent: jest.fn(async () => undefined),
}))

jest.mock('../../lib/workflow-executor', () => ({
  resumeWorkflowAfterActivities: jest.fn(async () => undefined),
}))

import { EntityManager } from '@mikro-orm/core'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { WorkflowEvent, WorkflowInstance } from '../../data/entities'
import handleWorkflowActivityJob from '../workflow-activities.worker'
import { CallApiRefusalError } from '../../lib/activity-executor'
import { registerActivityType } from '../../lib/activity-registry'
import { createActivityWorkerHandler } from '../../lib/activity-worker-handler'
import { logWorkflowEvent } from '../../lib/event-logger'
import { resumeWorkflowAfterActivities } from '../../lib/workflow-executor'
import type { WorkflowActivityJob, WorkflowActivityJobActivity } from '../../lib/activity-queue-types'

const mockLogWorkflowEvent = logWorkflowEvent as jest.MockedFunction<typeof logWorkflowEvent>
const mockExecute = jest.fn<Promise<never>, []>()

registerActivityType({
  id: 'TEST_ASYNC_FAILURE',
  icon: 'Ban',
  i18nKey: 'workflows.activities.types.TEST_ASYNC_FAILURE',
  configSchema: z.object({}),
  form: [],
  execute: mockExecute,
  async: { capable: true },
})

describe('workflow-activities worker (registry dispatch)', () => {
  let mockEm: jest.Mocked<EntityManager>
  let mockInstance: WorkflowInstance
  let resolvables: Record<string, unknown>

  const makeCtx = (): JobContext & { resolve: <T = unknown>(name: string) => T } => ({
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: 'workflow-activities',
    resolve: <T = unknown>(name: string): T => {
      if (name in resolvables) return resolvables[name] as T
      throw new Error(`not registered: ${name}`)
    },
  })

  const makePayload = (overrides: Partial<WorkflowActivityJobActivity>): WorkflowActivityJobActivity => ({
    workflowInstanceId: 'instance-1',
    stepInstanceId: 'step-instance-1',
    activityId: 'activity-1',
    activityName: 'Test Activity',
    activityType: 'SEND_EMAIL',
    activityConfig: {},
    workflowContext: {},
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    ...overrides,
  })

  const makeJob = (payload: WorkflowActivityJob): QueuedJob<WorkflowActivityJob> => ({
    id: 'job-1',
    payload,
    createdAt: new Date().toISOString(),
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockReportError.mockReset()

    mockInstance = {
      id: 'instance-1',
      definitionId: 'definition-1',
      workflowId: 'test-workflow',
      version: 1,
      currentStepId: 'step-1',
      status: 'WAITING_FOR_ACTIVITIES',
      context: { _pendingAsyncActivities: [{ jobId: 'job-1' }] },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    } as WorkflowInstance

    mockEm = {
      findOne: jest.fn(async (entity: unknown) => entity === WorkflowEvent ? null : mockInstance),
    } as unknown as jest.Mocked<EntityManager>

    resolvables = { em: mockEm }
  })

  test.each(['CANCELLED', 'FAILED', 'COMPLETED', 'RUNNING'] as const)('does not deliver to %s runs', async status => {
    mockInstance.status = status
    await handleWorkflowActivityJob(makeJob(makePayload({ activityType: 'TEST_ASYNC_FAILURE' })), makeCtx())
    expect(mockExecute).not.toHaveBeenCalled()
  })

  test('does not deliver an obsolete job or repeat a completed activity', async () => {
    mockInstance.context = { _pendingAsyncActivities: [{ jobId: 'other' }] }
    const job = makeJob(makePayload({ activityType: 'TEST_ASYNC_FAILURE' }))
    await handleWorkflowActivityJob(job, makeCtx())
    expect(resumeWorkflowAfterActivities).not.toHaveBeenCalled()
    mockInstance.context = { _pendingAsyncActivities: [{ jobId: 'job-1' }] }
    mockEm.findOne.mockResolvedValueOnce(mockInstance).mockResolvedValueOnce({
      eventType: 'ACTIVITY_COMPLETED', eventData: { jobId: 'job-1' },
    })
    await handleWorkflowActivityJob(job, makeCtx())
    expect(mockExecute).not.toHaveBeenCalled()
    expect(resumeWorkflowAfterActivities).toHaveBeenCalledTimes(1)
  })

  test('dispatches SEND_EMAIL through the registry', async () => {
    const send = jest.fn(async () => undefined)
    resolvables.emailService = { send }

    await handleWorkflowActivityJob(
      makeJob(
        makePayload({
          activityType: 'SEND_EMAIL',
          activityConfig: { to: 'user@example.com', subject: 'Hello', body: 'Hi' },
        })
      ),
      makeCtx()
    )

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'user@example.com', subject: 'Hello' })
    )
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        eventType: 'ACTIVITY_COMPLETED',
        eventData: expect.objectContaining({
          output: expect.objectContaining({ sent: true, via: 'emailService' }),
        }),
      })
    )
  })

  test('refuses SET_VARIABLE with the registry non-capable reason', async () => {
    await expect(
      handleWorkflowActivityJob(
        makeJob(
          makePayload({
            activityType: 'SET_VARIABLE',
            activityConfig: { assignments: [{ path: 'customer.priority', value: 'high' }] },
          })
        ),
        makeCtx()
      )
    ).rejects.toThrow(
      'Activity type SET_VARIABLE cannot run asynchronously (asyncResumeMergeDoesNotApplyAssignments)'
    )
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ eventType: 'ACTIVITY_FAILED' })
    )
  })

  test('rejects an unknown activity type', async () => {
    await expect(
      handleWorkflowActivityJob(
        makeJob(makePayload({ activityType: 'UNKNOWN_TYPE' })),
        makeCtx()
      )
    ).rejects.toThrow('Unsupported activity type: UNKNOWN_TYPE')
  })

  describe.each(['auto-discovered worker', 'CLI worker'])('%s failures', (worker) => {
    const run = (
      overrides: Partial<WorkflowActivityJobActivity> = {},
      attemptNumber = 1,
    ) => {
      const ctx = { ...makeCtx(), attemptNumber }
      const job = makeJob(makePayload({
        activityType: 'TEST_ASYNC_FAILURE',
        retryPolicy: {
          maxAttempts: 3,
          initialIntervalMs: 100,
          backoffCoefficient: 2,
          maxIntervalMs: 1000,
        },
        ...overrides,
      }))
      if (worker === 'auto-discovered worker') return handleWorkflowActivityJob(job, ctx)
      return createActivityWorkerHandler(mockEm, ctx as unknown as AwilixContainer)(job, ctx)
    }

    test.each([
      ['instance', undefined],
      ['branch', 'branch-1'],
    ])('routes a typed refusal for the %s on the first attempt', async (_scope, branchInstanceId) => {
      if (branchInstanceId) {
        mockInstance.status = 'FORKED'
        mockEm.findOne.mockResolvedValueOnce(mockInstance).mockResolvedValueOnce(null).mockResolvedValueOnce({
          status: 'WAITING_FOR_ACTIVITIES', contextNamespace: { _pendingAsyncActivities: [{ jobId: 'job-1' }] },
        })
      }
      const refusal = new CallApiRefusalError('Activity refused')
      mockExecute.mockRejectedValueOnce(refusal)

      await expect(run({ branchInstanceId })).resolves.toBeUndefined()

      expect(mockExecute).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(refusal, {
        module: 'workflows',
        code: 'workflows.call_api_refused',
      })
      expect(mockLogWorkflowEvent).toHaveBeenCalledTimes(1)
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(mockEm, expect.objectContaining({
        workflowInstanceId: 'instance-1',
        stepInstanceId: 'step-instance-1',
        branchInstanceId,
        eventType: 'ACTIVITY_FAILED',
        eventData: expect.objectContaining({
          async: true,
          jobId: 'job-1',
          attemptNumber: 1,
          error: 'Activity refused',
        }),
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
      }))
      expect(resumeWorkflowAfterActivities).toHaveBeenCalledTimes(1)
      expect(resumeWorkflowAfterActivities).toHaveBeenCalledWith(
        mockEm, expect.anything(), 'instance-1', branchInstanceId,
      )
    })

    test('acknowledges the refusal and resumes even when telemetry fails', async () => {
      mockExecute.mockRejectedValueOnce(new CallApiRefusalError('Activity refused'))
      mockReportError.mockImplementationOnce(() => { throw new Error('Telemetry unavailable') })

      await expect(run()).resolves.toBeUndefined()

      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(resumeWorkflowAfterActivities).toHaveBeenCalledTimes(1)
    })

    test('rethrows an untyped error even when its message matches a refusal', async () => {
      const error = new Error('Activity refused')
      mockExecute.mockRejectedValueOnce(error)

      await expect(run()).rejects.toBe(error)

      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ eventType: 'ACTIVITY_FAILED' }),
      )
      expect(resumeWorkflowAfterActivities).not.toHaveBeenCalled()
      expect(mockReportError).not.toHaveBeenCalled()
    })

    test('runs final-attempt workflow handling and still rethrows a transient error', async () => {
      const error = new Error('Service unavailable')
      mockExecute.mockRejectedValueOnce(error)

      await expect(run({}, 3)).rejects.toBe(error)

      expect(resumeWorkflowAfterActivities).toHaveBeenCalledTimes(1)
    })
  })
})
