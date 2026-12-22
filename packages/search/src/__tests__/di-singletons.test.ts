import { createContainer, InjectionMode } from 'awilix'
jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    end: jest.fn().mockResolvedValue(undefined),
    query: jest.fn(),
    connect: jest.fn(),
  })),
}))

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrlOrThrow: jest.fn().mockReturnValue('redis://localhost:6379'),
}))

jest.mock('../queue/vector-indexing', () => ({
  createVectorIndexingQueue: jest.fn().mockImplementation(() => ({
    name: 'vector-indexing',
    strategy: 'local',
    enqueue: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
  })),
}))

jest.mock('../queue/fulltext-indexing', () => ({
  createFulltextIndexingQueue: jest.fn().mockImplementation(() => ({
    name: 'fulltext-indexing',
    strategy: 'local',
    enqueue: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
  })),
}))

jest.mock('../vector', () => ({
  EmbeddingService: jest.fn().mockImplementation(() => ({ _id: Math.random() })),
  createPgVectorDriver: jest.fn().mockImplementation(() => ({ _id: Math.random() })),
  createChromaDbDriver: jest.fn().mockReturnValue({}),
  createQdrantDriver: jest.fn().mockReturnValue({}),
}))

jest.mock('awilix', () => ({
  ...jest.requireActual<typeof import('awilix')>('awilix'),
  asValue: (value: unknown) => ({ ...jest.requireActual<typeof import('awilix')>('awilix').asValue(value), _value: value }),
}))

jest.mock('../fulltext/drivers', () => ({
  createFulltextDriver: jest.fn().mockImplementation(() => ({ _id: Math.random() })),
}))

import { register } from '../modules/search/di'
import {
  closeVectorStoreProviders,
  createBindingFromCompatDriver,
  initializeVectorStoreProviders,
  registerDefaultVectorStoreFallbackFactory,
  resetVectorStoreProvidersForTests,
} from '../vector/provider'
import { registerSearchModule } from '../di'
import { createFulltextDriver } from '../fulltext/drivers'

const SINGLETON_KEYS = [
  '__omSearchEmbeddingService__',
  '__omSearchVectorDrivers__',
  '__omSearchVectorIndexQueue__',
  '__omSearchFulltextIndexQueue__',
  '__omSearchVectorPgPool__',
  '__omSearchSingletonsShutdown__',
  '__omSearchFulltextDriver__',
] as const

function clearSingletonGlobals() {
  for (const key of SINGLETON_KEYS) {
    delete (globalThis as Record<string, unknown>)[key]
  }
}

function makeMockContainer() {
  const registered: Record<string, unknown> = {}
  return {
    resolve: jest.fn().mockImplementation((name: string) => {
      if (name in registered) return registered[name]
      throw new Error(`[mock] Not registered: ${name}`)
    }),
    register: jest.fn().mockImplementation((regs: Record<string, { _value: unknown }>) => {
      for (const [key, reg] of Object.entries(regs)) {
        registered[key] = reg._value
      }
    }),
    _registered: registered,
  }
}

describe('search module DI — vector singleton cache', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    clearSingletonGlobals()
    process.env = { ...originalEnv, DATABASE_URL: 'postgres://localhost/test' }
  })

  afterAll(() => {
    process.env = originalEnv
    clearSingletonGlobals()
  })

  it.each([undefined, '1'])('isolates embedding state across child scopes (disable singleton cache: %s)', async (disableCache) => {
    if (disableCache) process.env.SEARCH_DISABLE_SINGLETON_CACHE = disableCache
    else delete process.env.SEARCH_DISABLE_SINGLETON_CACHE
    const root = createContainer({ injectionMode: InjectionMode.CLASSIC })
    register(root)
    const first = root.createScope()
    const second = root.createScope()
    try {
      const firstService = first.resolve('vectorEmbeddingService')
      expect(first.resolve('vectorEmbeddingService')).toBe(firstService)
      expect(second.resolve('vectorEmbeddingService')).not.toBe(firstService)
    } finally {
      await first.dispose()
      await second.dispose()
      await root.dispose()
    }
  })

  it('resolves vector drivers under CLASSIC injection with singleton caching disabled', async () => {
    process.env.SEARCH_DISABLE_SINGLETON_CACHE = '1'
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    try {
      register(container)
      const drivers = container.resolve('vectorDrivers')
      expect(drivers).toEqual(container.resolve('vectorStoreResolver').getCompatDrivers())
    } finally {
      await container.dispose()
    }
  })

  it('keeps the process provider alive when a CLASSIC container is disposed', async () => {
    process.env.SEARCH_DISABLE_SINGLETON_CACHE = '1'
    const close = jest.fn(async () => undefined)
    registerDefaultVectorStoreFallbackFactory(() => createBindingFromCompatDriver({
      providerId: 'open-mercato/pgvector',
      label: 'pgvector',
      packageName: '@open-mercato/vector-store-pgvector',
      driver: {
        id: 'pgvector',
        ensureReady: jest.fn(),
        upsert: jest.fn(),
        delete: jest.fn(),
        query: jest.fn(),
        getChecksum: jest.fn(),
        close,
      },
    }))
    try {
      await initializeVectorStoreProviders([], { env: {} })
      for (let index = 0; index < 2; index += 1) {
        const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
        try {
          register(container)
          expect(container.resolve('vectorDrivers')[0].close).toBe(close)
        } finally {
          await container.dispose()
        }
        expect(close).not.toHaveBeenCalled()
      }
      await closeVectorStoreProviders()
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      await resetVectorStoreProvidersForTests()
    }
  })

  it('returns fresh EmbeddingService instances when SEARCH_DISABLE_SINGLETON_CACHE=1', async () => {
    process.env.SEARCH_DISABLE_SINGLETON_CACHE = '1'
    const first = createContainer({ injectionMode: InjectionMode.CLASSIC })
    const second = createContainer({ injectionMode: InjectionMode.CLASSIC })
    try {
      register(first)
      register(second)
      expect(first.resolve('vectorEmbeddingService')).not.toBe(second.resolve('vectorEmbeddingService'))
    } finally {
      await first.dispose()
      await second.dispose()
    }
  })

  it('reuses the same vectorDrivers array when cache is enabled', () => {
    const c1 = makeMockContainer()
    const c2 = makeMockContainer()
    register(c1 as never)
    register(c2 as never)

    expect(c1._registered.vectorDrivers).toBe(c2._registered.vectorDrivers)
  })
})

describe('registerSearchModule — fulltext driver canMemoize guard', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    clearSingletonGlobals()
    process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'true' }
    delete process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS
    delete process.env.SEARCH_DISABLE_SINGLETON_CACHE
  })

  afterAll(() => {
    process.env = originalEnv
    clearSingletonGlobals()
  })

  it('reuses the cached fulltext driver when exclusion is explicitly disabled', () => {
    process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS = 'false'
    const c1 = makeMockContainer()
    const c2 = makeMockContainer()
    registerSearchModule(c1 as never, { skipVector: true, skipTokens: true })
    registerSearchModule(c2 as never, { skipVector: true, skipTokens: true })

    expect(jest.mocked(createFulltextDriver)).toHaveBeenCalledTimes(1)
  })

  it('does not cache fulltext driver when SEARCH_DISABLE_SINGLETON_CACHE=1', () => {
    process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS = 'false'
    process.env.SEARCH_DISABLE_SINGLETON_CACHE = '1'
    const c1 = makeMockContainer()
    const c2 = makeMockContainer()
    registerSearchModule(c1 as never, { skipVector: true, skipTokens: true })
    registerSearchModule(c2 as never, { skipVector: true, skipTokens: true })

    expect(jest.mocked(createFulltextDriver)).toHaveBeenCalledTimes(2)
  })

  it('does not cache fulltext driver when SEARCH_EXCLUDE_ENCRYPTED_FIELDS is enabled', () => {
    process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS = 'true'
    const c1 = makeMockContainer()
    const c2 = makeMockContainer()
    registerSearchModule(c1 as never, { skipVector: true, skipTokens: true })
    registerSearchModule(c2 as never, { skipVector: true, skipTokens: true })

    expect(jest.mocked(createFulltextDriver)).toHaveBeenCalledTimes(2)
  })

  it('fails closed by default when tenant encryption is enabled and the database is unavailable', async () => {
    const container = makeMockContainer()

    registerSearchModule(container as never, { skipVector: true, skipTokens: true })

    const options = jest.mocked(createFulltextDriver).mock.calls[0]?.[0] as {
      encryptionMapResolver?: (entityId: string) => Promise<unknown>
    }
    expect(options.encryptionMapResolver).toEqual(expect.any(Function))
    await expect(options.encryptionMapResolver?.('demo:item') as Promise<unknown>).rejects.toThrow(
      'refusing to index potentially encrypted fields',
    )
  })
})
