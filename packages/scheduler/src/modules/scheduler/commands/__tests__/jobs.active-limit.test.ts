import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { ScheduleCreateInput, ScheduleUpdateInput } from '../../data/validators.js'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (key: string, _fallback?: string, params?: Record<string, unknown>) => (
      params?.max === undefined ? `translated:${key}` : `translated:${key}:max=${params.max}`
    ),
  }),
}))

function loadCommands() {
  let create: CommandHandler<ScheduleCreateInput, { id: string }> | undefined
  let update: CommandHandler<ScheduleUpdateInput, { ok: boolean }> | undefined
  jest.isolateModules(() => {
    require('../jobs')
    create = registerCommand.mock.calls.find(([command]) => command.id === 'scheduler.jobs.create')?.[0]
    update = registerCommand.mock.calls.find(([command]) => command.id === 'scheduler.jobs.update')?.[0]
  })
  if (!create || !update) throw new Error('[internal] Scheduler commands were not registered')
  return { create, update }
}

function makeEm(schedule: Record<string, unknown> | null) {
  return {
    fork: jest.fn().mockReturnThis(),
    findOne: jest.fn().mockResolvedValue(schedule),
    count: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'new-job', ...data })),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    isInTransaction: jest.fn().mockReturnValue(false),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    getTransactionContext: jest.fn().mockReturnValue(undefined),
    getConnection: jest.fn().mockReturnValue({ execute: jest.fn().mockResolvedValue([]) }),
  }
}

function makeCtx(em: ReturnType<typeof makeEm>): CommandRuntimeContext {
  return {
<<<<<<< HEAD
    auth: { isSuperAdmin: false, tenantId: 'tenant-a', orgId: 'org-a' },
=======
    auth: { sub: 'operator', isSuperAdmin: false, tenantId: 'tenant-a', orgId: 'org-a' },
    organizationScope: {
      tenantId: 'tenant-a',
      selectedId: 'org-a',
      filterIds: ['org-a'],
      allowedIds: null,
    },
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    container: { resolve: jest.fn(() => em) },
  } as unknown as CommandRuntimeContext
}

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Tenant schedule',
    scopeType: 'tenant',
    tenantId: 'tenant-a',
    scheduleType: 'interval',
    scheduleValue: '15m',
    targetType: 'queue',
    targetQueue: 'scheduler',
    isEnabled: true,
    ...overrides,
  }
}

describe('scheduler.jobs active schedule tenant limit', () => {
  const originalLimit = process.env.OM_SCHEDULER_MAX_ACTIVE_SCHEDULES_PER_TENANT

  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
    process.env.OM_SCHEDULER_MAX_ACTIVE_SCHEDULES_PER_TENANT = '2'
  })

  afterEach(() => {
    if (originalLimit === undefined) delete process.env.OM_SCHEDULER_MAX_ACTIVE_SCHEDULES_PER_TENANT
    else process.env.OM_SCHEDULER_MAX_ACTIVE_SCHEDULES_PER_TENANT = originalLimit
  })

  it('rejects creating an enabled tenant-scoped schedule after the tenant reaches the active cap', async () => {
    const { create } = loadCommands()
    const em = makeEm(null)
    em.count.mockResolvedValue(2)

    await expect(create.execute(createInput(), makeCtx(em))).rejects.toMatchObject({
      status: 422,
      body: { error: 'translated:scheduler.error.active_schedule_limit:max=2' },
    })

    expect(em.count).toHaveBeenCalledWith(expect.any(Function), {
      tenantId: 'tenant-a',
      sourceType: 'user',
      isEnabled: true,
      deletedAt: null,
    })
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects direct command creates below the interval floor', async () => {
    const { create } = loadCommands()
    const em = makeEm(null)
    em.count.mockResolvedValue(0)

    await expect(create.execute(createInput({ scheduleValue: '1s' }), makeCtx(em))).rejects.toThrow(
      'translated:scheduler.error.invalid_schedule_value',
    )

    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects enabling a disabled tenant-scoped schedule after the tenant reaches the active cap', async () => {
    const { update } = loadCommands()
    const schedule = {
      id: 'job-1',
      tenantId: 'tenant-a',
      organizationId: null,
      scopeType: 'tenant',
      isEnabled: false,
      sourceType: 'user',
      scheduleType: 'interval',
      scheduleValue: '15m',
      timezone: 'UTC',
    }
    const em = makeEm(schedule)
    em.count.mockResolvedValue(2)

    await expect(update.execute({ id: 'job-1', isEnabled: true }, makeCtx(em))).rejects.toMatchObject({
      status: 422,
      body: { error: 'translated:scheduler.error.active_schedule_limit:max=2' },
    })

    expect(em.count).toHaveBeenCalledWith(expect.any(Function), {
      tenantId: 'tenant-a',
      sourceType: 'user',
      isEnabled: true,
      deletedAt: null,
    })
    expect(schedule.isEnabled).toBe(false)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('enables a disabled module-source schedule without counting the user-schedule cap', async () => {
    const { update } = loadCommands()
    const schedule = {
      id: 'job-1',
      tenantId: 'tenant-a',
      organizationId: null,
      scopeType: 'tenant',
      isEnabled: false,
      sourceType: 'module',
      scheduleType: 'interval',
      scheduleValue: '15m',
      timezone: 'UTC',
    }
    const em = makeEm(schedule)
    em.count.mockResolvedValue(2)

    await expect(update.execute({ id: 'job-1', isEnabled: true }, makeCtx(em))).resolves.toEqual({ ok: true })

    expect(em.count).not.toHaveBeenCalled()
    expect(schedule.isEnabled).toBe(true)
    expect(em.flush).toHaveBeenCalled()
  })

  it('does not count an already-enabled schedule when updating other fields', async () => {
    const { update } = loadCommands()
    const schedule = {
      id: 'job-1',
      tenantId: 'tenant-a',
      organizationId: null,
      scopeType: 'tenant',
      isEnabled: true,
      scheduleType: 'interval',
      scheduleValue: '15m',
      timezone: 'UTC',
    }
    const em = makeEm(schedule)

    await expect(update.execute({ id: 'job-1', name: 'Renamed' }, makeCtx(em))).resolves.toEqual({ ok: true })

    expect(em.count).not.toHaveBeenCalled()
    expect(schedule.name).toBe('Renamed')
    expect(em.flush).toHaveBeenCalled()
  })

  it('rejects direct command interval updates below one minute', async () => {
    const { update } = loadCommands()
    const schedule = {
      id: 'job-1',
      tenantId: 'tenant-a',
      organizationId: null,
      scopeType: 'tenant',
      isEnabled: true,
      scheduleType: 'interval',
      scheduleValue: '15m',
      timezone: 'UTC',
      nextRunAt: new Date('2026-01-01T00:15:00.000Z'),
    }
    const em = makeEm(schedule)

    await expect(
      update.execute({ id: 'job-1', scheduleType: 'interval', scheduleValue: '1s' }, makeCtx(em)),
    ).rejects.toMatchObject({
      status: 422,
      body: { error: 'translated:scheduler.error.invalid_schedule_value' },
    })

    expect(schedule.scheduleValue).toBe('15m')
    expect(schedule.nextRunAt).toEqual(new Date('2026-01-01T00:15:00.000Z'))
    expect(em.flush).not.toHaveBeenCalled()
  })
})
