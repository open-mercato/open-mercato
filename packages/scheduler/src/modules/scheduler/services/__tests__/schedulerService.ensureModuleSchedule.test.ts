import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/core'
import { ScheduledJob } from '../../data/entities.js'
import type { BullMQSchedulerService } from '../bullmqSchedulerService'
import { SchedulerService, type ScheduleRegistration } from '../schedulerService'
import { isScheduleSyncDeferred } from '../../lib/deferredScheduleSync.js'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

function makeInMemorySchedulerHarness() {
  const rows = new Map<string, ScheduledJob>()
  const brokerRegistered = new Map<string, { schedule: ScheduledJob; skipNextRunUpdate?: boolean }>()

  const mockEm = {
    fork: jest.fn(() => mockEm),
    findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => {
      return where?.id ? (rows.get(where.id) ?? null) : null
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      triggerRevision: 1,
      ...data,
    })),
    persist: jest.fn((entity: ScheduledJob) => {
      rows.set(entity.id, entity)
    }),
    remove: jest.fn((entity: ScheduledJob) => {
      rows.delete(entity.id)
      return { flush: jest.fn().mockResolvedValue(undefined) }
    }),
    flush: jest.fn().mockResolvedValue(undefined),
    isInTransaction: jest.fn().mockReturnValue(false),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    getTransactionContext: jest.fn().mockReturnValue(undefined),
    getConnection: jest.fn().mockReturnValue({ execute: jest.fn().mockResolvedValue([]) }),
    count: jest.fn(async () => rows.size),
    find: jest.fn(async () => Array.from(rows.values())),
  } as unknown as EntityManager

  const mockBullMQ = {
    register: jest.fn(async (schedule: ScheduledJob, opts?: { skipNextRunUpdate?: boolean }) => {
      brokerRegistered.set(schedule.id, { schedule: { ...schedule }, skipNextRunUpdate: opts?.skipNextRunUpdate })
    }),
    unregister: jest.fn(async (scheduleId: string) => {
      brokerRegistered.delete(scheduleId)
    }),
  } as unknown as jest.Mocked<BullMQSchedulerService>

  const service = new SchedulerService(() => mockEm, mockBullMQ)
  return { service, rows, brokerRegistered, mockBullMQ, mockEm }
}

const AI_CLEANUP_DECLARATION: ScheduleRegistration = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'AI pending-action cleanup',
  description: 'Sweep pending AI approvals.',
  scopeType: 'system',
  scheduleType: 'interval',
  scheduleValue: '5m',
  timezone: 'UTC',
  targetType: 'queue',
  targetQueue: 'ai-pending-action-cleanup',
  targetPayload: {},
  sourceType: 'module',
  sourceModule: 'ai_assistant',
  isEnabled: true,
}

describe('SchedulerService.ensureModuleSchedule (#11109)', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-12-19T12:00:00.000Z'))
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('reports schedule failures without aborting seeding when telemetry throws', async () => {
    const failure = new Error('[internal] schedule unavailable')
    const { service, mockBullMQ } = makeInMemorySchedulerHarness()
    mockBullMQ.register.mockRejectedValueOnce(failure)
    const reporter = jest.fn(() => { throw new Error('[internal] telemetry unavailable') })
    const unregister = registerTelemetryErrorReporter(reporter)
    try {
      await service.ensureModuleSchedule(AI_CLEANUP_DECLARATION)
      expect(reporter).toHaveBeenCalledWith(failure, { module: 'scheduler', code: 'scheduler.module_schedule_sync_failed' })
    } finally {
      unregister()
    }
  })

  it('preserves a paused job and an active job nextRunAt across repeated reseeds near deadline', async () => {
    const { service, rows, brokerRegistered, mockBullMQ } = makeInMemorySchedulerHarness()

    // 12:00 UTC — initial seed creates two system schedules (5m -> 12:05).
    await service.ensureModuleSchedule(AI_CLEANUP_DECLARATION)
    const activeId = '22222222-2222-4222-8222-222222222222'
    await service.ensureModuleSchedule({
      ...AI_CLEANUP_DECLARATION,
      id: activeId,
      name: 'AI active job',
      targetQueue: 'ai-token-usage-prune',
    })

    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.isEnabled).toBe(true)
    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.nextRunAt?.toISOString()).toBe('2026-12-19T12:05:00.000Z')
    expect(rows.get(activeId)?.nextRunAt?.toISOString()).toBe('2026-12-19T12:05:00.000Z')
    expect(brokerRegistered.has(AI_CLEANUP_DECLARATION.id)).toBe(true)
    expect(brokerRegistered.has(activeId)).toBe(true)

    // Operator pauses the cleanup schedule.
    await service.disable(AI_CLEANUP_DECLARATION.id)
    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.isEnabled).toBe(false)
    expect(brokerRegistered.has(AI_CLEANUP_DECLARATION.id)).toBe(false)

    mockBullMQ.register.mockClear()
    mockBullMQ.unregister.mockClear()

    // Advance clock to 12:04 UTC (1 minute before deadline) and reseed both schedules (e.g. second org).
    jest.setSystemTime(new Date('2026-12-19T12:04:00.000Z'))
    await service.ensureModuleSchedule(AI_CLEANUP_DECLARATION)
    await service.ensureModuleSchedule({
      ...AI_CLEANUP_DECLARATION,
      id: activeId,
      name: 'AI active job',
      targetQueue: 'ai-token-usage-prune',
    })

    // Paused job stays paused in DB and unregistered in broker; active job keeps 12:05 deadline.
    expect(rows.size).toBe(2)
    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.isEnabled).toBe(false)
    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.nextRunAt?.toISOString()).toBe('2026-12-19T12:05:00.000Z')
    expect(brokerRegistered.has(AI_CLEANUP_DECLARATION.id)).toBe(false)

    expect(rows.get(activeId)?.isEnabled).toBe(true)
    expect(rows.get(activeId)?.nextRunAt?.toISOString()).toBe('2026-12-19T12:05:00.000Z')
    expect(brokerRegistered.has(activeId)).toBe(true)
    expect(mockBullMQ.register).not.toHaveBeenCalled()
    expect(mockBullMQ.unregister).not.toHaveBeenCalled()
  })

  it('reconciles module-owned target updates while preserving operator cadence override and pause state', async () => {
    const { service, rows, brokerRegistered, mockBullMQ } = makeInMemorySchedulerHarness()

    await service.ensureModuleSchedule(AI_CLEANUP_DECLARATION)
    // Operator overrides cadence to 15m -> nextRunAt 12:15.
    await service.update(AI_CLEANUP_DECLARATION.id, { scheduleValue: '15m' })
    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.scheduleValue).toBe('15m')
    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.nextRunAt?.toISOString()).toBe('2026-12-19T12:15:00.000Z')

    mockBullMQ.register.mockClear()
    jest.setSystemTime(new Date('2026-12-19T12:04:00.000Z'))

    // Module updates targetQueue and targetPayload in a new release.
    await service.ensureModuleSchedule({
      ...AI_CLEANUP_DECLARATION,
      targetQueue: 'ai-pending-action-cleanup-v2',
      targetPayload: { batchSize: 100 },
    })

    const updated = rows.get(AI_CLEANUP_DECLARATION.id)!
    expect(updated.targetQueue).toBe('ai-pending-action-cleanup-v2')
    expect(updated.targetPayload).toEqual({ batchSize: 100 })
    // Operator cadence override and pending deadline preserved!
    expect(updated.scheduleValue).toBe('15m')
    expect(updated.nextRunAt?.toISOString()).toBe('2026-12-19T12:15:00.000Z')
    expect(mockBullMQ.register).toHaveBeenCalledTimes(1)
    expect(brokerRegistered.get(AI_CLEANUP_DECLARATION.id)?.skipNextRunUpdate).toBe(true)

    // Now operator pauses it; another module payload update keeps it paused in DB and unregistered in broker.
    await service.disable(AI_CLEANUP_DECLARATION.id)
    mockBullMQ.register.mockClear()
    mockBullMQ.unregister.mockClear()
    await service.ensureModuleSchedule({
      ...AI_CLEANUP_DECLARATION,
      targetQueue: 'ai-pending-action-cleanup-v2',
      targetPayload: { batchSize: 200 },
    })
    expect(rows.get(AI_CLEANUP_DECLARATION.id)?.isEnabled).toBe(false)
    expect(mockBullMQ.register).not.toHaveBeenCalled()
    expect(mockBullMQ.unregister).toHaveBeenCalledWith(AI_CLEANUP_DECLARATION.id)
    expect(brokerRegistered.has(AI_CLEANUP_DECLARATION.id)).toBe(false)
  })

  it('applies deliberate cadence upgrades via previousCadences only when operator did not customize cadence', async () => {
    const { service, rows, mockBullMQ } = makeInMemorySchedulerHarness()

    const defaultId = '33333333-3333-4333-8333-333333333333'
    const customId = '44444444-4444-4444-8444-444444444444'

    await service.ensureModuleSchedule({ ...AI_CLEANUP_DECLARATION, id: defaultId })
    await service.ensureModuleSchedule({ ...AI_CLEANUP_DECLARATION, id: customId })
    // Operator customizes customId to 30m.
    await service.update(customId, { scheduleValue: '30m' })

    mockBullMQ.register.mockClear()
    jest.setSystemTime(new Date('2026-12-19T12:04:00.000Z'))

    // Module upgrades default cadence from 5m -> 10m declaring previousCadences: [{ interval, 5m }].
    const upgradeOptions = {
      previousCadences: [{ scheduleType: 'interval' as const, scheduleValue: '5m', timezone: 'UTC' }],
    }
    await service.ensureModuleSchedule({ ...AI_CLEANUP_DECLARATION, id: defaultId, scheduleValue: '10m' }, upgradeOptions)
    await service.ensureModuleSchedule({ ...AI_CLEANUP_DECLARATION, id: customId, scheduleValue: '10m' }, upgradeOptions)

    // Unmodified installation migrates to 10m and recalculates nextRunAt (12:14).
    expect(rows.get(defaultId)?.scheduleValue).toBe('10m')
    expect(rows.get(defaultId)?.nextRunAt?.toISOString()).toBe('2026-12-19T12:14:00.000Z')
    // Customized installation keeps its 30m override and 12:30 deadline.
    expect(rows.get(customId)?.scheduleValue).toBe('30m')
    expect(rows.get(customId)?.nextRunAt?.toISOString()).toBe('2026-12-19T12:30:00.000Z')

    // Explicit operator re-enable remains effective.
    await service.disable(defaultId)
    await service.enable(defaultId)
    expect(rows.get(defaultId)?.isEnabled).toBe(true)
  })

  it('ignores JSONB object key reordering in targetPayload and leaves cleared nextRunAt untouched on paused schedules', async () => {
    const { service, rows, mockBullMQ } = makeInMemorySchedulerHarness()

    await service.ensureModuleSchedule({
      ...AI_CLEANUP_DECLARATION,
      targetPayload: { retentionDays: 30, mode: 'prune' },
    })
    const stored = rows.get(AI_CLEANUP_DECLARATION.id)!
    // Simulate Postgres jsonb returning keys in sorted order and a paused schedule with cleared nextRunAt.
    stored.targetPayload = { mode: 'prune', retentionDays: 30 }
    stored.isEnabled = false
    stored.nextRunAt = null
    const revisionBefore = stored.triggerRevision ?? 1
    mockBullMQ.register.mockClear()
    mockBullMQ.unregister.mockClear()

    jest.setSystemTime(new Date('2026-12-19T12:04:00.000Z'))
    await service.ensureModuleSchedule({
      ...AI_CLEANUP_DECLARATION,
      targetPayload: { retentionDays: 30, mode: 'prune' },
    })

    expect(stored.triggerRevision ?? 1).toBe(revisionBefore)
    expect(stored.nextRunAt).toBeNull()
    expect(stored.isEnabled).toBe(false)
    expect(mockBullMQ.register).not.toHaveBeenCalled()
    expect(mockBullMQ.unregister).not.toHaveBeenCalled()
  })

  it('suppresses flush-subscriber BullMQ churn on metadata-only reseeds and avoids flushing on no-op reseeds', async () => {
    const { service, rows, mockBullMQ, mockEm } = makeInMemorySchedulerHarness()
    const flushMock = mockEm.flush as unknown as jest.Mock

    await service.ensureModuleSchedule(AI_CLEANUP_DECLARATION)
    const stored = rows.get(AI_CLEANUP_DECLARATION.id)!
    const deadlineBefore = stored.nextRunAt!.toISOString()

    // 1. Exact no-op reseed skips em.flush() entirely.
    flushMock.mockClear()
    mockBullMQ.register.mockClear()
    await service.ensureModuleSchedule(AI_CLEANUP_DECLARATION)
    expect(flushMock).not.toHaveBeenCalled()
    expect(mockBullMQ.register).not.toHaveBeenCalled()

    // 2. Metadata-only reseed defers subscriber BullMQ sync during em.flush() and clears afterward.
    let deferredDuringFlush = false
    flushMock.mockImplementationOnce(async () => {
      deferredDuringFlush = isScheduleSyncDeferred(stored)
    })
    await service.ensureModuleSchedule({
      ...AI_CLEANUP_DECLARATION,
      description: 'Updated description without touching cadence or target',
    })
    expect(deferredDuringFlush).toBe(true)
    expect(isScheduleSyncDeferred(stored)).toBe(false)
    expect(stored.nextRunAt!.toISOString()).toBe(deadlineBefore)
    expect(mockBullMQ.register).not.toHaveBeenCalled()
  })
})
