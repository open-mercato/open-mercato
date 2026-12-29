import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { SchedulerService, type ScheduleRegistration } from '../schedulerService'
import type { ScheduledJob } from '../../data/entities.js'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE
process.env.ENABLE_CRUD_API_CACHE = 'true'

afterAll(() => {
  if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
  else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
})

const registration: ScheduleRegistration = {
  id: 'module-schedule-1',
  name: 'Example job',
  scopeType: 'tenant',
  tenantId: 'tenant-1',
  scheduleType: 'cron',
  scheduleValue: '*/15 * * * *',
  timezone: 'UTC',
  targetType: 'queue',
  targetQueue: 'example.queue',
  sourceType: 'module',
  sourceModule: 'example',
}

const collectionTag = 'crud:scheduler.job:tenant:tenant-1:org:null:collection'
const recordTag = 'crud:scheduler.job:tenant:tenant-1:record:module-schedule-1'

function createEm(existing: Partial<ScheduledJob> | null = null) {
  return {
    findOne: jest.fn().mockResolvedValue(existing),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    fork: jest.fn(),
  }
}

function createContainer() {
  const cache = {
    get: jest.fn(),
    set: jest.fn(),
    deleteByTags: jest.fn().mockResolvedValue(1),
  }
  const dataEngine = { emitOrmEntityEvent: jest.fn().mockResolvedValue(undefined) }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'cache') return cache
      if (name === 'dataEngine') return dataEngine
      throw new Error(`[internal] unexpected resolve: ${name}`)
    }),
  }
  return { cache, dataEngine, container: container as unknown as AwilixContainer }
}

function existingSchedule(overrides: Partial<ScheduledJob> = {}): Partial<ScheduledJob> {
  return {
    id: registration.id,
    name: registration.name,
    description: null,
    scopeType: 'tenant',
    organizationId: null,
    tenantId: 'tenant-1',
    scheduleType: 'cron',
    scheduleValue: '*/15 * * * *',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: 'example.queue',
    targetCommand: null,
    targetPayload: null,
    requireFeature: null,
    sourceType: 'module',
    sourceModule: 'example',
    isEnabled: true,
    nextRunAt: new Date(),
    triggerRevision: 1,
    ...overrides,
  }
}

describe('SchedulerService CRUD side effects (#11504)', () => {
  it('invalidates the scheduled-jobs list cache and indexes a row created by register()', async () => {
    const em = createEm(null)
    const { cache, dataEngine, container } = createContainer()
    const service = new SchedulerService(() => ({ fork: () => em }) as unknown as EntityManager, undefined, container)

    await service.register(registration)

    expect(cache.deleteByTags).toHaveBeenCalledTimes(1)
    expect(cache.deleteByTags.mock.calls[0][0]).toEqual(expect.arrayContaining([collectionTag, recordTag]))
    expect(dataEngine.emitOrmEntityEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'created',
      identifiers: { id: registration.id, organizationId: null, tenantId: 'tenant-1' },
      indexer: { entityType: 'scheduler:scheduled_job' },
    }))
  })

  it('reports an update when register() changes an existing row', async () => {
    const schedule = existingSchedule()
    const em = createEm(schedule)
    const { cache, dataEngine, container } = createContainer()
    const service = new SchedulerService(() => ({ fork: () => em }) as unknown as EntityManager, undefined, container)

    await service.register({ ...registration, scheduleValue: '*/30 * * * *', isEnabled: false })

    expect(schedule.isEnabled).toBe(false)
    expect(cache.deleteByTags.mock.calls[0][0]).toEqual(expect.arrayContaining([collectionTag, recordTag]))
    expect(dataEngine.emitOrmEntityEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated' }))
  })

  it('defers the side effects of a transactional register() until the caller commits', async () => {
    const txEm = createEm(null)
    const { cache, dataEngine, container } = createContainer()
    const service = new SchedulerService(() => createEm() as unknown as EntityManager, undefined, container)
    const afterCommit: Array<() => Promise<void>> = []

    await service.register(registration, {
      em: txEm as unknown as EntityManager,
      afterCommit: (callback) => afterCommit.push(callback),
    })

    expect(cache.deleteByTags).not.toHaveBeenCalled()
    expect(dataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()

    await afterCommit[0]()

    expect(cache.deleteByTags).toHaveBeenCalledTimes(1)
    expect(dataEngine.emitOrmEntityEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'created' }))
  })

  it('runs the side effects for update(), enable() and disable()', async () => {
    const schedule = existingSchedule()
    const em = createEm(schedule)
    const { cache, dataEngine, container } = createContainer()
    const service = new SchedulerService(() => ({ fork: () => em }) as unknown as EntityManager, undefined, container)

    await service.update(registration.id, { scheduleValue: '0 * * * *' })
    await service.disable(registration.id)
    await service.enable(registration.id)

    expect(cache.deleteByTags).toHaveBeenCalledTimes(3)
    expect(dataEngine.emitOrmEntityEvent).toHaveBeenCalledTimes(3)
    for (const [call] of dataEngine.emitOrmEntityEvent.mock.calls) {
      expect(call).toEqual(expect.objectContaining({ action: 'updated' }))
    }
  })

  it('removes the row from the query index and the list cache on unregister()', async () => {
    const schedule = existingSchedule()
    const em = createEm(schedule)
    em.remove.mockReturnValue(em)
    const { cache, dataEngine, container } = createContainer()
    const service = new SchedulerService(() => ({ fork: () => em }) as unknown as EntityManager, undefined, container)

    await service.unregister(registration.id)

    expect(cache.deleteByTags.mock.calls[0][0]).toEqual(expect.arrayContaining([collectionTag, recordTag]))
    expect(dataEngine.emitOrmEntityEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'deleted',
      indexer: { entityType: 'scheduler:scheduled_job' },
    }))
  })

  it('runs the side effects for a metadata-only ensureModuleSchedule() change and skips unchanged reseeds', async () => {
    const schedule = existingSchedule({ name: 'Old name' })
    const em = createEm(schedule)
    const { cache, dataEngine, container } = createContainer()
    const service = new SchedulerService(() => ({ fork: () => em }) as unknown as EntityManager, undefined, container)

    await service.ensureModuleSchedule(registration)

    expect(schedule.name).toBe(registration.name)
    expect(cache.deleteByTags).toHaveBeenCalledTimes(1)
    expect(dataEngine.emitOrmEntityEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated' }))

    await service.ensureModuleSchedule(registration)

    expect(cache.deleteByTags).toHaveBeenCalledTimes(1)
    expect(dataEngine.emitOrmEntityEvent).toHaveBeenCalledTimes(1)
  })

  it('keeps the write successful when a side effect fails', async () => {
    const em = createEm(null)
    const { cache, dataEngine, container } = createContainer()
    cache.deleteByTags.mockRejectedValue(new Error('cache down'))
    dataEngine.emitOrmEntityEvent.mockRejectedValue(new Error('index down'))
    const service = new SchedulerService(() => ({ fork: () => em }) as unknown as EntityManager, undefined, container)

    await expect(service.register(registration)).resolves.toBeUndefined()
    expect(em.flush).toHaveBeenCalled()
  })
})
