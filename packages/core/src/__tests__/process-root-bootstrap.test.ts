import { EventEmitter } from 'node:events'
import * as kmsDriver from '@open-mercato/shared/lib/encryption/kms-driver'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import type { EventBus } from '@open-mercato/events'
import { asScopedService, registerProcessEventSetup } from '@open-mercato/shared/lib/di/process-registrar'
import { getGlobalEventBus, setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { getAllSyncSubscribers } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { runInRequestScope, runWithRequestScopeContainer, getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { bootstrap, bootstrapProcessRoot, finalizeProcessRoot } from '../bootstrap'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/db/mikro', () => ({ getOrm: jest.fn() }))
jest.mock('@open-mercato/events/index', () => jest.requireActual('../../../events/src/index'), { virtual: true })
jest.mock('@open-mercato/cache', () => ({
  ...jest.requireActual('@open-mercato/cache'),
  createCacheService: () => ({ close: jest.fn().mockResolvedValue(undefined) }),
}))
jest.mock('@open-mercato/shared/lib/ratelimit/service', () => ({
  RateLimiterService: class {
    initialize() { return Promise.resolve() }
    destroy() { return Promise.resolve() }
  },
}))
jest.mock('@open-mercato/shared/lib/encryption/kms', () => {
  const processKms = { isHealthy: () => true }
  return {
    createKmsService: jest.fn(() => processKms),
    writeKmsBootBanner: jest.fn(),
  }
})
jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  TenantDataEncryptionService: class {
    constructor(readonly em: unknown, readonly options: unknown) {}
  },
}))
jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => ({ registerTenantEncryptionSubscriber: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({ isTenantDataEncryptionEnabled: () => false }))
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: jest.fn(() => []) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  getModules: () => jest.requireMock('@open-mercato/shared/lib/modules/registry').getModules(),
}))
jest.mock('@open-mercato/shared/modules/search', () => ({ getSearchModuleConfigs: () => [] }))
jest.mock('@open-mercato/search/di', () => ({ registerScopedSearchModule: jest.fn() }), { virtual: true })
jest.mock('@open-mercato/search', () => ({
  registerSearchModule: jest.fn(),
  searchDeleteMetadata: { event: 'search.delete_record', persistent: false },
  createSearchDeleteSubscriber: (indexer: { deleteRecord: (payload: unknown) => Promise<void> }) =>
    (payload: unknown) => indexer.deleteRecord(payload),
}), { virtual: true })

const modulesMock = jest.mocked(getModules)

async function prepareProcessRoot(root: AwilixContainer) {
  const activate = await bootstrapProcessRoot(root)
  await finalizeProcessRoot(root)
  return activate
}

beforeEach(() => {
  modulesMock.mockReturnValue([])
})

it('can replay the legacy encryption registration after disposing the first caller', async () => {
  const first = createContainer().register({ em: asValue({ id: 'first' }) })
  await bootstrap(first)
  const service = first.resolve('tenantEncryptionService')
  const registration = first.registrations.tenantEncryptionService
  await first.dispose()
  const second = createContainer().register({
    em: asValue({ id: 'second' }),
    cache: asValue({}),
    tenantEncryptionService: registration,
  })
  try {
    expect(second.resolve('tenantEncryptionService')).not.toBe(service)
    expect(second.resolve('tenantEncryptionService').em).toBe(second.resolve('em'))
  } finally {
    await second.dispose()
  }
})

it('keeps process infrastructure across generations and encryption bound to the resolving caller', async () => {
  const firstRoot = createContainer()
  const secondRoot = createContainer()
  await prepareProcessRoot(firstRoot)
  await prepareProcessRoot(secondRoot)
  const first = firstRoot.createScope().register({ em: asValue({ id: 'first' }) })
  const second = firstRoot.createScope().register({ em: asValue({ id: 'second' }) })
  expect(first.resolve('tenantEncryptionService')).not.toBe(second.resolve('tenantEncryptionService'))
  expect(first.resolve('tenantEncryptionService').em).toBe(first.resolve('em'))
  expect(second.resolve('tenantEncryptionService').em).toBe(second.resolve('em'))
  expect(firstRoot.resolve('kmsService')).toBe(secondRoot.resolve('kmsService'))
  expect(firstRoot.resolve('cache')).toBe(secondRoot.resolve('cache'))
  expect(firstRoot.resolve('rateLimiterService')).toBe(secondRoot.resolve('rateLimiterService'))
})

it('closes the KMS driver and preserves default termination or an existing shutdown handler', async () => {
  const signals = new EventEmitter()
  const owner = jest.fn()
  signals.once('SIGINT', owner)
  jest.spyOn(kmsDriver, 'prepareKmsDriver').mockResolvedValue({ kind: 'driver', id: 'example/a', edition: 'oss' })
  const close = jest.spyOn(kmsDriver, 'closeKmsDriver').mockResolvedValue(undefined)
  jest.spyOn(process, 'prependOnceListener').mockImplementation((event, listener) => {
    signals.prependOnceListener(event, listener)
    return process
  })
  const once = jest.spyOn(process, 'once')
  jest.spyOn(process, 'listenerCount').mockImplementation((event) => signals.listenerCount(event))
  const terminate = jest.spyOn(process, 'kill').mockReturnValue(true)
  try {
    await prepareProcessRoot(createContainer())
    signals.emit('SIGINT')
    await Promise.resolve()
    expect(owner).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(terminate).not.toHaveBeenCalled()
    signals.emit('SIGTERM')
    await Promise.resolve()
    expect(close).toHaveBeenCalledTimes(2)
    expect(terminate).toHaveBeenCalledWith(process.pid, 'SIGTERM')
  } finally {
    const onExit = once.mock.calls.find(([event]) => event === 'beforeExit')
    if (onExit) process.removeListener('beforeExit', onExit[1])
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/core/kms-driver-shutdown')]
    jest.restoreAllMocks()
  }
})

it('probes the deployment KMS binding once per process and refuses a fenced database without a selected driver', async () => {
  const { getOrm } = jest.requireMock('@open-mercato/shared/lib/db/mikro') as { getOrm: jest.Mock }
  const execute = jest.fn(async () => [{ status: 'fenced', maintenance_fence_reason: 'rewrap-in-progress' }])
  getOrm.mockResolvedValue({ em: { getConnection: () => ({ execute }) } })
  const previousUrl = process.env.DATABASE_URL
  const previousSelector = process.env.OM_KMS_DRIVER
  process.env.DATABASE_URL = 'postgres://kms-binding-probe.invalid/app'
  delete process.env.OM_KMS_DRIVER
  await kmsDriver.resetKmsDriverStateForTests()
  try {
    await expect(bootstrapProcessRoot(createContainer())).rejects.toMatchObject({ code: 'maintenance_fenced' })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(String(execute.mock.calls[0]?.[0])).toContain('enterprise_kms_bindings')
    expect(String(execute.mock.calls[1]?.[0])).toContain("to_regclass('module_configs')")

    execute.mockResolvedValue([])
    await prepareProcessRoot(createContainer())
    await prepareProcessRoot(createContainer())
    expect(execute).toHaveBeenCalledTimes(4)
  } finally {
    if (previousUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousUrl
    if (previousSelector !== undefined) process.env.OM_KMS_DRIVER = previousSelector
    await kmsDriver.resetKmsDriverStateForTests()
  }
})

it('pins facade delivery and nested ambient execution to its owner after creating a sibling', async () => {
  const root = createContainer()
  const seen: string[] = []
  registerProcessEventSetup(root, (bus) => {
    bus.on('probe.created', async (_payload, context) => {
      await Promise.resolve()
      seen.push(context.resolve<string>('identity'))
      expect(getRequestScopeContainer()?.resolve('identity')).toBe(context.resolve('identity'))
    })
  })
  await prepareProcessRoot(root)
  const first = root.createScope().register({ identity: asValue('first') })
  const second = root.createScope().register({ identity: asValue('second') })
  await runInRequestScope(() => runWithRequestScopeContainer(second, async () => {
    await first.resolve<EventBus>('eventBus').emit('probe.created', {})
    expect(getRequestScopeContainer()).toBe(second)
    await second.resolve<EventBus>('eventBus').emit('probe.created', {})
  }))
  expect(seen).toEqual(['first', 'second'])
})

it('search deletion resolves the emitting caller indexer, never the first scope indexer', async () => {
  const root = createContainer()
  await prepareProcessRoot(root)
  const seen: string[] = []
  root.register({ searchIndexer: asScopedService((caller) => ({
    deleteRecord: async () => { seen.push(caller.resolve('identity')) },
  })) })
  const first = root.createScope().register({ identity: asValue('first') })
  const second = root.createScope().register({ identity: asValue('second') })
  await second.resolve<EventBus>('eventBus').emit('search.delete_record', {})
  await first.resolve<EventBus>('eventBus').emit('search.delete_record', {})
  expect(seen).toEqual(['second', 'first'])
})

it('publishes only on activation and clears deleted synchronous subscribers', async () => {
  const original = { emit: jest.fn().mockResolvedValue(undefined) }
  setGlobalEventBus(original)
  modulesMock.mockReturnValue([{ id: 'probe', subscribers: [{ id: 'probe.changed', event: 'probe.changed', sync: true, handler: () => {} }] }])
  const activateFirst = await prepareProcessRoot(createContainer())
  expect(getGlobalEventBus()).toBe(original)
  activateFirst()
  expect(getAllSyncSubscribers()).toHaveLength(1)
  modulesMock.mockReturnValue([])
  const activateEmpty = await prepareProcessRoot(createContainer())
  expect(getAllSyncSubscribers()).toHaveLength(1)
  activateEmpty()
  expect(getAllSyncSubscribers()).toEqual([])
})

it('a failed setup cannot publish a partial generation', async () => {
  const original = { emit: jest.fn().mockResolvedValue(undefined) }
  setGlobalEventBus(original)
  const root = createContainer()
  registerProcessEventSetup(root, () => { throw new Error('setup failed') })
  await expect(prepareProcessRoot(root)).rejects.toThrow('setup failed')
  expect(getGlobalEventBus()).toBe(original)
})


it('unscoped global emission owns and disposes an isolated caller', async () => {
  const root = createContainer()
  const seen: string[] = []
  registerProcessEventSetup(root, (bus) => {
    bus.on('probe.created', (_payload, context) => { seen.push(context.resolve('identity')) })
  })
  const activate = await prepareProcessRoot(root)
  const caller = root.createScope().register({ identity: asValue('isolated') })
  const dispose = jest.spyOn(caller, 'dispose')
  jest.mocked(createRequestContainer).mockResolvedValue(caller)
  activate()
  await getGlobalEventBus()!.emit('probe.created', {})
  expect(seen).toEqual(['isolated'])
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(getRequestScopeContainer()).toBeNull()
})

it('an explicit queued-job resolver preserves the active job context', async () => {
  const root = createContainer()
  const seen: string[] = []
  registerProcessEventSetup(root, (bus) => {
    bus.on('probe.created', (_payload, context) => {
      seen.push(context.resolve('identity'))
      expect(getRequestScopeContainer()?.resolve('identity')).toBe('job')
    }, { persistent: true })
  })
  await prepareProcessRoot(root)
  const first = root.createScope().register({ identity: asValue('first') })
  const job = root.createScope().register({ identity: asValue('job') })
  await runWithRequestScopeContainer(job, () => first.resolve<EventBus>('eventBus')
    .dispatchQueued!('probe.created', {}, undefined, job.resolve.bind(job)))
  expect(seen).toEqual(['job'])
})


it('a targeted queued retry through the bootstrapped bus runs only the named subscribers', async () => {
  const root = createContainer()
  const seen: string[] = []
  registerProcessEventSetup(root, (bus) => {
    bus.on('probe.retried', () => { seen.push('webhook') }, { persistent: true, id: 'probe.webhook' })
    bus.on('probe.retried', () => { seen.push('failed') }, { persistent: true, id: 'probe.failed' })
  })
  await prepareProcessRoot(root)
  const job = root.createScope().register({ identity: asValue('job') })
  await job.resolve<EventBus>('eventBus')
    .dispatchQueued!('probe.retried', {}, undefined, job.resolve.bind(job), job, ['probe.failed'])
  expect(seen).toEqual(['failed'])
  await Promise.all([job.dispose(), root.dispose()])
})

it('includes late app event hooks once and delivers them with each caller context', async () => {
  const root = createContainer()
  const seen: string[] = []
  const moduleSetup = jest.fn((bus: EventBus) => {
    bus.on('late.created', (_payload, context) => { seen.push(`module:${context.resolve('identity')}`) })
  })
  const appSetup = jest.fn((bus: EventBus) => {
    bus.on('late.created', (_payload, context) => { seen.push(`app:${context.resolve('identity')}`) })
  })
  registerProcessEventSetup(root, moduleSetup)
  await bootstrapProcessRoot(root)
  registerProcessEventSetup(root, appSetup)
  expect(moduleSetup).not.toHaveBeenCalled()
  expect(appSetup).not.toHaveBeenCalled()
  await finalizeProcessRoot(root)
  await finalizeProcessRoot(root)
  const first = root.createScope().register({ identity: asValue('first') })
  const second = root.createScope().register({ identity: asValue('second') })
  await first.resolve<EventBus>('eventBus').emit('late.created', {})
  await second.resolve<EventBus>('eventBus').emit('late.created', {})
  expect(moduleSetup).toHaveBeenCalledTimes(1)
  expect(appSetup).toHaveBeenCalledTimes(1)
  expect(seen).toEqual(['module:first', 'app:first', 'module:second', 'app:second'])
  await Promise.all([first.dispose(), second.dispose(), root.dispose()])
})

it('keeps hooks from an obsolete generation out of the replacement bus', async () => {
  const obsolete = createContainer()
  const current = createContainer()
  const seen: string[] = []
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  await bootstrapProcessRoot(obsolete)
  registerProcessEventSetup(obsolete, async (bus) => {
    await blocked
    bus.on('generation.created', () => { seen.push('obsolete') })
  })
  const finishing = finalizeProcessRoot(obsolete)
  await bootstrapProcessRoot(current)
  registerProcessEventSetup(current, (bus) => {
    bus.on('generation.created', () => { seen.push('current') })
  })
  await finalizeProcessRoot(current)
  release()
  await finishing
  const caller = current.createScope()
  await caller.resolve<EventBus>('eventBus').emit('generation.created', {})
  expect(seen).toEqual(['current'])
  await Promise.all([caller.dispose(), current.dispose(), obsolete.dispose()])
})

it('rebinds cached legacy event definitions to a later caller after the original is disposed', async () => {
  const observed: unknown[] = []
  modulesMock.mockReturnValue([{
    id: 'probe',
    subscribers: [{
      id: 'legacy-probe',
      event: 'probe.created',
      persistent: false,
      handler: (_payload, context) => { observed.push(context.resolve('em')) },
    }],
  }])
  const first = createContainer().register({ em: asValue({ caller: 'first' }) })
  await bootstrap(first)
  const cachedResolver = first.registrations.eventBus
  const firstBus = first.resolve<EventBus>('eventBus')
  await first.dispose()
  const secondEm = { caller: 'second' }
  const second = createContainer().register({ em: asValue(secondEm), eventBus: cachedResolver })
  const secondBus = second.resolve<EventBus>('eventBus')

  await secondBus.emit('probe.created', {})

  expect(secondBus).not.toBe(firstBus)
  expect(observed).toEqual([secondEm])
  await second.dispose()
})

it('resolves the search-delete indexer from the later legacy caller', async () => {
  const firstIndexer = { deleteRecord: jest.fn().mockResolvedValue(undefined) }
  const secondIndexer = { deleteRecord: jest.fn().mockResolvedValue(undefined) }
  const first = createContainer().register({
    em: asValue({ caller: 'first' }),
    searchIndexer: asValue(firstIndexer),
  })
  await bootstrap(first)
  const cachedResolver = first.registrations.eventBus
  await first.dispose()
  const second = createContainer().register({
    em: asValue({ caller: 'second' }),
    searchIndexer: asValue(secondIndexer),
    eventBus: cachedResolver,
  })
  const payload = { entityId: 'probe:record', recordId: 'second-record' }

  await second.resolve<EventBus>('eventBus').emit('search.delete_record', payload)

  expect(firstIndexer.deleteRecord).not.toHaveBeenCalled()
  expect(secondIndexer.deleteRecord).toHaveBeenCalledWith(payload)
  await second.dispose()
})

it('hands inline subscribers the later legacy caller container, never the bootstrap one', async () => {
  const observed: unknown[] = []
  modulesMock.mockReturnValue([{
    id: 'probe',
    subscribers: [{
      id: 'legacy-container-probe',
      event: 'probe.created',
      persistent: false,
      handler: (_payload, context) => {
        observed.push(context.container)
        context.container?.register({ auth: asValue(`override-${context.resolve('identity')}`) })
      },
    }],
  }])
  const first = createContainer().register({ identity: asValue('first'), auth: asValue('first-auth') })
  await bootstrap(first)
  const cachedResolver = first.registrations.eventBus
  const second = createContainer().register({
    identity: asValue('second'),
    auth: asValue('second-auth'),
    eventBus: cachedResolver,
  })

  await second.resolve<EventBus>('eventBus').emit('probe.created', {})

  expect(observed).toEqual([second])
  expect(second.resolve('auth')).toBe('override-second')
  expect(first.resolve('auth')).toBe('first-auth')
  await first.dispose()
  await second.dispose()
})

it('binds process-root subscriber containers to the resolving caller and forwards a queued-job container', async () => {
  const root = createContainer()
  const seen: unknown[] = []
  registerProcessEventSetup(root, (bus) => {
    bus.on('probe.created', (_payload, context) => { seen.push(context.container) })
    bus.on('probe.queued', async (_payload, context) => {
      seen.push(context.container)
      await getRequestScopeContainer()?.resolve<EventBus>('eventBus').emit('probe.nested', {})
    }, { persistent: true })
    bus.on('probe.nested', (_payload, context) => { seen.push(context.resolve('identity')) })
  })
  await prepareProcessRoot(root)
  const first = root.createScope().register({ identity: asValue('first') })
  const second = root.createScope().register({ identity: asValue('second') })
  const job = root.createScope().register({ identity: asValue('job') })

  await first.resolve<EventBus>('eventBus').emit('probe.created', {})
  await second.resolve<EventBus>('eventBus').emit('probe.created', {})
  await runWithRequestScopeContainer(second, async () => {
    await first.resolve<EventBus>('eventBus').dispatchQueued!('probe.queued', {}, undefined, job.resolve.bind(job), job)
    expect(getRequestScopeContainer()).toBe(second)
  })

  expect(seen).toEqual([first, second, job, 'job'])
})

it('prints the KMS boot banner from both bootstrap entry points with their KMS service', async () => {
  const { writeKmsBootBanner } = jest.requireMock('@open-mercato/shared/lib/encryption/kms') as { writeKmsBootBanner: jest.Mock }
  writeKmsBootBanner.mockClear()
  const root = createContainer()
  await bootstrapProcessRoot(root)
  expect(writeKmsBootBanner).toHaveBeenCalledWith(root.resolve('kmsService'))
  const container = createContainer()
  container.register({ em: asValue({}) })
  await bootstrap(container).catch(() => undefined)
  expect(writeKmsBootBanner).toHaveBeenCalledTimes(2)
  await root.dispose()
})
