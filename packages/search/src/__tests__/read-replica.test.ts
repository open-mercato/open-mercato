import { createContainer, asValue } from 'awilix'
import { registerSearchModule } from '../di'
import {
  isReadReplicaEligible,
  markPrimarySticky,
  registerReadReplicaRouter,
  tagReplicaFailure,
  withReadReplica,
} from '@open-mercato/shared/lib/db/read-routing'
import type { TokenSearchStrategy } from '../strategies/token.strategy'

const mockSearchRankedCandidates = jest.fn()

jest.mock('@open-mercato/shared/lib/search/tokenProvider', () => ({
  getActiveSearchTokenProvider: () => ({
    searchRankedCandidates: (...args: unknown[]) => mockSearchRankedCandidates(...args),
    purgeEntity: jest.fn(async () => undefined),
  }),
}))

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  resolveQueryIndexSearchScope: jest.fn(async () => ({
    searchableEntityTypes: ['customers:customer_entity'],
    tenantGlobalEntityTypes: [],
    blockedEntityTypes: [],
    registeredSourceTypes: ['customers:customer_entity'],
    customEntityStorage: false,
    customEntityStorageSchema: null,
  })),
  buildQueryIndexSearchScopePredicate: jest.fn(() => true),
  filterQueryIndexSearchRecords: jest.fn(async (_db: unknown, _scope: unknown, records: unknown[]) => records),
}))

jest.mock('@open-mercato/core/modules/query_index/lib/search-entity-policy', () => ({
  CUSTOMERS_BASE_ENTITY_TYPE: 'customers:customer_entity',
  indexesCustomerBaseEntity: () => true,
  listSearchTokenExcludedEntityTypes: () => [],
}))

jest.mock('@open-mercato/core/modules/query_index/lib/search-tokens', () => ({
  deleteSearchTokensForRecord: jest.fn(async () => undefined),
}))

describe('search module read-replica routing', () => {
  afterEach(() => {
    registerReadReplicaRouter(undefined)
    jest.clearAllMocks()
  })

  it('does not eagerly call em.getKysely() during registerSearchModule', async () => {
    const primaryDb = { kind: 'primary' }
    const readDb = { kind: 'replica' }
    const em = {
      getKysely: jest.fn((opts?: { type?: 'read' | 'write' }) => (opts?.type === 'read' ? readDb : primaryDb)),
    }
    const container = createContainer()
    container.register({ em: asValue(em) })

    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    await withReadReplica(async () => {
      registerSearchModule(container as never, { skipVector: true, skipFulltext: true, moduleConfigs: [] })
      expect(isReadReplicaEligible()).toBe(true)
    }, { source: 'api', module: 'catalog' })

    expect(em.getKysely).not.toHaveBeenCalled()
  })

  it('routes TokenSearchStrategy.search to the read handle with primary fallback without pinning the scope sticky', async () => {
    const primaryDb = { kind: 'primary' }
    const readDb = { kind: 'replica' }
    const em = {
      getKysely: jest.fn((opts?: { type?: 'read' | 'write' }) => {
        if (opts?.type === 'read') {
          return isReadReplicaEligible() ? readDb : primaryDb
        }
        markPrimarySticky()
        return primaryDb
      }),
    }
    const container = createContainer()
    container.register({ em: asValue(em) })
    registerSearchModule(container as never, { skipVector: true, skipFulltext: true, moduleConfigs: [] })

    const strategies = container.resolve('searchStrategies') as TokenSearchStrategy[]
    const tokenStrategy = strategies.find((s) => s.id === 'tokens')!
    expect(tokenStrategy).toBeDefined()

    registerReadReplicaRouter({ allowsSource: (source) => source === 'api', replicaAvailability: () => 'available' })

    // Normal search inside withReadReplica -> uses read handle
    mockSearchRankedCandidates.mockResolvedValueOnce([])
    await withReadReplica(
      () => tokenStrategy.search('acme', { tenantId: 't-1' }),
      { source: 'api', module: 'search' },
    )
    expect(mockSearchRankedCandidates).toHaveBeenCalledTimes(1)
    expect(mockSearchRankedCandidates.mock.calls[0][0]).toBe(readDb)

    // Replica connection failure -> retried once on primary via type:'read' without pinning the scope sticky
    em.getKysely.mockClear()
    const connErr = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    tagReplicaFailure(connErr, 'replica:0')
    mockSearchRankedCandidates
      .mockRejectedValueOnce(connErr)
      .mockResolvedValueOnce([])
    await withReadReplica(async () => {
      await tokenStrategy.search('acme', { tenantId: 't-1' })
      expect(isReadReplicaEligible()).toBe(true)
    }, { source: 'api', module: 'search' })
    expect(mockSearchRankedCandidates).toHaveBeenCalledTimes(3)
    expect(mockSearchRankedCandidates.mock.calls[1][0]).toBe(readDb)
    expect(mockSearchRankedCandidates.mock.calls[2][0]).toBe(primaryDb)
    expect(em.getKysely).toHaveBeenNthCalledWith(1, { type: 'read' })
    expect(em.getKysely).toHaveBeenNthCalledWith(2, { type: 'read' })

    // Write path (delete) always uses write handle even if called inside withReadReplica
    em.getKysely.mockClear()
    await withReadReplica(
      () => tokenStrategy.delete('customers:customer_entity', 'rec-1', 't-1'),
      { source: 'api', module: 'search' },
    )
    expect(em.getKysely).toHaveBeenCalledWith()
  })

  it('resolves em.getKysely() per call for lazy encryption and custom-field resolvers instead of memoizing a stale handle', async () => {
    const createSelectDb = () => {
      const execute = jest.fn(async () => [])
      const chain = {
        select: jest.fn(() => chain),
        where: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        execute,
      }
      return { selectFrom: jest.fn(() => chain), execute }
    }

    const firstCustomFieldDb = createSelectDb()
    const secondCustomFieldDb = createSelectDb()
    const firstEncryptionDb = createSelectDb()
    const secondEncryptionDb = createSelectDb()
    const em = {
      getKysely: jest.fn()
        .mockReturnValueOnce(firstCustomFieldDb)
        .mockReturnValueOnce(secondCustomFieldDb)
        .mockReturnValueOnce(firstEncryptionDb)
        .mockReturnValueOnce(secondEncryptionDb),
    }

    const prevExclude = process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS
    process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS = 'true'
    try {
      const container = createContainer()
      container.register({ em: asValue(em) })
      registerSearchModule(container as never, {
        skipVector: true,
        skipTokens: true,
        fulltextProvider: {
          driver: {
            id: 'mock-fulltext',
            isHealthy: async () => true,
            ensureReady: async () => undefined,
            search: async () => [],
            index: async () => undefined,
            bulkIndex: async () => undefined,
            delete: async () => undefined,
            deleteByQuery: async () => undefined,
            purge: async () => undefined,
            getStats: async () => ({ documentCount: 0 }),
          } as never,
          definition: { id: 'mock', label: 'Mock', capabilities: {} } as never,
          probe: async () => ({ status: 'ready' }),
        } as never,
        moduleConfigs: [],
      })

      const indexer = container.resolve('searchIndexer') as unknown as {
        encryptedCustomFieldKeysResolver: (entityId: string, tenantId?: string | null) => Promise<Set<string>>
      }
      const strategies = container.resolve('searchStrategies') as Array<{
        id: string
        projection?: { encryptionMapResolver?: (entityId: string) => Promise<unknown[]> }
      }>
      const fulltext = strategies.find((s) => s.id === 'fulltext')
      const encryptionMapResolver = fulltext?.projection?.encryptionMapResolver
      expect(encryptionMapResolver).toBeDefined()
      expect(em.getKysely).not.toHaveBeenCalled()

      await indexer.encryptedCustomFieldKeysResolver('customers:person', 't-1')
      await indexer.encryptedCustomFieldKeysResolver('customers:person', 't-1')
      await encryptionMapResolver!('customers:person')
      await encryptionMapResolver!('customers:person')

      expect(em.getKysely).toHaveBeenCalledTimes(4)
      expect(firstCustomFieldDb.execute).toHaveBeenCalledTimes(1)
      expect(secondCustomFieldDb.execute).toHaveBeenCalledTimes(1)
      expect(firstEncryptionDb.execute).toHaveBeenCalledTimes(1)
      expect(secondEncryptionDb.execute).toHaveBeenCalledTimes(1)
    } finally {
      if (prevExclude === undefined) delete process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS
      else process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS = prevExclude
    }
  })
})
