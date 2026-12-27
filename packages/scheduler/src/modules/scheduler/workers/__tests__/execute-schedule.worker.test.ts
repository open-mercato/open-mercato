import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { createQueue } from '@open-mercato/queue'
import { getQueueRedisConnectionOptions } from '@open-mercato/queue/factory'
import { ScheduledJob } from '../../data/entities'
import { registerSchedulerSafeCommands } from '../../lib/scheduler-safe-commands'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { finishScheduleExecution } from '../../lib/executionHistory'
import { readBullmqNextRun } from '../../lib/bullmqNextRun'
import executeScheduleWorker from '../execute-schedule.worker'

// Queue-target dispatch verifies module provenance against the live registry
// (#5213 B1): register the module that owns the fixture queue.
registerModules([
  {
    id: 'worker_test_module',
    workers: [
      {
        id: 'worker_test_module:workers:example',
        queue: 'example',
        concurrency: 1,
        handler: async () => {},
      },
    ],
  },
] as never)

delete process.env.QUEUE_STRATEGY

jest.mock('../../lib/executionHistory', () => ({
  beginScheduleExecution: jest.fn(async () => ({ runId: 'schedule-run', token: 'history-write-token' })),
  finishScheduleExecution: jest.fn(async () => undefined),
  pruneScheduleExecutionHistory: jest.fn(async () => undefined),
}))

jest.mock('../../lib/bullmqNextRun', () => ({
  readBullmqNextRun: jest.fn(),
}))

const mockCommandExecute = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  CommandBus: jest.fn().mockImplementation(() => ({
    execute: mockCommandExecute,
  })),
}))

jest.mock('@open-mercato/queue', () => ({
  createQueue: jest.fn(),
}), { virtual: true })

jest.mock('@open-mercato/queue/factory', () => ({
  ...jest.requireActual('@open-mercato/queue/factory'),
  getQueueRedisConnectionOptions: jest.fn(),
}))

const emitSchedulerEvent = jest.fn(async () => undefined)

jest.mock('../../events', () => ({
  emitSchedulerEvent: (...args: unknown[]) => emitSchedulerEvent(...(args as [])),
}))

const scheduleId = '11111111-1111-4111-8111-111111111111'

function buildCommandSchedule(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  const schedule = new ScheduledJob()
  schedule.id = scheduleId
  schedule.name = 'Scoped command'
  schedule.scopeType = 'organization'
  schedule.tenantId = 'tenant-a'
  schedule.organizationId = 'org-a'
  schedule.isEnabled = true
  schedule.targetType = 'command'
  schedule.targetCommand = 'scheduler.test.assert-tenant-scope'
  schedule.targetPayload = { checkedTenantId: 'tenant-b' }
  schedule.scheduleType = 'cron'
  schedule.scheduleValue = '* * * * *'
  schedule.timezone = 'UTC'
  schedule.sourceType = 'user'
  schedule.createdByUserId = 'user-a'
  schedule.createdAt = new Date('2026-01-01T00:00:00.000Z')
  schedule.updatedAt = new Date('2026-01-01T00:00:00.000Z')
  Object.assign(schedule, overrides)
  return schedule
}

function buildWorkerContext(schedule: ScheduledJob) {
  const execute = jest.fn(async () => ({ affectedRows: 1 }))
  const em = {
    getConnection: () => ({ execute }),
    findOne: jest.fn(async () => schedule),
    flush: jest.fn(async () => undefined),
  }
  const rbacService = {
    tenantHasFeature: jest.fn(async () => true),
    userHasAllFeatures: jest.fn(async () => true),
  }
  return {
    context: {
      jobId: 'worker-job-1',
      attemptNumber: 1,
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbacService
        throw new Error(`Unexpected dependency: ${name}`)
      }),
    },
    em,
    rbacService,
    execute,
  }
}

describe('executeScheduleWorker command scope', () => {
  beforeAll(() => {
    registerSchedulerSafeCommands([
      {
        commandId: 'scheduler.test.assert-tenant-scope',
        requiredFeatures: ['scheduler.jobs.manage'],
      },
    ])
  })

  afterEach(() => {
    mockCommandExecute.mockReset()
  })

  it('runs scheduled commands with schedule-bound tenant auth so command guards enforce tenant scope (#3899)', async () => {
    mockCommandExecute.mockImplementation(async (_commandId, { input, ctx }) => {
      ensureTenantScope(ctx, String((input as { checkedTenantId: string }).checkedTenantId))
      return { result: { ok: true }, logEntry: null }
    })

    const schedule = buildCommandSchedule()
    const { context, em } = buildWorkerContext(schedule)

    await expect(
      executeScheduleWorker(
        {
          id: 'queued-job-1',
          queue: 'scheduler-execution',
          payload: {
            scheduleId,
            tenantId: 'tenant-a',
            organizationId: 'org-a',
            scopeType: 'organization',
          },
          attempts: 0,
          createdAt: Date.now(),
        },
        context,
      ),
    ).rejects.toBeInstanceOf(CrudHttpError)

    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('executeScheduleWorker command actor attribution', () => {
  function runWorker(
    schedule: ScheduledJob,
    payloadOverrides: Record<string, unknown> = {},
    context = buildWorkerContext(schedule),
  ) {
    return {
      context,
      promise: executeScheduleWorker(
        {
          id: 'queued-job-1',
          queue: 'scheduler-execution',
          payload: {
            scheduleId,
            tenantId: schedule.tenantId,
            organizationId: schedule.organizationId,
            scopeType: schedule.scopeType,
            ...payloadOverrides,
          },
          attempts: 0,
          createdAt: Date.now(),
        },
        context.context,
      ),
    }
  }

  beforeEach(() => {
    mockCommandExecute.mockReset()
    emitSchedulerEvent.mockClear()
    mockCommandExecute.mockResolvedValue({ result: { ok: true }, logEntry: null })
  })

  it('runs a manual trigger as the user who triggered it, not the creator', async () => {
    const schedule = buildCommandSchedule({ createdByUserId: 'user-a' })
    const { context, promise } = runWorker(schedule, {
      triggerType: 'manual',
      triggeredByUserId: 'user-b',
    })
    await promise

    // The gate authorizes the identity that will execute...
    expect(context.rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'user-b',
      ['scheduler.jobs.manage'],
      { tenantId: 'tenant-a', organizationId: 'org-a' },
    )
    // ...and the command context carries that same identity.
    const [, { ctx }] = mockCommandExecute.mock.calls[0]
    expect(ctx.auth).toMatchObject({ sub: 'user-b', userId: 'user-b' })
    expect(finishScheduleExecution).toHaveBeenLastCalledWith(
      expect.anything(), schedule, { runId: 'schedule-run', token: 'history-write-token' }, 'completed', {},
    )
  })

  it('runs edited commands as the latest editor and checks the same identity', async () => {
    const schedule = buildCommandSchedule({ createdByUserId: 'user-a', updatedByUserId: 'user-b' })
    const { context, promise } = runWorker(schedule)
    await promise
    expect(context.rbacService.userHasAllFeatures).toHaveBeenCalledWith('user-b', expect.anything(), expect.anything())
    expect(mockCommandExecute.mock.calls[0][1].ctx.auth).toMatchObject({ sub: 'user-b', userId: 'user-b' })
  })

  it('keeps running an unattended run as the schedule creator', async () => {
    const schedule = buildCommandSchedule({ createdByUserId: 'user-a' })
    const { context, promise } = runWorker(schedule)
    await promise

    expect(context.rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'user-a',
      ['scheduler.jobs.manage'],
      { tenantId: 'tenant-a', organizationId: 'org-a' },
    )
    const [, { ctx }] = mockCommandExecute.mock.calls[0]
    expect(ctx.auth).toMatchObject({ sub: 'user-a', userId: 'user-a' })
  })

  it('ignores a triggering user carried on a scheduled (non-manual) run', async () => {
    const schedule = buildCommandSchedule({ createdByUserId: 'user-a' })
    const { context, promise } = runWorker(schedule, {
      triggerType: 'scheduled',
      triggeredByUserId: 'user-b',
    })
    await promise

    expect(context.rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'user-a',
      expect.anything(),
      expect.anything(),
    )
  })

  it('refuses a manual trigger whose triggering user lacks the target features, even when the creator holds them', async () => {
    const schedule = buildCommandSchedule({ createdByUserId: 'user-a' })
    const context = buildWorkerContext(schedule)
    context.rbacService.userHasAllFeatures.mockImplementation(async (userId: string) => userId === 'user-a')

    const { promise } = runWorker(schedule, { triggerType: 'manual', triggeredByUserId: 'user-b' }, context)

    // The refusal is permanent, so it ends the job rather than throwing: a throw
    // is indistinguishable from an outage and BullMQ would retry a decision no
    // attempt can change, leaving no trace but a log line.
    await expect(promise).resolves.toBeUndefined()
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(schedule.lastRunAt).toBeUndefined()
    expect(emitSchedulerEvent).toHaveBeenCalledWith(
      'scheduler.job.failed',
      expect.objectContaining({ id: scheduleId, error: 'Scheduled command actor is not authorized' }),
      { tenantId: 'tenant-a', organizationId: 'org-a' },
    )
  })

  it('still throws when the authorization lookup itself fails, so a genuine outage is retried', async () => {
    const schedule = buildCommandSchedule({ createdByUserId: 'user-a' })
    const context = buildWorkerContext(schedule)
    context.rbacService.userHasAllFeatures.mockRejectedValue(new Error('rbac store unavailable'))

    const { promise } = runWorker(schedule, {}, context)

    await expect(promise).rejects.toThrow('rbac store unavailable')
    expect(jest.mocked(emitSchedulerEvent).mock.calls.map(([event]) => event)).not.toContain('scheduler.job.failed')
  })

  it('refuses a manual command that carries no user, including previously queued jobs', async () => {
    const schedule = buildCommandSchedule({ createdByUserId: 'user-a' })
    const { context, promise } = runWorker(schedule, {
      triggerType: 'manual',
      triggeredByUserId: null,
    })
    await promise

    expect(context.rbacService.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(jest.mocked(emitSchedulerEvent).mock.calls.map(([event]) => event)).toContain('scheduler.job.failed')
  })
})

describe('executeScheduleWorker queue target payload contract', () => {
  const enqueue = jest.fn(async () => 'target-job-1')
  const close = jest.fn(async () => undefined)

  function buildQueueSchedule(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
    return buildCommandSchedule({
      targetType: 'queue',
      targetQueue: 'example',
      targetCommand: null,
      sourceType: 'module',
      // module registration never stamps an acting user (#5213 B1)
      createdByUserId: null,
      sourceModule: 'worker_test_module',
      targetPayload: { connectionId: 'connection-id' },
      ...overrides,
    })
  }

  async function runWorker(schedule: ScheduledJob, jobId = 'worker-job-1', attemptNumber = 1) {
    const { context, execute } = buildWorkerContext(schedule)
    await executeScheduleWorker(
      {
        id: 'queued-job-1',
        queue: 'scheduler-execution',
        payload: {
          scheduleId,
          tenantId: schedule.tenantId,
          organizationId: schedule.organizationId,
          scopeType: schedule.scopeType,
        },
        attempts: 0,
        createdAt: Date.now(),
      },
      { ...context, jobId, attemptNumber },
    )
    return execute
  }

  beforeEach(() => {
    enqueue.mockClear()
    close.mockClear()
    jest.mocked(getQueueRedisConnectionOptions).mockReset()
    ;(createQueue as jest.Mock).mockClear().mockReturnValue({ enqueue, close })
  })

  it('advances the next run without dispatching a schedule whose source module is disabled (#8381)', async () => {
    const environment = jest.replaceProperty(process, 'env', { ...process.env, QUEUE_STRATEGY: 'async' })
    try {
      emitSchedulerEvent.mockClear()
      const schedule = buildQueueSchedule({ sourceModule: 'push_notifications' })
      const nextRunAt = new Date(Date.now() + 60_000)
      jest.mocked(readBullmqNextRun).mockResolvedValue({ nextRunAt, pattern: schedule.scheduleValue, timezone: 'UTC' })

      const execute = await runWorker(schedule)

      expect(readBullmqNextRun).toHaveBeenCalledWith(scheduleId)
      expect(execute).toHaveBeenCalledWith(
        expect.stringContaining('set next_run_at = ?'),
        [nextRunAt, scheduleId, 'tenant-a', 'org-a', 'cron', schedule.scheduleValue, 'UTC', nextRunAt, nextRunAt],
        'run',
      )
    } finally {
      environment.restore()
      jest.mocked(readBullmqNextRun).mockReset()
    }

    expect(enqueue).not.toHaveBeenCalled()
    expect(emitSchedulerEvent).toHaveBeenCalledTimes(1)
    expect(emitSchedulerEvent).toHaveBeenCalledWith('scheduler.job.skipped', {
      id: scheduleId,
      tenantId: 'tenant-a',
      organizationId: 'org-a',
      reason: 'Source module is not enabled: push_notifications',
    }, { tenantId: 'tenant-a', organizationId: 'org-a' })
  })

  it('delivers the flat targetPayload contract with scheduler-owned fields applied last (#5213)', async () => {
    const schedule = buildQueueSchedule({
      targetPayload: {
        connectionId: 'connection-id',
        scope: 'organization',
        tenantId: 'spoofed-tenant',
        payload: { nested: true },
      },
    })

    await runWorker(schedule)

    expect(createQueue).toHaveBeenCalledWith('example', 'local')
    expect(getQueueRedisConnectionOptions).not.toHaveBeenCalled()
    expect(enqueue).toHaveBeenCalledWith({
      connectionId: 'connection-id',
      scope: { tenantId: 'tenant-a', organizationId: 'org-a' },
      payload: { nested: true },
      tenantId: 'tenant-a',
      organizationId: 'org-a',
      _idempotencyKey: `scheduler-${scheduleId}-worker-job-1`,
      _jobOrigin: 'scheduler',
    })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('uses the registered BullMQ connection for scheduled targets on the async baseline', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      QUEUE_STRATEGY: 'npm:@example/queue-provider',
      QUEUE_ROUTES: JSON.stringify({ baseline: 'async', queues: { 'routed-example': {} } }),
    })
    const connection = { host: 'scheduler-redis', port: 6381, db: 3 }
    jest.mocked(getQueueRedisConnectionOptions).mockReturnValue(connection)
    try {
      await runWorker(buildQueueSchedule())

      expect(createQueue).toHaveBeenCalledWith('example', 'async', { connection })
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      environment.restore()
    }
  })

  it('keeps one idempotency key across retries of the same logical firing', async () => {
    await runWorker(buildQueueSchedule(), 'worker-job-1', 1)
    await runWorker(buildQueueSchedule(), 'worker-job-1', 2)

    const firstKey = (enqueue.mock.calls[0][0] as Record<string, unknown>)._idempotencyKey
    const secondKey = (enqueue.mock.calls[1][0] as Record<string, unknown>)._idempotencyKey
    expect(firstKey).toBe(`scheduler-${scheduleId}-worker-job-1`)
    expect(secondKey).toBe(firstKey)
  })

  it('records last_run_at via scoped SQL without mutating updated_at or calling em.flush()', async () => {
    const schedule = buildQueueSchedule()
    const originalUpdatedAt = schedule.updatedAt
    const { context, em, execute } = buildWorkerContext(schedule)

    await executeScheduleWorker(
      {
        id: 'worker-job-bookkeeping',
        payload: {
          scheduleId,
          scopeType: 'organization',
          tenantId: 'tenant-a',
          organizationId: 'org-a',
        },
        createdAt: new Date().toISOString(),
      },
      context,
    )

    expect(schedule.lastRunAt).toBeInstanceOf(Date)
    expect(schedule.updatedAt).toEqual(originalUpdatedAt)
    expect(em.flush).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('set last_run_at = ?'),
      [schedule.lastRunAt, scheduleId, 'tenant-a', 'org-a'],
      'run',
    )
    expect(String(execute.mock.calls[0][0])).not.toMatch(/updated_at/i)
  })
})
