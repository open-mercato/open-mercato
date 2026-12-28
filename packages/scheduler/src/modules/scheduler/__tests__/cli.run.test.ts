import { resetSchedulerTriggerProviderRuntimeForTests } from '../../../trigger-provider/runtime'
export {}

const enqueue = jest.fn()
const close = jest.fn()
const createQueue = jest.fn(() => ({ enqueue, close }))

jest.mock('@open-mercato/queue', () => ({ createQueue }), { virtual: true })

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrlOrThrow: jest.fn(() => 'redis://localhost:6379'),
}))

const mockDispose = jest.fn()
const findOne = jest.fn()
const count = jest.fn()
const resolve = jest.fn((name: string) => {
  if (name === 'em') return { findOne, count }
  throw new Error(`Could not resolve '${name}'`)
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve, dispose: mockDispose })),
}))

jest.mock('../data/entities.js', () => ({ ScheduledJob: class ScheduledJob {} }))
jest.mock('../lib/safeQueueTargets', () => ({ auditSchedulerModuleQueueRows: jest.fn(() => []) }))

const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111'

function makeSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: SCHEDULE_ID,
    name: 'Nightly report',
    scheduleType: 'cron',
    scheduleValue: '0 2 * * *',
    scopeType: 'tenant',
    tenantId: 'tenant-a',
    organizationId: 'org-a',
    targetType: 'queue',
    targetQueue: 'reports',
    targetCommand: null,
    ...overrides,
  }
}

function loadRunCommand() {
  let commands: Array<{ command: string; run(rest: string[]): Promise<void> }> = []
  jest.isolateModules(() => {
    commands = require('../cli').default
  })
  const run = commands.find((cmd) => cmd.command === 'run')
  if (!run) throw new Error('run command not registered')
  return run
}

describe('mercato scheduler run', () => {
  const previousStrategy = process.env.QUEUE_STRATEGY
  const previousExitCode = process.exitCode
  let stdout: jest.SpyInstance
  let stderr: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    enqueue.mockResolvedValue('queue-job-1')
    close.mockResolvedValue(undefined)
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests()
    stdout.mockRestore()
    stderr.mockRestore()
    process.exitCode = previousExitCode
    if (previousStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = previousStrategy
  })

  it('enqueues a manual execution with the full payload under the async strategy', async () => {
    process.env.QUEUE_STRATEGY = 'async'
    findOne.mockResolvedValue(makeSchedule())

    await loadRunCommand().run([SCHEDULE_ID])

    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(resolve).not.toHaveBeenCalledWith('queueService')
    expect(createQueue).toHaveBeenCalledWith('scheduler-execution', 'async', {
      connection: { url: 'redis://localhost:6379' },
    })
    expect(enqueue).toHaveBeenCalledWith({
      scheduleId: SCHEDULE_ID,
      tenantId: 'tenant-a',
      organizationId: 'org-a',
      scopeType: 'tenant',
      triggerType: 'manual',
      triggeredByUserId: null,
    })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('requires an authenticated trigger for commands before enqueuing', async () => {
    findOne.mockResolvedValue({ ...makeSchedule(), targetType: 'command', targetCommand: 'scheduler.test.echo' })
    await expect(loadRunCommand().run([SCHEDULE_ID])).rejects.toThrow('require an authenticated user')
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(createQueue).not.toHaveBeenCalled()
  })

  it('refuses without touching a queue when the strategy is not async', async () => {
    delete process.env.QUEUE_STRATEGY
    findOne.mockResolvedValue(makeSchedule())

    await expect(loadRunCommand().run([SCHEDULE_ID])).rejects.toThrow(
      'Manual trigger requires QUEUE_STRATEGY=async',
    )
    expect(createQueue).not.toHaveBeenCalled()
  })

  it('reports an unknown schedule without enqueueing', async () => {
    process.env.QUEUE_STRATEGY = 'async'
    findOne.mockResolvedValue(null)

    await loadRunCommand().run([SCHEDULE_ID])

    expect(stderr).toHaveBeenCalledWith(`Schedule not found: ${SCHEDULE_ID}\n`)
    expect(createQueue).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('prints usage and exits non-zero when the schedule id is missing', async () => {
    await loadRunCommand().run([])

    expect(stderr).toHaveBeenCalledWith('Usage: mercato scheduler run <schedule-id>\n')
    expect(findOne).not.toHaveBeenCalled()
    expect(createQueue).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('closes the queue and fails when the enqueue fails', async () => {
    process.env.QUEUE_STRATEGY = 'async'
    findOne.mockResolvedValue(makeSchedule())
    enqueue.mockRejectedValue(new Error('redis down'))

    await expect(loadRunCommand().run([SCHEDULE_ID])).rejects.toThrow('Failed to trigger job: redis down')
    expect(close).toHaveBeenCalledTimes(1)
  })
})

function loadStartCommand() {
  let commands: Array<{ command: string; run(rest: string[]): Promise<void> }> = []
  jest.isolateModules(() => {
    commands = require('../cli').default
  })
  const start = commands.find((cmd) => cmd.command === 'start')
  if (!start) throw new Error('start command not registered')
  return start
}

describe('mercato scheduler start', () => {
  const previousStrategy = process.env.QUEUE_STRATEGY
  const syncAll = jest.fn()
  let stdout: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    syncAll.mockResolvedValue(undefined)
    resolve.mockImplementationOnce(() => ({ syncAll }))
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests()
    stdout.mockRestore()
    if (previousStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = previousStrategy
  })

  it('points operators at the real queue worker command after an async sync', async () => {
    process.env.QUEUE_STRATEGY = 'async'

    await loadStartCommand().run([])

    const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join('')
    expect(resolve).toHaveBeenCalledWith('bullmqSchedulerService')
    expect(syncAll).toHaveBeenCalledTimes(1)
    expect(output).toContain('  yarn mercato queue worker --all\n')
    expect(output).not.toContain('worker:start')
  })
})

function loadStatusCommand() {
  let commands: Array<{ command: string; run(rest: string[]): Promise<void> }> = []
  jest.isolateModules(() => {
    commands = require('../cli').default
  })
  const status = commands.find((cmd) => cmd.command === 'status')
  if (!status) throw new Error('status command not registered')
  return status
}

describe('mercato scheduler status (baseline characterization)', () => {
  const previousStrategy = process.env.QUEUE_STRATEGY
  const previousPollMs = process.env.SCHEDULER_POLL_INTERVAL_MS
  let stdout: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    count.mockResolvedValueOnce(5).mockResolvedValueOnce(3).mockResolvedValueOnce(1)
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests()
    stdout.mockRestore()
    if (previousStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = previousStrategy
    if (previousPollMs === undefined) delete process.env.SCHEDULER_POLL_INTERVAL_MS
    else process.env.SCHEDULER_POLL_INTERVAL_MS = previousPollMs
  })

  it('prints BullMQ strategy and schedule counts when QUEUE_STRATEGY=async', async () => {
    process.env.QUEUE_STRATEGY = 'async'

    await loadStatusCommand().run([])

    const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join('')
    expect(output).toContain('Strategy: BullMQ (async)')
    expect(output).toContain('Total: 5')
    expect(output).toContain('Enabled: 3')
    expect(output).toContain('Due Now: 1')
  })

  it('prints Local strategy, poll interval, and schedule counts when unset', async () => {
    delete process.env.QUEUE_STRATEGY
    process.env.SCHEDULER_POLL_INTERVAL_MS = '15000'

    await loadStatusCommand().run([])

    const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join('')
    expect(output).toContain('Strategy: Local (polling)')
    expect(output).toContain('Poll Interval: 15s')
    expect(output).toContain('Total: 5')
    expect(output).toContain('Enabled: 3')
    expect(output).toContain('Due Now: 1')
    expect(output).toContain('Trigger Provider:')
    expect(output).toContain('Provider: open-mercato/local')
    expect(output).toContain('Mode: default')
    expect(output).toContain('State: healthy')
  })

  it('prints trigger provider reason and attention_required count when reported by provider health', async () => {
    process.env.QUEUE_STRATEGY = 'async'
    const previousOverride = process.env.OM_SCHEDULER_TEST_TRIGGER_STATUS
    process.env.OM_SCHEDULER_TEST_TRIGGER_STATUS = JSON.stringify({
      state: 'degraded',
      observedAt: '2026-12-11T12:00:00.000Z',
      reasonCode: 'attention_required',
      attentionRequiredCount: 3,
    })

    try {
      await loadStatusCommand().run([])
    } finally {
      if (previousOverride === undefined) delete process.env.OM_SCHEDULER_TEST_TRIGGER_STATUS
      else process.env.OM_SCHEDULER_TEST_TRIGGER_STATUS = previousOverride
    }

    const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join('')
    expect(output).toContain('Trigger Provider:')
    expect(output).toContain('State: degraded')
    expect(output).toContain('Reason: attention_required')
    expect(output).toContain('Attention Required: 3')
  })
})
