import {
  SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  SchedulerTriggerProviderError,
  assertSchedulerTriggerProviderContract,
  closeSchedulerTriggerProviders,
  defineSchedulerTriggerProviderRegistration,
  getActiveSchedulerTriggerProvider,
  initializeSchedulerTriggerProviders,
  readSchedulerTriggerStatus,
  resetSchedulerTriggerProviderRuntimeForTests,
  resolveSchedulerTriggerProviderForOperations,
  resolveSchedulerTriggerSelection,
  shouldAutoSpawnSchedulerController,
  type SchedulerTriggerProvider,
  type SchedulerTriggerProviderDefinition,
  type SchedulerTriggerProviderRegistration,
} from '../../trigger-provider.js'

import bullmqMetadata from '@open-mercato/scheduler-provider-bullmq/package.json'
import postgresMetadata from '@open-mercato/scheduler-provider-postgres/package.json'

const providerCases = [
  {
    metadata: bullmqMetadata,
    loadCurrent: () => import('@open-mercato/scheduler-provider-bullmq'),
    id: 'open-mercato/bullmq',
    removedLegacySelector: '@open-mercato/scheduler-trigger-bullmq',
  },
  {
    metadata: postgresMetadata,
    loadCurrent: () => import('@open-mercato/scheduler-provider-postgres'),
    id: 'open-mercato/postgres',
    removedLegacySelector: '@open-mercato/scheduler-trigger-postgres',
  },
]

function createFakeRegistration(overrides: {
  id?: string
  packageName?: string
  edition?: 'oss' | 'enterprise'
  activeClock?: boolean
  requiredExecutionBaseline?: 'async' | 'local'
  healthState?: 'healthy' | 'degraded' | 'unknown'
  reasonCode?: string
  closeSpy?: jest.Mock
  startSpy?: jest.Mock
} = {}): SchedulerTriggerProviderRegistration {
  const id = overrides.id ?? 'open-mercato/bullmq'
  const packageName = overrides.packageName ?? '@open-mercato/scheduler-provider-bullmq'
  const edition = overrides.edition ?? 'oss'
  const activeClock = overrides.activeClock ?? false
  const requiredExecutionBaseline = overrides.requiredExecutionBaseline ?? 'async'
  const closeSpy = overrides.closeSpy ?? jest.fn(async () => undefined)
  const startSpy = overrides.startSpy ?? jest.fn(async () => undefined)

  const provider: SchedulerTriggerProvider = {
    id,
    contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
    packageVersion: '0.11.0',
    edition,
    capabilities: {
      activeClock,
      requiredExecutionBaseline,
      supportsNativeInspection: !activeClock,
      supportsExecutionHistory: true,
    },
    reconcile: jest.fn(async () => undefined),
    getNextRun: jest.fn(async () => null),
    checkHealth: jest.fn(async () => ({
      state: overrides.healthState ?? 'healthy',
      observedAt: '2026-12-11T12:00:00.000Z',
      ...(overrides.reasonCode ? { reasonCode: overrides.reasonCode } : {}),
    })),
    ...(activeClock ? { start: startSpy } : {}),
    close: closeSpy,
  }

  const definition: SchedulerTriggerProviderDefinition = {
    id,
    contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
    packageVersion: '0.11.0',
    edition,
    capabilities: provider.capabilities,
    createProvider: () => provider,
  }

  return defineSchedulerTriggerProviderRegistration({
    packageMetadata: {
      name: packageName,
      version: '0.11.0',
      openMercato: {
        schedulerTriggerProvider: {
          contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
          id,
          edition,
        },
      },
    },
    load: async () => definition,
  })
}

describe('scheduler trigger-provider runtime', () => {
  beforeEach(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests()
  })

  afterEach(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests()
  })

  it.each(providerCases)('loads canonical provider packages by id and package name for $id', async (entry) => {
    const current = await entry.loadCurrent()
    for (const selector of [entry.id, entry.metadata.name]) {
      const env = {
        QUEUE_STRATEGY: 'async',
        OM_SCHEDULER_TRIGGER_PROVIDER: selector,
      }
      expect(shouldAutoSpawnSchedulerController(env)).toBe(entry.id === 'open-mercato/postgres')
      await initializeSchedulerTriggerProviders([
        defineSchedulerTriggerProviderRegistration({
          packageMetadata: entry.metadata,
          load: async () => current.schedulerTriggerProvider,
        }),
      ], { env })
      expect(getActiveSchedulerTriggerProvider()?.id).toBe(entry.id)
      await resetSchedulerTriggerProviderRuntimeForTests()
    }
  })

  it.each(providerCases)('rejects removed legacy selector $removedLegacySelector with not_registered', async (entry) => {
    const current = await entry.loadCurrent()
    const env = {
      QUEUE_STRATEGY: 'async',
      OM_SCHEDULER_TRIGGER_PROVIDER: entry.removedLegacySelector,
    }
    expect(shouldAutoSpawnSchedulerController(env)).toBe(false)
    await expect(
      initializeSchedulerTriggerProviders([
        defineSchedulerTriggerProviderRegistration({
          packageMetadata: entry.metadata,
          load: async () => current.schedulerTriggerProvider,
        }),
      ], { env }),
    ).rejects.toMatchObject({
      name: 'SchedulerTriggerProviderError',
      code: 'not_registered',
    })
    expect(getActiveSchedulerTriggerProvider()).toBeNull()
  })

  it('retains default local/async paths when OM_SCHEDULER_TRIGGER_PROVIDER is unset', async () => {
    expect(resolveSchedulerTriggerSelection({ QUEUE_STRATEGY: 'local' })).toEqual({
      mode: 'default',
      providerId: 'open-mercato/local',
      queueBaseline: 'local',
    })
    expect(resolveSchedulerTriggerSelection({ QUEUE_STRATEGY: 'async' })).toEqual({
      mode: 'default',
      providerId: 'open-mercato/bullmq',
      queueBaseline: 'async',
    })

    await initializeSchedulerTriggerProviders([], { env: { QUEUE_STRATEGY: 'local' } })
    expect(getActiveSchedulerTriggerProvider()).toBeNull()
    expect(shouldAutoSpawnSchedulerController({ QUEUE_STRATEGY: 'local' })).toBe(true)
    expect(shouldAutoSpawnSchedulerController({ QUEUE_STRATEGY: 'async' })).toBe(false)
  })

  it('retries an explicit provider after a transient load failure', async () => {
    const env = { QUEUE_STRATEGY: 'async', OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/bullmq' }
    const registration = createFakeRegistration()
    const load = jest.fn(registration.load).mockRejectedValueOnce(new Error('temporary provider outage'))
    const entry = { ...registration, load }
    await expect(initializeSchedulerTriggerProviders([entry], { env })).rejects.toMatchObject({ code: 'load_failed' })
    await initializeSchedulerTriggerProviders([entry], { env })
    expect(load).toHaveBeenCalledTimes(2)
    expect(getActiveSchedulerTriggerProvider()?.id).toBe('open-mercato/bullmq')
  })

  it('drains a pending provider and permits a fresh initialization after close', async () => {
    const env = { QUEUE_STRATEGY: 'async', OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/bullmq' }
    const closeSpy = jest.fn(async () => undefined)
    const registration = createFakeRegistration({ closeSpy })
    const starting = initializeSchedulerTriggerProviders([registration], { env })
    await Promise.all([starting, closeSchedulerTriggerProviders()])
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(getActiveSchedulerTriggerProvider()).toBeNull()
    await initializeSchedulerTriggerProviders([registration], { env })
    expect(getActiveSchedulerTriggerProvider()?.id).toBe('open-mercato/bullmq')
  })

  it('loads a registered explicit provider by canonical id or package name and checks contract', async () => {
    const closeSpy = jest.fn(async () => undefined)
    const reg = createFakeRegistration({ closeSpy })

    await initializeSchedulerTriggerProviders([reg], {
      env: {
        QUEUE_STRATEGY: 'async',
        OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/bullmq',
      },
    })

    const active = getActiveSchedulerTriggerProvider()
    expect(active).not.toBeNull()
    expect(active?.id).toBe('open-mercato/bullmq')
    assertSchedulerTriggerProviderContract(active!)

    const { status } = await readSchedulerTriggerStatus({
      env: {
        QUEUE_STRATEGY: 'async',
        OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/bullmq',
      },
    })
    expect(status).toEqual({
      provider: 'open-mercato/bullmq',
      mode: 'explicit',
      state: 'healthy',
      observedAt: '2026-12-11T12:00:00.000Z',
    })

    await closeSchedulerTriggerProviders()
    await closeSchedulerTriggerProviders()
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('refuses an unregistered explicit provider with not_registered and starts nothing', async () => {
    await expect(
      initializeSchedulerTriggerProviders([createFakeRegistration()], {
        env: {
          QUEUE_STRATEGY: 'async',
          OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/missing',
        },
      }),
    ).rejects.toMatchObject({
      name: 'SchedulerTriggerProviderError',
      code: 'not_registered',
    })
    expect(getActiveSchedulerTriggerProvider()).toBeNull()
  })

  it('refuses an incompatible execution queue baseline with incompatible_execution_route', async () => {
    const reg = createFakeRegistration({
      id: 'open-mercato/postgres',
      packageName: '@open-mercato/scheduler-provider-postgres',
      activeClock: true,
      requiredExecutionBaseline: 'async',
    })

    await expect(
      initializeSchedulerTriggerProviders([reg], {
        env: {
          QUEUE_STRATEGY: 'local',
          OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/postgres',
        },
      }),
    ).rejects.toMatchObject({
      name: 'SchedulerTriggerProviderError',
      code: 'incompatible_execution_route',
    })
    expect(getActiveSchedulerTriggerProvider()).toBeNull()
  })

  it('gates enterprise providers behind OM_ENABLE_ENTERPRISE_MODULES=true', async () => {
    const reg = createFakeRegistration({
      id: 'open-mercato/enterprise-custom',
      packageName: '@open-mercato/enterprise-scheduler-custom',
      edition: 'enterprise',
    })

    await expect(
      initializeSchedulerTriggerProviders([reg], {
        env: {
          QUEUE_STRATEGY: 'async',
          OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/enterprise-custom',
          OM_ENABLE_ENTERPRISE_MODULES: 'false',
        },
      }),
    ).rejects.toMatchObject({
      name: 'SchedulerTriggerProviderError',
      code: 'enterprise_required',
    })
  })

  it('enables auto-spawn when an active-clock provider is selected with QUEUE_STRATEGY=async', async () => {
    const reg = createFakeRegistration({
      id: 'open-mercato/postgres',
      packageName: '@open-mercato/scheduler-provider-postgres',
      activeClock: true,
      requiredExecutionBaseline: 'async',
    })

    await initializeSchedulerTriggerProviders([reg], {
      env: {
        QUEUE_STRATEGY: 'async',
        OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/postgres',
      },
    })

    expect(
      shouldAutoSpawnSchedulerController({
        QUEUE_STRATEGY: 'async',
        OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/postgres',
      }),
    ).toBe(true)
  })

  it('resolves the registered open-mercato/local provider package for default and explicit local modes', async () => {
    const closeSpy = jest.fn(async () => undefined)
    const localReg = createFakeRegistration({
      id: 'open-mercato/local',
      packageName: '@open-mercato/scheduler-provider-local',
      activeClock: true,
      requiredExecutionBaseline: 'local',
      closeSpy,
    })

    await initializeSchedulerTriggerProviders([localReg], {
      env: { QUEUE_STRATEGY: 'local' },
    })

    const resolvedDefault = await resolveSchedulerTriggerProviderForOperations({
      env: { QUEUE_STRATEGY: 'local' },
    })
    expect(resolvedDefault?.id).toBe('open-mercato/local')

    const { status } = await readSchedulerTriggerStatus({
      env: { QUEUE_STRATEGY: 'local' },
    })
    expect(status).toEqual({
      provider: 'open-mercato/local',
      mode: 'default',
      state: 'healthy',
      observedAt: '2026-12-11T12:00:00.000Z',
    })

    await closeSchedulerTriggerProviders()
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects duplicate provider registrations with invalid_registration', async () => {
    const first = createFakeRegistration()
    const duplicate = createFakeRegistration()
    await expect(
      initializeSchedulerTriggerProviders([first, duplicate], {
        env: { QUEUE_STRATEGY: 'async' },
      }),
    ).rejects.toBeInstanceOf(SchedulerTriggerProviderError)
  })
})
