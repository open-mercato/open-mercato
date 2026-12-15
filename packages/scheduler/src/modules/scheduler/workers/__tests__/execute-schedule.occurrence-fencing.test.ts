import { shouldAutoSpawnSchedulerController } from '../../../../trigger-provider/runtime'

const mockEnqueue = jest.fn()
const mockClose = jest.fn()
const mockSyncScheduleNextRunAt = jest.fn()
const mockRecordScheduleLastRunAt = jest.fn()
const mockEmitSchedulerEvent = jest.fn()
const mockIsDatabaseRuntimeEnabled = jest.fn()
const mockResolveScheduleDatabaseContext = jest.fn()

jest.mock('../../lib/executionHistory', () => ({
  beginScheduleExecution: jest.fn(async () => ({ runId: 'schedule-run', token: 'history-write-token' })),
  finishScheduleExecution: jest.fn(async () => undefined),
  pruneScheduleExecutionHistory: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/runtime'),
  isDatabaseRuntimeEnabled: () => mockIsDatabaseRuntimeEnabled(),
}))
jest.mock('../../lib/databaseContext.js', () => ({
  resolveScheduleDatabaseContext: (schedule: unknown) => mockResolveScheduleDatabaseContext(schedule),
}))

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

import executeScheduleWorker, { type ExecuteSchedulePayload } from '../execute-schedule.worker'

const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OCCURRENCE_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_SCOPE_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_OCCURRENCE_ID = '55555555-5555-4555-8555-555555555555'
const SCHEDULED_AT = '2026-12-11T12:00:00.000Z'
const CLAIM_TOKEN = '2026-12-11 12:00:03.123456+00'

const delivery: ExecuteSchedulePayload = {
  scheduleId: SCHEDULE_ID,
  scopeType: 'tenant',
  tenantId: TENANT_ID,
  organizationId: null,
  occurrenceId: OCCURRENCE_ID,
  triggerRevision: 2,
  scheduledAt: SCHEDULED_AT,
}

function authorityParams(payload: ExecuteSchedulePayload) {
  return [
    payload.occurrenceId, payload.scheduleId, payload.scopeType, payload.tenantId,
    payload.organizationId, payload.triggerRevision, payload.scheduledAt,
  ]
}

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

function createWorker(
  schedule: ReturnType<typeof makeSchedule> | null = makeSchedule(),
  execute = jest.fn<Promise<unknown[]>, [string, unknown[]]>().mockResolvedValue([]),
) {
  const em = {
    findOne: jest.fn(async () => schedule),
    getConnection: () => ({ execute }),
  }
  const context = {
    jobId: 'occ-job-1',
    attemptNumber: 1,
    resolve: (name: string) => (name === 'em' ? em : { tenantHasFeature: async () => true }),
  }
  return {
    execute,
    findSchedule: em.findOne,
    run: (payload: ExecuteSchedulePayload = delivery) => executeScheduleWorker(
      { id: 'occ-job-1', payload } as never,
      context as never,
    ),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockEnqueue.mockResolvedValue('target-job-1')
  mockClose.mockResolvedValue(undefined)
})

describe.each([false, true])('execute-schedule worker fencing (Database Runtime enabled: %s)', (runtimeEnabled) => {
  beforeEach(() => {
    mockIsDatabaseRuntimeEnabled.mockReturnValue(runtimeEnabled)
  })

  it('skips an obsolete pending occurrence under its persisted authority', async () => {
    const { execute, run } = createWorker(makeSchedule({ triggerRevision: 3 }))

    await run()

    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(mockSyncScheduleNextRunAt).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("set execution_state = 'skipped'"),
      ['stale_trigger_revision', ...authorityParams(delivery)],
    )
    expect(execute.mock.calls[0]?.[0]).toContain("occ.execution_state = 'pending'")
    expect(execute.mock.calls[0]?.[0]).toContain('and not exists')
  })

  it.each([
    ['missing occurrence ID', { occurrenceId: undefined }],
    ['missing revision', { triggerRevision: undefined }],
    ['missing recurrence instant', { scheduledAt: undefined }],
  ])('refuses %s before touching the database', async (_label, overrides) => {
    const { execute, findSchedule, run } = createWorker()

    await expect(run({ ...delivery, ...overrides })).rejects.toThrow('Invalid scheduler occurrence execution envelope')

    expect(findSchedule).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it.each([
    ['tenant', { tenantId: OTHER_SCOPE_ID }, 'tenant ID mismatch'],
    ['organization', { organizationId: OTHER_SCOPE_ID }, 'organization ID mismatch'],
  ])('refuses a mismatched %s in the schedule envelope', async (_label, overrides, message) => {
    const { execute, run } = createWorker(makeSchedule({ scopeType: 'organization', organizationId: SCHEDULE_ID }))

    const submitted = { ...delivery, scopeType: 'organization' as const, organizationId: SCHEDULE_ID, ...overrides }
    await expect(run(submitted)).rejects.toThrow(message)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('and not exists'),
      ['schedule_scope_changed', ...authorityParams(submitted)],
    )
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it.each([
    ['another occurrence', { occurrenceId: OTHER_OCCURRENCE_ID }],
    ['a duplicate', {}],
    ['a schedule changed between load and claim', {}],
  ])('does not execute %s when PostgreSQL rejects the atomic claim', async (_label, overrides) => {
    const { execute, run } = createWorker()
    const submitted = { ...delivery, ...overrides }

    await run(submitted)

    expect(execute).toHaveBeenNthCalledWith(
      1, expect.stringContaining("execution_state = 'claimed'"), authorityParams(submitted),
    )
    const claimSql = execute.mock.calls[0]?.[0]
    expect(claimSql).toContain('occ.scheduled_job_id = ?')
    expect(claimSql).toContain('occ.tenant_id is not distinct from ?::uuid')
    expect(claimSql).toContain('occ.organization_id is not distinct from ?::uuid')
    expect(claimSql).toContain('occ.trigger_revision = ?')
    expect(claimSql).toContain('occ.scheduled_at = ?::timestamptz')
    expect(claimSql).toContain('schedule.trigger_revision = occ.trigger_revision')
    expect(claimSql).toContain('schedule.is_enabled')
    expect(claimSql).toContain('schedule.deleted_at is null')
    expect(claimSql).toContain('for share')
    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(mockEmitSchedulerEvent).not.toHaveBeenCalled()
    expect(mockSyncScheduleNextRunAt).not.toHaveBeenCalled()
  })

  it('claims a system-scope occurrence and settles only with its claim token', async () => {
    const execute = jest.fn(async (sql: string, _params: unknown[]) => (
      sql.includes('returning occ.claimed_at') ? [{ claim_token: CLAIM_TOKEN }] : []
    ))
    const schedule = makeSchedule({ scopeType: 'system', tenantId: null })
    const payload = { ...delivery, scopeType: 'system' as const, tenantId: null }
    const { run } = createWorker(schedule, execute)

    await run(payload)

    if (runtimeEnabled) {
      expect(mockResolveScheduleDatabaseContext).toHaveBeenCalledWith(schedule)
    } else {
      expect(mockResolveScheduleDatabaseContext).not.toHaveBeenCalled()
    }
    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({
      _idempotencyKey: expect.stringContaining(OCCURRENCE_ID),
      _jobOrigin: 'scheduler',
    }))
    expect(mockRecordScheduleLastRunAt).toHaveBeenCalledTimes(1)
    expect(mockSyncScheduleNextRunAt).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('occ.claimed_at = ?::timestamptz'),
      ['completed', null, ...authorityParams(payload), CLAIM_TOKEN],
    )
  })
})

it('renews a long execution and stops renewing after successful settlement', async () => {
  jest.useFakeTimers()
  try {
    let finish!: (jobId: string) => void
    mockEnqueue.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve }))
    const execute = jest.fn(async (sql: string, _params: unknown[]) => (
      sql.includes('returning occ.claimed_at') ? [{ claim_token: CLAIM_TOKEN }] : []
    ))
    const { run } = createWorker(makeSchedule(), execute)
    const execution = run()
    await jest.advanceTimersByTimeAsync(6_000)

    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    const renewals = () => execute.mock.calls.filter(([sql]) => sql.includes('set updated_at = clock_timestamp()'))
    expect(renewals()).toHaveLength(6)
    expect(renewals()[0]?.[1]).toEqual([...authorityParams(delivery), CLAIM_TOKEN])

    finish('target-job-1')
    await execution
    await jest.advanceTimersByTimeAsync(5_000)
    expect(renewals()).toHaveLength(6)
    expect(execute).toHaveBeenLastCalledWith(
      expect.stringContaining("occ.attention_reason = 'worker_claim_stale'"),
      ['completed', null, ...authorityParams(delivery), CLAIM_TOKEN],
    )
  } finally {
    jest.useRealTimers()
  }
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
