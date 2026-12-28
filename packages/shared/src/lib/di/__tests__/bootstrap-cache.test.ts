// Unit tests for the Phase 5 process-scoped bootstrap once-guard.
//
// The once-guard caches `cache`, `eventBus`, `kmsService`, etc. on
// `globalThis` after the first `createRequestContainer()` call so that
// subsequent calls in the same process re-register those services
// directly without re-importing `@open-mercato/core/bootstrap`.
// `registerDiRegistrars` clears the cache so HMR sees fresh subscribers.
// `OM_BOOTSTRAP_CACHE` gates the whole behavior; default OFF.

import { asValue } from 'awilix'
import type { AwilixContainer } from 'awilix'
import { asScopedService } from '../process-registrar'
import { createEventBus, type EventBus } from '@open-mercato/events'

// Mock the deep ORM/engine imports BEFORE importing container.ts so we can
// exercise the bootstrap once-guard without pulling in MikroORM decorators.
jest.mock(
  '@open-mercato/shared/lib/db/mikro',
  () => {
    const baseEm = {
      fork: () => ({ ...baseEm }),
      getRepository: () => ({ find: async () => [], findOne: async () => null }),
    }
    return {
      __esModule: true,
      getOrm: async () => ({ em: baseEm }),
      getOrmEntities: () => [],
      registerOrmEntities: () => {},
    }
  },
  { virtual: false },
)

jest.mock(
  '@mikro-orm/core',
  () => ({
    ...jest.requireActual<typeof import('@mikro-orm/core')>('@mikro-orm/core'),
    __esModule: true,
    RequestContext: { getEntityManager: () => null },
  }),
  { virtual: true },
)

jest.mock(
  '@open-mercato/shared/lib/query/engine',
  () => ({ __esModule: true, BasicQueryEngine: class {} }),
  { virtual: false },
)

jest.mock(
  '@open-mercato/shared/lib/data/engine',
  () => ({ __esModule: true, DefaultDataEngine: class {} }),
  { virtual: false },
)

jest.mock(
  '@open-mercato/shared/lib/commands',
  () => ({
    __esModule: true,
    commandRegistry: {},
    CommandBus: class { constructor() {} },
  }),
  { virtual: false },
)

jest.mock(
  '@open-mercato/shared/modules/overrides',
  () => ({
    __esModule: true,
    applyDiOverridesToContainer: () => {},
    applyModuleOverridesToModules: (modules: unknown[]) => modules,
    applyComponentOverridesToEntries: (entries: unknown[]) => entries,
  }),
  { virtual: false },
)

const {
  registerAppDiRegistrar,
  registerDiRegistrars,
  resetBootstrapCache,
} = require('@open-mercato/shared/lib/di/container')

const bootstrapMock = jest.fn(async (container: AwilixContainer) => {
  container.register({
    cache: asValue({ __value: 'cache-value' }),
    eventBus: asScopedService((caller) => Object.assign(
      createEventBus({ resolve: caller.resolve.bind(caller), queueStrategy: 'local' }),
      { __value: 'event-bus-value' },
    )),
    tenantEncryptionService: asValue({ isEnabled: () => true, __value: 'enc' }),
  })
})

jest.mock(
  '@open-mercato/core/bootstrap',
  () => ({
    __esModule: true,
    bootstrap: (container: AwilixContainer) => bootstrapMock(container),
  }),
  { virtual: true },
)

const subscriberRegistered = jest.fn()
jest.mock(
  '@open-mercato/shared/lib/encryption/subscriber',
  () => ({
    __esModule: true,
    registerTenantEncryptionSubscriber: (...args: unknown[]) => subscriberRegistered(...args),
  }),
  { virtual: true },
)

const ORIGINAL_FLAG = process.env.OM_BOOTSTRAP_CACHE
const originalRootFlag = process.env.OM_PROCESS_CONTAINER_ROOT

describe('legacy bootstrap once-guard cache', () => {
  beforeEach(() => {
    process.env.OM_PROCESS_CONTAINER_ROOT = 'off'
    resetBootstrapCache()
    registerAppDiRegistrar(null)
    bootstrapMock.mockClear()
    subscriberRegistered.mockClear()
    registerDiRegistrars([])
  })

  afterAll(() => {
    if (originalRootFlag === undefined) delete process.env.OM_PROCESS_CONTAINER_ROOT
    else process.env.OM_PROCESS_CONTAINER_ROOT = originalRootFlag
    if (ORIGINAL_FLAG === undefined) delete process.env.OM_BOOTSTRAP_CACHE
    else process.env.OM_BOOTSTRAP_CACHE = ORIGINAL_FLAG
  })

  it('resetBootstrapCache clears the process-scoped bootstrap cache and encryption flag', () => {
    const g = globalThis as Record<string, unknown>
    g.__openMercatoBootstrapCache__ = { cache: { tag: 'memo' } }
    g.__openMercatoEncryptionEnabledCache__ = true
    resetBootstrapCache()
    expect(g.__openMercatoBootstrapCache__).toBeNull()
    expect(g.__openMercatoEncryptionEnabledCache__).toBeUndefined()
  })

  it('runs bootstrap() on the first createRequestContainer() and replays cached services on the second when OM_BOOTSTRAP_CACHE=1', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const first = await createRequestContainer()
    expect(bootstrapMock).toHaveBeenCalledTimes(1)
    expect(first.resolve('cache')).toMatchObject({ __value: 'cache-value' })

    const second = await createRequestContainer()
    // Bootstrap MUST NOT run again — the cached entries are replayed.
    expect(bootstrapMock).toHaveBeenCalledTimes(1)
    expect(second.resolve('cache')).toMatchObject({ __value: 'cache-value' })
    expect(second.resolve('eventBus')).toMatchObject({ __value: 'event-bus-value' })
  })

  it('registers each encryption subscriber with its own service after cached replay', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    bootstrapMock.mockImplementationOnce(async (container) => {
      container.register({
        tenantEncryptionService: asScopedService((caller) => ({ em: caller.resolve('em'), isEnabled: () => true })),
      })
    })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const first = await createRequestContainer()
    const firstService = first.resolve('tenantEncryptionService')
    const firstEm = first.resolve('em')
    await first.dispose()
    const second = await createRequestContainer()
    try {
      const secondService = second.resolve<{ em: unknown }>('tenantEncryptionService')
      expect(secondService.em).toBe(second.resolve('em'))
      expect(secondService.em).not.toBe(firstEm)
      expect(subscriberRegistered.mock.calls.at(-1)?.[0]).toBe(secondService.em)
      expect(bootstrapMock).toHaveBeenCalledTimes(1)
      expect(secondService).not.toBe(firstService)
      expect(second.resolve('tenantEncryptionService')).toBe(secondService)
      expect(subscriberRegistered.mock.calls.at(-1)?.[1]).toBe(secondService)
    } finally {
      await second.dispose()
    }
  })

  it('replays a caller-scoped event bus resolver after the first caller is disposed', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const first = await createRequestContainer()
    first.register({ em: asValue({ caller: 'first' }) })
    const firstBus = first.resolve<EventBus>('eventBus')
    await first.dispose()

    const second = await createRequestContainer()
    const secondEm = { caller: 'second' }
    second.register({ em: asValue(secondEm) })
    const secondBus = second.resolve<EventBus>('eventBus')
    const observed: unknown[] = []
    secondBus.on('bootstrap.probe', (_payload, context) => {
      observed.push(context.resolve('em'))
    })

    await secondBus.emit('bootstrap.probe', {})

    expect(bootstrapMock).toHaveBeenCalledTimes(1)
    expect(secondBus).not.toBe(firstBus)
    expect(observed).toEqual([secondEm])
    await second.dispose()
  })

  it('runs bootstrap() on every createRequestContainer() when OM_BOOTSTRAP_CACHE is unset (default)', async () => {
    delete process.env.OM_BOOTSTRAP_CACHE
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    await createRequestContainer()
    await createRequestContainer()
    expect(bootstrapMock).toHaveBeenCalledTimes(2)
  })

  it('binds each new container to the active request scope and leaves no binding outside one', async () => {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { runInRequestScope, getRequestScopeContainer } = await import('@open-mercato/shared/lib/di/request-scope')
    const unscoped = await createRequestContainer()
    expect(unscoped).toBeDefined()
    expect(getRequestScopeContainer()).toBeNull()
    await runInRequestScope(async () => {
      const first = await createRequestContainer()
      expect(getRequestScopeContainer()).toBe(first)
      const second = await createRequestContainer()
      expect(getRequestScopeContainer()).toBe(second)
    })
  })

  it('resolves the default optimistic-lock guard in CLASSIC injection mode', async () => {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()

    expect(container.resolve('crudMutationGuardService')).toEqual(expect.objectContaining({
      validateMutation: expect.any(Function),
      afterMutationSuccess: expect.any(Function),
    }))
  })

  it('runs the explicitly registered app DI registrar for each request container', async () => {
    const appDiRegistrar = jest.fn(async (container: AwilixContainer) => {
      container.register({ appLevelService: asValue('app-level') })
    })
    registerAppDiRegistrar(appDiRegistrar)

    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()

    expect(appDiRegistrar).toHaveBeenCalledTimes(1)
    expect(appDiRegistrar).toHaveBeenCalledWith(container)
    expect(container.resolve('appLevelService')).toBe('app-level')
  })

  it('preserves the app DI registrar when a CLI-style bootstrap omits the option', async () => {
    const appDiRegistrar = jest.fn((container: AwilixContainer) => {
      container.register({ appLevelService: asValue('preserved') })
    })
    registerAppDiRegistrar(appDiRegistrar)

    const { createBootstrap, resetBootstrapState } = await import('@open-mercato/shared/lib/bootstrap/factory')
    resetBootstrapState()
    createBootstrap({
      modules: [],
      entities: [],
      diRegistrars: [],
      entityIds: {},
      dashboardWidgetEntries: [],
      injectionWidgetEntries: [],
      injectionTables: [],
    })()

    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()

    expect(appDiRegistrar).toHaveBeenCalledTimes(1)
    expect(container.resolve('appLevelService')).toBe('preserved')
  })

  it('rethrows a cache provider selection failure from the optional bootstrap instead of tolerating it', async () => {
    const { CacheProviderError } = await import('@open-mercato/shared/lib/cache/providers')
    const providerError = new CacheProviderError('not_registered', 'Cache provider "acme/fake" is selected but not registered by the application')
    bootstrapMock.mockImplementationOnce(async () => { throw providerError })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')

    await expect(createRequestContainer()).rejects.toBe(providerError)
  })

  it('rethrows a selected KMS driver startup failure so requests never run without encryption', async () => {
    const { KmsDriverError } = await import('@open-mercato/shared/lib/encryption/kms-driver')
    const driverError = new KmsDriverError('unavailable', '[internal] The acme/kms KMS driver could not start.')
    bootstrapMock.mockImplementationOnce(async () => { throw driverError })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')

    await expect(createRequestContainer()).rejects.toBe(driverError)
  })

  it('rethrows a missing tenant encryption key refusal so production never stores plaintext', async () => {
    const { TenantEncryptionKeyMissingError } = await import('@open-mercato/shared/lib/encryption/keyRequirement')
    const refusal = new TenantEncryptionKeyMissingError()
    bootstrapMock.mockImplementationOnce(async () => { throw refusal })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')

    await expect(createRequestContainer()).rejects.toBe(refusal)
  })

  it('rethrows a missing tenant key refusal from an app DI override', async () => {
    const { TenantEncryptionKeyMissingError } = await import('@open-mercato/shared/lib/encryption/keyRequirement')
    const refusal = new TenantEncryptionKeyMissingError()
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    registerAppDiRegistrar(() => { throw refusal })

    await expect(createRequestContainer()).rejects.toBe(refusal)
  })

  it('rethrows a rate-limit provider startup failure from the optional bootstrap instead of tolerating it', async () => {
    const { RateLimitProviderError } = await import('@open-mercato/shared/lib/ratelimit/provider')
    const providerError = new RateLimitProviderError('unavailable', 'Rate-limit provider "acme/redis" failed startup healthcheck')
    bootstrapMock.mockImplementationOnce(async () => { throw providerError })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')

    await expect(createRequestContainer()).rejects.toBe(providerError)
  })

  it('rethrows a rate-limit admission provider startup failure from the optional bootstrap instead of tolerating it', async () => {
    const { RateLimitAdmissionProviderError } = await import('@open-mercato/shared/lib/ratelimit/admission')
    const admissionError = new RateLimitAdmissionProviderError('not_registered', '[internal] Admission provider not registered')
    bootstrapMock.mockImplementationOnce(async () => { throw admissionError })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')

    await expect(createRequestContainer()).rejects.toBe(admissionError)
  })

  it('still tolerates non-provider bootstrap failures in the optional bootstrap', async () => {
    bootstrapMock.mockImplementationOnce(async () => { throw new Error('unrelated bootstrap failure') })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')

    const container = await createRequestContainer()

    expect(container.hasRegistration('cache')).toBe(false)
  })

  it('registerDiRegistrars clears the cache so HMR re-runs bootstrap on the next request', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    await createRequestContainer()
    expect(bootstrapMock).toHaveBeenCalledTimes(1)
    registerDiRegistrars([])
    await createRequestContainer()
    expect(bootstrapMock).toHaveBeenCalledTimes(2)
  })

  it('registers the encryption subscriber per request without consulting tenantEncryptionService.isEnabled()', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    let isEnabledCalls = 0
    bootstrapMock.mockImplementationOnce(async (container: any) => {
      container.register({
        cache: asValue({ __value: 'cache-value' }),
        eventBus: asValue({ __value: 'event-bus-value' }),
        tenantEncryptionService: asValue({
          isEnabled: () => {
            isEnabledCalls += 1
            return true
          },
        }),
      })
    })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    await createRequestContainer()
    await createRequestContainer()
    await createRequestContainer()
    // The registration decision reads the static config toggle (memoized on
    // globalThis), never the service's health-sensitive isEnabled() — see #5948.
    expect(isEnabledCalls).toBe(0)
    expect(subscriberRegistered).toHaveBeenCalledTimes(3)
  })

  // Regression for issue #5948: `isEnabled()` is `config && kms.isHealthy()`, so
  // memoizing it for the process lifetime pinned a transient Vault outage into a
  // permanent "encryption off" verdict — the subscriber was never registered
  // again on any later request, and every ORM write stayed plaintext until the
  // process restarted.
  it('keeps registering the encryption subscriber while the KMS is unhealthy', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    bootstrapMock.mockImplementationOnce(async (container: any) => {
      container.register({
        cache: asValue({ __value: 'cache-value' }),
        eventBus: asValue({ __value: 'event-bus-value' }),
        // KMS is down for the whole run: isEnabled() never returns true.
        tenantEncryptionService: asValue({ isEnabled: () => false }),
      })
    })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    await createRequestContainer()
    await createRequestContainer()

    // Registration must not depend on live KMS health — the subscriber itself
    // re-checks it per read/write, so it resumes encrypting on recovery.
    expect(subscriberRegistered).toHaveBeenCalledTimes(2)
  })

  it('skips registration when the encryption service cannot report its enabled state', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    bootstrapMock.mockImplementationOnce(async (container: any) => {
      container.register({
        cache: asValue({ __value: 'cache-value' }),
        eventBus: asValue({ __value: 'event-bus-value' }),
        // A DI override supplying a partial service: the subscriber would throw
        // on every read/write calling isEnabled(), so it must not be registered.
        tenantEncryptionService: asValue({ __value: 'no-isEnabled' }),
      })
    })
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    await createRequestContainer()
    expect(subscriberRegistered).not.toHaveBeenCalled()
  })

  it('does not register the encryption subscriber when encryption is disabled by config', async () => {
    process.env.OM_BOOTSTRAP_CACHE = '1'
    const originalToggle = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    try {
      const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
      await createRequestContainer()
      await createRequestContainer()
      expect(subscriberRegistered).not.toHaveBeenCalled()
    } finally {
      if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    }
  })
})
