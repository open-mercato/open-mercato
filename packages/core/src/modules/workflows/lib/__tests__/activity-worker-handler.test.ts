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

jest.mock('../event-logger', () => ({
  logWorkflowEvent: jest.fn(async () => undefined),
}))

jest.mock('../workflow-executor', () => ({
  resumeWorkflowAfterActivities: jest.fn(async () => undefined),
}))

import { z } from 'zod'
import { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'
import '../../events'
import { WorkflowDefinition, WorkflowEvent, WorkflowInstance } from '../../data/entities'
import { createActivityWorkerHandler } from '../activity-worker-handler'
import { registerActivityType } from '../activity-registry'
import { logWorkflowEvent } from '../event-logger'
import type { WorkflowActivityJob, WorkflowActivityJobActivity } from '../activity-queue-types'

const mockLogWorkflowEvent = logWorkflowEvent as jest.MockedFunction<typeof logWorkflowEvent>

const slowCooperativeState = {
  capturedSignal: undefined as AbortSignal | undefined,
  cancelled: false,
}

registerActivityType({
  id: 'TEST_NOT_ASYNC',
  icon: 'Ban',
  i18nKey: 'workflows.activities.types.TEST_NOT_ASYNC',
  configSchema: z.object({}),
  form: [],
  execute: async () => ({ ok: true }),
  async: { capable: false, reason: 'requiresRequestScope' },
})

registerActivityType({
  id: 'TEST_SLOW_COOPERATIVE',
  icon: 'Clock',
  i18nKey: 'workflows.activities.types.TEST_SLOW_COOPERATIVE',
  configSchema: z.object({}),
  form: [],
  execute: async (_config, _ctx, deps) =>
    new Promise((resolve, reject) => {
      slowCooperativeState.capturedSignal = deps.signal
      const timerId = setTimeout(() => resolve({ ok: true }), 500)
      deps.signal?.addEventListener('abort', () => {
        clearTimeout(timerId)
        slowCooperativeState.cancelled = true
        reject(new DOMException('The operation was aborted', 'AbortError'))
      })
    }),
  async: { capable: true },
})

describe('Activity Worker Handler (registry dispatch)', () => {
  let mockEm: jest.Mocked<EntityManager>
  let mockContainer: jest.Mocked<AwilixContainer>
  let mockInstance: WorkflowInstance

  const jobCtx: JobContext = { jobId: 'job-1', attemptNumber: 1, queueName: 'workflow-activities' }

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
    slowCooperativeState.capturedSignal = undefined
    slowCooperativeState.cancelled = false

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

    mockContainer = {
      resolve: jest.fn(),
    } as unknown as jest.Mocked<AwilixContainer>
  })

  test('dispatches SEND_EMAIL through the registry', async () => {
    const send = jest.fn(async () => undefined)
    mockContainer.resolve.mockImplementation(((token: string) => {
      if (token === 'emailService') return { send }
      throw new Error(`not registered: ${token}`)
    }) as AwilixContainer['resolve'])

    const handler = createActivityWorkerHandler(mockEm, mockContainer)
    await handler(
      makeJob(
        makePayload({
          activityType: 'SEND_EMAIL',
          activityConfig: { to: 'user@example.com', subject: 'Hello', body: 'Hi' },
        })
      ),
      jobCtx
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

  test('dispatches EMIT_EVENT through the registry', async () => {
    const emitEvent = jest.fn(async () => undefined)
    mockContainer.resolve.mockImplementation(((token: string) => {
      if (token === 'eventBus') return { emitEvent }
      throw new Error(`not registered: ${token}`)
    }) as AwilixContainer['resolve'])

    const handler = createActivityWorkerHandler(mockEm, mockContainer)
    await handler(
      makeJob(
        makePayload({
          activityType: 'EMIT_EVENT',
          activityConfig: { eventName: 'workflows.example.approval_requested', payload: { id: '1' } },
        })
      ),
      jobCtx
    )

    expect(emitEvent).toHaveBeenCalledWith(
      'workflows.example.approval_requested',
      expect.objectContaining({ id: '1' }),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' })
    )
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ eventType: 'ACTIVITY_COMPLETED' })
    )
  })

  test('WAIT completes immediately without re-sleeping the delay', async () => {
    const handler = createActivityWorkerHandler(mockEm, mockContainer)
    const startedAt = Date.now()

    await handler(
      makeJob(
        makePayload({
          activityType: 'WAIT',
          activityConfig: { duration: 'PT2H' },
        })
      ),
      jobCtx
    )

    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        eventType: 'ACTIVITY_COMPLETED',
        eventData: expect.objectContaining({ output: { waited: true, async: true } }),
      })
    )
  })

  test('rejects a non-async-capable type with the registry reason', async () => {
    const handler = createActivityWorkerHandler(mockEm, mockContainer)

    await expect(
      handler(makeJob(makePayload({ activityType: 'TEST_NOT_ASYNC' })), jobCtx)
    ).rejects.toThrow(
      'Activity type TEST_NOT_ASYNC cannot run asynchronously (requiresRequestScope)'
    )
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ eventType: 'ACTIVITY_FAILED' })
    )
  })

  test('rejects an unknown activity type', async () => {
    const handler = createActivityWorkerHandler(mockEm, mockContainer)

    await expect(
      handler(makeJob(makePayload({ activityType: 'UNKNOWN_TYPE' })), jobCtx)
    ).rejects.toThrow('Unsupported activity type: UNKNOWN_TYPE')
  })

  test('aborts a slow activity when timeoutMs elapses (#5148 worker path)', async () => {
    const handler = createActivityWorkerHandler(mockEm, mockContainer)

    await expect(
      handler(
        makeJob(
          makePayload({
            activityType: 'TEST_SLOW_COOPERATIVE',
            timeoutMs: 20,
          })
        ),
        jobCtx
      )
    ).rejects.toThrow(/Activity timeout after 20ms/)

    expect(slowCooperativeState.capturedSignal?.aborted).toBe(true)
    expect(slowCooperativeState.cancelled).toBe(true)
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ eventType: 'ACTIVITY_FAILED' })
    )
  })

  test.each([
    {
      name: 'new deferred legacy template',
      queuedHeader: 'Bearer {{context.legacyToken}}',
      authoredHeader: 'Bearer {{context.legacyToken}}',
      succeeds: true,
    },
    {
      name: 'existing frozen legacy header',
      queuedHeader: 'Bearer queued-context-token',
      authoredHeader: 'Bearer {{context.legacyToken}}',
      succeeds: true,
    },
    {
      name: 'genuinely literal source definition',
      queuedHeader: 'Bearer queued-context-token',
      authoredHeader: 'Bearer queued-context-token',
      succeeds: false,
    },
    {
      name: 'frozen header that differs from queued context',
      queuedHeader: 'Bearer substituted-token',
      authoredHeader: 'Bearer {{context.legacyToken}}',
      succeeds: false,
    },
  ])('handles $name through the queued activity boundary', async ({ queuedHeader, authoredHeader, succeeds }) => {
    const originalFetch = global.fetch
    const originalAllowPrivate = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
    const fetchWebhook = jest.fn(async () => new Response('complete'))
    global.fetch = fetchWebhook
    process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = '1'
    const definition = {
      id: 'definition-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      definition: {
        steps: [],
        transitions: [{
          transitionId: 'transition-1',
          activities: [{
            activityId: 'activity-1',
            activityType: 'CALL_WEBHOOK',
            config: { url: 'https://example.com/webhook', headers: { Authorization: authoredHeader } },
          }],
        }],
      },
    } as unknown as WorkflowDefinition
    mockEm.findOne.mockImplementation((async (entity: unknown) => {
      if (entity === WorkflowEvent) return null
      if (entity === WorkflowDefinition) return definition
      return mockInstance
    }) as EntityManager['findOne'])
    try {
      const handler = createActivityWorkerHandler(mockEm, mockContainer)
      const pending = handler(makeJob(makePayload({
        activityType: 'CALL_WEBHOOK',
        transitionId: 'transition-1',
        activityConfig: {
          url: 'https://example.com/webhook',
          headers: { Authorization: queuedHeader },
          body: { opaque: '{{context.mustRemainFrozen}}' },
          legacyHeaderTrusted: true,
        },
        workflowContext: { legacyToken: 'queued-context-token' },
      })), jobCtx)
      if (succeeds) {
        await expect(pending).resolves.toBeUndefined()
        expect(fetchWebhook).toHaveBeenCalledWith('https://example.com/webhook', expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer queued-context-token' }),
          body: JSON.stringify({ opaque: '{{context.mustRemainFrozen}}' }),
        }))
      } else {
        await expect(pending).rejects.toThrow('cannot store a literal secret')
        expect(fetchWebhook).not.toHaveBeenCalled()
      }
      if (queuedHeader !== 'Bearer {{context.legacyToken}}') {
        expect(mockEm.findOne).toHaveBeenCalledWith(WorkflowDefinition, {
          id: 'definition-1', tenantId: 'tenant-1', organizationId: 'org-1',
        })
      }
    } finally {
      global.fetch = originalFetch
      if (originalAllowPrivate === undefined) delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      else process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = originalAllowPrivate
    }
  })

  test('honors a webhook timeout longer than the 30-second default in the worker', async () => {
    jest.useFakeTimers()
    const originalFetch = global.fetch
    const originalAllowPrivate = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
    process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = '1'
    global.fetch = jest.fn(() => new Promise<Response>((resolve) => {
      setTimeout(() => resolve(new Response('complete')), 60000)
    }))
    try {
      const handler = createActivityWorkerHandler(mockEm, mockContainer)
      const pending = handler(makeJob(makePayload({
        activityType: 'CALL_WEBHOOK',
        activityConfig: { url: 'https://example.com/webhook' },
        timeoutMs: 120000,
      })), jobCtx)
      const assertion = expect(pending).resolves.toBeUndefined()

      await jest.advanceTimersByTimeAsync(60000)

      await assertion
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(mockEm, expect.objectContaining({
        eventType: 'ACTIVITY_COMPLETED',
        eventData: expect.objectContaining({ output: expect.objectContaining({ result: 'complete' }) }),
      }))
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      global.fetch = originalFetch
      if (originalAllowPrivate === undefined) delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      else process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = originalAllowPrivate
      jest.useRealTimers()
    }
  })

  test('forwards branchInstanceId to fireTimer for kind: timer payloads', async () => {
    const timerHandler = await import('../timer-handler')
    const fireTimerSpy = jest.spyOn(timerHandler, 'fireTimer').mockResolvedValueOnce(undefined)
    try {
      const handler = createActivityWorkerHandler(mockEm, mockContainer)
      await handler(
        {
          id: 'job-timer-1',
          payload: {
            kind: 'timer',
            workflowInstanceId: 'inst-1',
            stepInstanceId: 'step-1',
            branchInstanceId: 'branch-1',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            userId: 'user-1',
          },
          createdAt: new Date().toISOString(),
        } as never,
        jobCtx,
      )

      expect(fireTimerSpy).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        expect.objectContaining({
          instanceId: 'inst-1',
          stepInstanceId: 'step-1',
          branchInstanceId: 'branch-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          userId: 'user-1',
        }),
      )
    } finally {
      fireTimerSpy.mockRestore()
    }
  })

  test('forwards fireAt to runTaskSlaJob for kind: task_sla payloads', async () => {
    const taskSla = await import('../task-sla')
    const runTaskSlaSpy = jest.spyOn(taskSla, 'runTaskSlaJob').mockResolvedValueOnce('reminded')
    try {
      const handler = createActivityWorkerHandler(mockEm, mockContainer)
      await handler(
        {
          id: 'job-sla-1',
          payload: {
            kind: 'task_sla',
            workflowInstanceId: 'inst-1',
            stepInstanceId: 'step-1',
            userTaskId: 'task-1',
            phase: 'reminder',
            deadlineAt: '2026-12-27T14:00:00.000Z',
            fireAt: '2026-12-27T13:00:00.000Z',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
          },
          createdAt: new Date().toISOString(),
        } as never,
        jobCtx,
      )

      expect(runTaskSlaSpy).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        expect.objectContaining({
          userTaskId: 'task-1',
          phase: 'reminder',
          deadlineAt: '2026-12-27T14:00:00.000Z',
          fireAt: '2026-12-27T13:00:00.000Z',
        }),
      )
    } finally {
      runTaskSlaSpy.mockRestore()
    }
  })

  test('binds normalized cache tenant during workflow activity execution, ignores metadata._tenant, and fails closed on conflicts', async () => {
    const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const observed: Array<string | null> = []

    const send = jest.fn(async () => {
      observed.push(getCurrentCacheTenant())
    })
    mockContainer.resolve.mockImplementation(((token: string) => {
      if (token === 'emailService') return { send }
      throw new Error(`not registered: ${token}`)
    }) as AwilixContainer['resolve'])

    const handler = createActivityWorkerHandler(mockEm, mockContainer)

    await runWithCacheTenant(tenantA, async () => {
      // Valid uppercase tenant UUID binds lowercase
      await handler(
        makeJob(makePayload({
          tenantId: ` ${tenantB.toUpperCase()} `,
          activityType: 'SEND_EMAIL',
          activityConfig: { to: 'user@example.com', subject: 'Hello', body: 'Hi' },
        })),
        jobCtx,
      )
      // Non-UUID payload + observability metadata._tenant must clear outer tenant to null
      await handler(
        {
          ...makeJob(makePayload({
            tenantId: 'tenant-1',
            activityType: 'SEND_EMAIL',
            activityConfig: { to: 'user@example.com', subject: 'Hello', body: 'Hi' },
          })),
          metadata: { _tenant: tenantB },
        },
        jobCtx,
      )
      // Conflicting metadata.tenantId vs payload.tenantId fails closed to null
      await handler(
        {
          ...makeJob(makePayload({
            tenantId: tenantB,
            activityType: 'SEND_EMAIL',
            activityConfig: { to: 'user@example.com', subject: 'Hello', body: 'Hi' },
          })),
          metadata: { tenantId: tenantA },
        },
        jobCtx,
      )
      expect(getCurrentCacheTenant()).toBe(tenantA)
    })

    expect(observed).toEqual([tenantB, null, null])
    expect(getCurrentCacheTenant()).toBeNull()
  })
})
