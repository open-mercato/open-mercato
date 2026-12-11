import { shouldAutoSpawnSchedulerController } from '../../../../trigger-provider/runtime'

const mockEnqueue = jest.fn()
const mockClose = jest.fn()
const mockSyncScheduleNextRunAt = jest.fn()
const mockRecordScheduleLastRunAt = jest.fn()
const mockEmitSchedulerEvent = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createQueue: jest.fn(() => ({ enqueue: mockEnqueue, close: mockClose })),
}), { virtual: true })
jest.mock('@open-mercato/queue/factory', () => ({
  ...jest.requireActual('@open-mercato/queue/factory'),
  getQueueRedisConnectionOptions: () => ({ url: 'redis://localhost:6379' }),
}))
jest.mock('../../lib/nextRunSync.js', () => ({
  syncScheduleNextRunAt: (...args: unknown[]) => mockSyncScheduleNextRunAt(...args),
  recordScheduleLastRunAt: (...args: unknown[]) => mockRecordScheduleLastRunAt(...args),
}))
jest.mock('../../events.js', () => ({
  emitSchedulerEvent: (...args: unknown[]) => mockEmitSchedulerEvent(...args),
}))
jest.mock('../../lib/safeQueueTargets', () => ({
  canDispatchScheduleQueueTarget: () => true,
  getSchedulerQueueRequiredFeatures: () => [],
  sanitizeSchedulerTargetPayload: (p: unknown) => (p ?? {}),
  validateSchedulerTargetPayload: () => null,
}))
jest.mock('../../lib/sourceModuleAvailability', () => ({
  isScheduleSourceModuleDisabled: () => false,
  describeDisabledSourceModule: () => '',
}))

import executeScheduleWorker from '../execute-schedule.worker'

const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OCCURRENCE_ID = '33333333-3333-4333-8333-333333333333'

function makeSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: SCHEDULE_ID,
    name: 'Sync job',
    scopeType: 'tenant' as const,
    tenantId: TENANT_ID,
    organizationId: null,
    scheduleType: 'interval' as const,
    scheduleValue: '5m',
    timezone: 'UTC',
    targetType: 'queue' as const,
    targetQueue: 'safe-queue',
    targetCommand: null,
    targetPayload: { foo: 'bar' },
    requireFeature: null,
    isEnabled: true,
    triggerRevision: 2,
    sourceType: 'module' as const,
    sourceModule: 'example',
    ...overrides,
  }
}

describe('execute-schedule worker occurrence fencing', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEnqueue.mockResolvedValue('target-job-1')
    mockClose.mockResolvedValue(undefined)
  })

  it('skips without side effects when triggerRevision is stale and marks occurrence skipped', async () => {
    const execute = jest.fn(async () => [])
    const em = {
      findOne: jest.fn(async () => makeSchedule({ triggerRevision: 3 })),
      getConnection: () => ({ execute }),
    }
    const ctx = {
      jobId: 'occ-job-1',
      attemptNumber: 1,
      resolve: (name: string) => (name === 'em' ? em : { tenantHasFeature: async () => true }),
    }

    await executeScheduleWorker(
      {
        id: 'occ-job-1',
        payload: {
          scheduleId: SCHEDULE_ID,
          scopeType: 'tenant',
          tenantId: TENANT_ID,
          organizationId: null,
          occurrenceId: OCCURRENCE_ID,
          triggerRevision: 2,
          scheduledAt: '2026-12-11T12:00:00.000Z',
        },
      } as never,
      ctx as never,
    )

    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(mockSyncScheduleNextRunAt).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("set execution_state = ?"),
      ['skipped', 'stale_trigger_revision', OCCURRENCE_ID],
    )
  })

  it('skips duplicate redelivery cleanly when atomic occurrence claim fails', async () => {
    const execute = jest.fn(async () => []) // 0 rows returned -> already claimed/settled
    const em = {
      findOne: jest.fn(async () => makeSchedule({ triggerRevision: 2 })),
      getConnection: () => ({ execute }),
    }
    const ctx = {
      jobId: 'occ-job-1',
      attemptNumber: 2,
      resolve: (name: string) => (name === 'em' ? em : { tenantHasFeature: async () => true }),
    }

    await executeScheduleWorker(
      {
        id: 'occ-job-1',
        payload: {
          scheduleId: SCHEDULE_ID,
          scopeType: 'tenant',
          tenantId: TENANT_ID,
          organizationId: null,
          occurrenceId: OCCURRENCE_ID,
          triggerRevision: 2,
          scheduledAt: '2026-12-11T12:00:00.000Z',
        },
      } as never,
      ctx as never,
    )

    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(mockEmitSchedulerEvent).not.toHaveBeenCalled()
    expect(mockSyncScheduleNextRunAt).not.toHaveBeenCalled()
  })

  it('claims occurrence atomically, uses occurrenceId for idempotency key, settles completed, and skips BullMQ nextRunSync', async () => {
    const execute = jest.fn(async (sql: string) => {
      if (sql.includes("execution_state = 'claimed'")) return [{ id: OCCURRENCE_ID }]
      return []
    })
    const em = {
      findOne: jest.fn(async () => makeSchedule({ triggerRevision: 2 })),
      getConnection: () => ({ execute }),
    }
    const ctx = {
      jobId: 'occ-job-1',
      attemptNumber: 1,
      resolve: (name: string) => (name === 'em' ? em : { tenantHasFeature: async () => true }),
    }

    await executeScheduleWorker(
      {
        id: 'occ-job-1',
        payload: {
          scheduleId: SCHEDULE_ID,
          scopeType: 'tenant',
          tenantId: TENANT_ID,
          organizationId: null,
          occurrenceId: OCCURRENCE_ID,
          triggerRevision: 2,
          scheduledAt: '2026-12-11T12:00:00.000Z',
        },
      } as never,
      ctx as never,
    )

    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({
      _idempotencyKey: expect.stringContaining(OCCURRENCE_ID),
      _jobOrigin: 'scheduler',
    }))
    expect(mockRecordScheduleLastRunAt).toHaveBeenCalledTimes(1)
    expect(mockSyncScheduleNextRunAt).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("set execution_state = ?"),
      ['completed', null, OCCURRENCE_ID],
    )
  })
})

describe('shouldAutoSpawnSchedulerController', () => {
  it('auto-spawns under local default, stays off under async default, and enables active-clock postgres under async', () => {
    expect(shouldAutoSpawnSchedulerController({ QUEUE_STRATEGY: 'local' })).toBe(true)
    expect(shouldAutoSpawnSchedulerController({})).toBe(true)
    expect(shouldAutoSpawnSchedulerController({ QUEUE_STRATEGY: 'async' })).toBe(false)
    expect(shouldAutoSpawnSchedulerController({
      QUEUE_STRATEGY: 'async',
      OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/postgres',
    })).toBe(true)
    expect(shouldAutoSpawnSchedulerController({
      QUEUE_STRATEGY: 'async',
      OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/bullmq',
    })).toBe(false)
  })
})
