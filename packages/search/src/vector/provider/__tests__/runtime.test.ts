import { z } from 'zod'
import type { VectorDriver, VectorDriverId } from '../../types'
import {
  VECTOR_STORE_PROVIDER_CONTRACT_VERSION,
  VectorStoreProviderError,
  closeVectorStoreProviders,
  createBindingFromCompatDriver,
  defineVectorStoreProvider,
  defineVectorStoreProviderRegistration,
  getActiveVectorStoreResolver,
  initializeVectorStoreProviders,
  registerDefaultVectorStoreFallbackFactory,
  resetVectorStoreProvidersForTests,
  resolveVectorStoreSelection,
  type VectorStoreProviderDefinition,
  type VectorStoreProviderId,
} from '../index'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

function makeFakeDriver(id: VectorDriverId, overrides: Partial<VectorDriver> = {}): VectorDriver {
  return {
    id,
    ensureReady: jest.fn(async () => undefined),
    upsert: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
    query: jest.fn(async () => []),
    getChecksum: jest.fn(async () => null),
    list: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    purge: jest.fn(async () => undefined),
    getTableDimension: jest.fn(async () => 1536),
    getStatus: jest.fn(async () => ({ available: true })),
    isHealthy: jest.fn(async () => true),
    close: jest.fn(async () => undefined),
    ...overrides,
  }
}

function makeProviderFixture(options: {
  id: VectorStoreProviderId
  packageName: string
  driverId: VectorDriverId
  label?: string
  edition?: 'oss' | 'enterprise'
  qualified?: boolean
  settingsSchema?: z.ZodTypeAny
  settings?: () => unknown
  driver?: VectorDriver
  health?: { status: 'checking' | 'ready' | 'unavailable'; reasonCode: string | null }
  capabilities?: Partial<{
    indexDocFilter: boolean
    accessTerms: boolean
    list: boolean
    count: boolean
    purge: boolean
    removeOrphans: boolean
    tableDimension: boolean
    deleteForPrivacy: boolean
  }>
}) {
  const driver = options.driver ?? makeFakeDriver(options.driverId)
  const closeSpy = jest.fn(async () => {
    await driver.close?.()
  })
  const capabilities = {
    indexDocFilter: false,
    accessTerms: false,
    list: true,
    count: true,
    purge: true,
    removeOrphans: false,
    tableDimension: true,
    deleteForPrivacy: true,
    ...options.capabilities,
  }
  const definition: VectorStoreProviderDefinition<unknown> = defineVectorStoreProvider({
    contractVersion: VECTOR_STORE_PROVIDER_CONTRACT_VERSION,
    id: options.id,
    driverId: options.driverId,
    label: options.label ?? options.id,
    edition: options.edition ?? 'oss',
    packageVersion: '0.11.0',
    qualified: options.qualified ?? true,
    capabilities,
    settingsSchema: options.settingsSchema ?? z.object({}),
    describeConfigFields: () => [
      { name: 'TEST_VECTOR_URL', set: true, hint: 'Test URL', required: true },
    ],
    create: () => ({
      contractVersion: VECTOR_STORE_PROVIDER_CONTRACT_VERSION,
      id: options.id,
      driverId: options.driverId,
      label: options.label ?? options.id,
      edition: options.edition ?? 'oss',
      packageVersion: '0.11.0',
      capabilities,
      driver,
      getHealth: async () => options.health ?? { status: 'ready', reasonCode: null },
      close: closeSpy,
    }),
  })
  const registration = defineVectorStoreProviderRegistration({
    packageMetadata: {
      name: options.packageName,
      version: '0.11.0',
      openMercato: {
        vectorStoreProvider: {
          contractVersion: VECTOR_STORE_PROVIDER_CONTRACT_VERSION,
          id: options.id,
          edition: options.edition ?? 'oss',
          driverId: options.driverId,
          label: options.label ?? options.id,
        },
      },
    },
    load: async () => definition,
    settings: options.settings ?? (() => ({})),
  })
  return { registration, definition, driver, closeSpy }
}

describe('vector store provider runtime and resolver', () => {
  beforeEach(async () => {
    await resetVectorStoreProvidersForTests()
  })

  afterEach(async () => {
    await resetVectorStoreProvidersForTests()
  })

  it('reports provider failures without leaking vendor data or losing the active store', async () => {
    const primary = makeProviderFixture({
      id: 'open-mercato/pgvector', packageName: '@open-mercato/vector-store-pgvector', driverId: 'pgvector',
    })
    const secondary = makeProviderFixture({
      id: 'open-mercato/qdrant', packageName: '@open-mercato/vector-store-qdrant', driverId: 'qdrant',
    })
    const failure = new Error('https://private.example.test/vendor-body')
    const failingHealth = {
      ...primary.registration,
      load: async () => ({
        ...primary.definition,
        create: async (...args: Parameters<typeof primary.definition.create>) => ({
          ...await primary.definition.create(...args),
          getHealth: async () => { throw failure },
        }),
      }),
    }
    const failingCreation = {
      ...secondary.registration,
      load: async () => ({ ...secondary.definition, create: async () => { throw failure } }),
    }
    await initializeVectorStoreProviders([failingHealth, failingCreation], { env: {} })
    const resolver = getActiveVectorStoreResolver()!
    expect(resolver.resolveByDriverId('qdrant')).toBeNull()
    await expect(resolver.getActiveStoreDescriptor()).resolves.toMatchObject({ status: 'unavailable' })
    expect(mockReportError.mock.calls.map(([, meta]) => meta.code)).toEqual([
      'search.vector_store_initialization_failed', 'search.vector_store_health_failed',
    ])
    for (const [error, meta] of mockReportError.mock.calls) {
      expect(error.message).not.toContain('private.example.test')
      expect(error.cause).toBeUndefined()
      expect(JSON.stringify(meta)).not.toContain('vendor-body')
    }
  })

  it('closes a provider that finishes creating during shutdown', async () => {
    const provider = makeProviderFixture({
      id: 'open-mercato/pgvector',
      packageName: '@open-mercato/vector-store-pgvector',
      driverId: 'pgvector',
    })
    let startCreate!: () => void
    let finishCreate!: () => void
    const started = new Promise<void>((resolve) => { startCreate = resolve })
    const pending = new Promise<void>((resolve) => { finishCreate = resolve })
    const registration = {
      ...provider.registration,
      load: async () => ({
        ...provider.definition,
        create: async (...args: Parameters<typeof provider.definition.create>) => {
          startCreate()
          await pending
          return provider.definition.create(...args)
        },
      }),
    }
    const initializing = initializeVectorStoreProviders([registration], { env: {} })
    await started
    const closing = closeVectorStoreProviders()
    await expect(initializeVectorStoreProviders([registration], { env: {} })).rejects.toThrow(VectorStoreProviderError)
    finishCreate()
    await Promise.all([initializing, closing])
    expect(provider.closeSpy).toHaveBeenCalledTimes(1)
    expect(getActiveVectorStoreResolver()).toBeNull()
  })

  it('closes a provider that ignores cancellation and finishes after the deadline', async () => {
    const provider = makeProviderFixture({
      id: 'open-mercato/pgvector',
      packageName: '@open-mercato/vector-store-pgvector',
      driverId: 'pgvector',
    })
    let finishCreate!: () => void
    const pending = new Promise<void>((resolve) => { finishCreate = resolve })
    const registration = {
      ...provider.registration,
      load: async () => ({
        ...provider.definition,
        create: async (...args: Parameters<typeof provider.definition.create>) => {
          await pending
          return provider.definition.create(...args)
        },
      }),
    }
    jest.useFakeTimers()
    try {
      const initializing = initializeVectorStoreProviders([registration], { env: {}, timeoutMs: 100 })
      const rejected = expect(initializing).rejects.toMatchObject({ code: 'timeout' })
      await jest.advanceTimersByTimeAsync(100)
      await rejected
      await closeVectorStoreProviders()
      finishCreate()
      await jest.advanceTimersByTimeAsync(0)
      expect(provider.closeSpy).toHaveBeenCalledTimes(1)
      expect(getActiveVectorStoreResolver()).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  it('defaults to open-mercato/pgvector when VECTOR_STORE_PROVIDER is unset', () => {
    expect(resolveVectorStoreSelection({})).toEqual({
      mode: 'default',
      selector: 'open-mercato/pgvector',
      providerId: 'open-mercato/pgvector',
    })
  })

  it('rejects malformed VECTOR_STORE_PROVIDER values', () => {
    expect(() => resolveVectorStoreSelection({ VECTOR_STORE_PROVIDER: 'INVALID UPPER/CASE!' })).toThrow(VectorStoreProviderError)
    try {
      resolveVectorStoreSelection({ VECTOR_STORE_PROVIDER: 'bad value with spaces' })
    } catch (error) {
      expect(error).toBeInstanceOf(VectorStoreProviderError)
      expect((error as VectorStoreProviderError).code).toBe('invalid_configuration')
    }
  })

  it('rejects third-party packages claiming the reserved open-mercato/ namespace', () => {
    expect(() =>
      defineVectorStoreProviderRegistration({
        packageMetadata: {
          name: '@acme/vector-store-custom',
          version: '1.0.0',
          openMercato: {
            vectorStoreProvider: {
              contractVersion: VECTOR_STORE_PROVIDER_CONTRACT_VERSION,
              id: 'open-mercato/custom',
              edition: 'oss',
            },
          },
        },
        load: async () => {
          throw new Error('should not load')
        },
      }),
    ).toThrow(VectorStoreProviderError)
  })

  it('selects an explicitly registered qualified provider and resolves driver aliases through the shared resolver', async () => {
    const pg = makeProviderFixture({
      id: 'open-mercato/pgvector',
      packageName: '@open-mercato/vector-store-pgvector',
      driverId: 'pgvector',
      label: 'PostgreSQL (pgvector)',
      capabilities: { indexDocFilter: true, accessTerms: true, removeOrphans: true },
    })
    const qdrant = makeProviderFixture({
      id: 'open-mercato/qdrant',
      packageName: '@open-mercato/vector-store-qdrant',
      driverId: 'qdrant',
      label: 'Qdrant',
      capabilities: { indexDocFilter: false, accessTerms: false, removeOrphans: true },
    })

    await initializeVectorStoreProviders([pg.registration, qdrant.registration], {
      env: { VECTOR_STORE_PROVIDER: 'open-mercato/qdrant' },
    })

    const resolver = getActiveVectorStoreResolver()
    expect(resolver).not.toBeNull()
    expect(resolver!.selectionMode).toBe('explicit')
    expect(resolver!.getDefaultBinding().providerId).toBe('open-mercato/qdrant')
    expect(resolver!.getDefaultBinding().driver).toBe(qdrant.driver)
    expect(resolver!.resolveByDriverId('qdrant')?.driver).toBe(qdrant.driver)
    expect(resolver!.resolveByDriverId('pgvector')?.driver).toBe(pg.driver)
    expect(resolver!.resolveByDriverId('chromadb')).toBeNull()
    expect(resolver!.getCompatDrivers()[0]).toBe(qdrant.driver)

    const active = await resolver!.getActiveStoreDescriptor()
    expect(active).toEqual({
      id: 'open-mercato/qdrant',
      label: 'Qdrant',
      status: 'ready',
      reasonCode: null,
      capabilities: expect.objectContaining({ list: true, count: true, purge: true, indexDocFilter: false }),
    })

    const stores = await resolver!.listRegisteredStores()
    expect(stores.map((store) => store.id)).toEqual(['open-mercato/pgvector', 'open-mercato/qdrant'])

    expect(() => resolver!.assertCapability('indexDocFilter')).toThrow(VectorStoreProviderError)
    try {
      resolver!.assertCapability('indexDocFilter')
    } catch (error) {
      expect((error as VectorStoreProviderError).code).toBe('unsupported_operation')
      expect((error as VectorStoreProviderError).statusCode).toBe(409)
    }

    await closeVectorStoreProviders()
    expect(qdrant.closeSpy).toHaveBeenCalledTimes(1)
    expect(pg.closeSpy).toHaveBeenCalledTimes(1)
  })

  it('fails startup explicitly when VECTOR_STORE_PROVIDER is unknown, unqualified, or has invalid settings without echoing secrets', async () => {
    const unqualified = makeProviderFixture({
      id: 'open-mercato/chromadb',
      packageName: '@open-mercato/vector-store-chromadb',
      driverId: 'chromadb',
      qualified: false,
    })
    const strictQdrant = makeProviderFixture({
      id: 'open-mercato/qdrant',
      packageName: '@open-mercato/vector-store-qdrant',
      driverId: 'qdrant',
      settingsSchema: z.object({ url: z.string().url(), apiKey: z.string().min(10) }),
      settings: () => ({ url: 'not-a-url', apiKey: 'SUPER_SECRET_TOKEN_LEAK_CHECK' }),
    })

    await expect(
      initializeVectorStoreProviders([unqualified.registration], {
        env: { VECTOR_STORE_PROVIDER: 'acme/missing' },
      }),
    ).rejects.toMatchObject({ code: 'not_registered' })

    await resetVectorStoreProvidersForTests()
    await expect(
      initializeVectorStoreProviders([unqualified.registration], {
        env: { VECTOR_STORE_PROVIDER: 'open-mercato/chromadb' },
      }),
    ).rejects.toMatchObject({ code: 'unqualified_provider' })

    await resetVectorStoreProvidersForTests()
    let capturedError: unknown
    try {
      await initializeVectorStoreProviders([strictQdrant.registration], {
        env: { VECTOR_STORE_PROVIDER: 'open-mercato/qdrant' },
      })
    } catch (error) {
      capturedError = error
    }
    expect(capturedError).toBeInstanceOf(VectorStoreProviderError)
    expect((capturedError as VectorStoreProviderError).code).toBe('invalid_settings')
    expect((capturedError as Error).message).not.toContain('SUPER_SECRET_TOKEN_LEAK_CHECK')
    expect((capturedError as Error).message).not.toContain('not-a-url')
  })

  it('gates enterprise providers behind OM_ENABLE_ENTERPRISE_MODULES=true', async () => {
    const ent = makeProviderFixture({
      id: 'open-mercato/pinecone',
      packageName: '@open-mercato/enterprise-vector-store-pinecone',
      driverId: 'qdrant',
      edition: 'enterprise',
    })

    await expect(
      initializeVectorStoreProviders([ent.registration], {
        env: { VECTOR_STORE_PROVIDER: 'open-mercato/pinecone', OM_ENABLE_ENTERPRISE_MODULES: 'false' },
      }),
    ).rejects.toMatchObject({ code: 'enterprise_required' })

    await resetVectorStoreProvidersForTests()
    await initializeVectorStoreProviders([ent.registration], {
      env: { VECTOR_STORE_PROVIDER: 'open-mercato/pinecone', OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(getActiveVectorStoreResolver()?.getDefaultBinding().providerId).toBe('open-mercato/pinecone')
  })

  it('uses registered default fallback factory when no manifest registrations are supplied', async () => {
    const stockDriver = makeFakeDriver('pgvector')
    registerDefaultVectorStoreFallbackFactory(() => createBindingFromCompatDriver({ driver: stockDriver }))
    await initializeVectorStoreProviders([], { env: {} })
    expect(getActiveVectorStoreResolver()?.getDefaultBinding().driver).toBe(stockDriver)
  })
})
