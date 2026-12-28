import { assertSchedulerTriggerProviderContract } from '@open-mercato/scheduler/trigger-provider'
import { schedulerTriggerProvider } from '../index.js'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const mockQueue = {
  client: Promise.resolve({ ping: jest.fn(async () => 'PONG') }),
  upsertJobScheduler: jest.fn(async () => ({})),
  getJobScheduler: jest.fn(async () => ({ next: Date.now() + 60_000, pattern: '0 * * * *', tz: 'UTC' })),
  getJobSchedulers: jest.fn(async () => []),
  removeJobScheduler: jest.fn(async () => true),
  getCompleted: jest.fn(async () => []),
  getFailed: jest.fn(async () => []),
  getActive: jest.fn(async () => []),
  getWaiting: jest.fn(async () => []),
  getDelayed: jest.fn(async () => []),
  getJob: jest.fn(async () => null),
  getJobLogs: jest.fn(async () => ({ logs: [] })),
  on: jest.fn(),
  close: jest.fn(async () => undefined),
  disconnect: jest.fn(async () => undefined),
}

jest.mock('bullmq', () => ({
  Queue: jest.fn(() => mockQueue),
}))

jest.mock('@open-mercato/queue/factory', () => ({
  resolveQueueRedisConnection: jest.fn(() => ({ host: 'localhost', port: 6379 })),
}))

describe('@open-mercato/scheduler-provider-bullmq', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockQueue.getJobSchedulers.mockResolvedValue([])
  })

  it('satisfies the scheduler trigger provider contract and upserts canonical job schedulers', async () => {
    const provider = await schedulerTriggerProvider.createProvider()
    assertSchedulerTriggerProviderContract(provider)
    expect(provider.capabilities.activeClock).toBe(false)
    expect(provider.capabilities.requiredExecutionBaseline).toBe('async')

    await provider.reconcile({
      kind: 'upsert',
      schedule: {
        scheduleId: 'sched-1',
        scopeType: 'tenant',
        tenantId: 'tenant-1',
        organizationId: null,
        triggerRevision: 1,
        scheduleType: 'cron',
        scheduleValue: '0 * * * *',
        timezone: 'UTC',
        nextRunAt: null,
      },
    })

    expect(mockQueue.upsertJobScheduler).toHaveBeenCalledWith(
      'schedule-sched-1',
      { tz: 'UTC', pattern: '0 * * * *' },
      expect.objectContaining({
        name: 'schedule-sched-1',
        data: expect.objectContaining({
          id: 'schedule-sched-1',
          payload: {
            scheduleId: 'sched-1',
            tenantId: 'tenant-1',
            organizationId: null,
            scopeType: 'tenant',
          },
        }),
      }),
    )

    const next = await provider.getNextRun({ scheduleId: 'sched-1' })
    expect(next?.nextRunAt).toBeInstanceOf(Date)
    expect(next?.pattern).toBe('0 * * * *')

    const health = await provider.checkHealth()
    expect(health.state).toBe('healthy')
    expect(health.observedAt).toBeTruthy()

    await provider.close()
    expect(mockQueue.close).toHaveBeenCalled()
  })

  it('reports degraded health when Redis ping fails without leaking credentials', async () => {
    mockQueue.client = Promise.resolve({
      ping: jest.fn(async () => {
        throw new Error('ECONNREFUSED redis://:secret@10.0.0.1:6379')
      }),
    })
    const provider = await schedulerTriggerProvider.createProvider()
    const health = await provider.checkHealth()
    expect(health.state).toBe('degraded')
    expect(health.reasonCode).toBe('redis_unreachable')
    expect(JSON.stringify(health)).not.toContain('secret')
    expect(JSON.stringify(health)).not.toContain('10.0.0.1')
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('[internal] BullMQ trigger provider health check failed'),
      { module: 'scheduler', code: 'scheduler.bullmq_health_check_failed', attributes: { timedOut: false } },
    )
    await provider.close()
  })
})
