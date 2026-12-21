import { createContainer, asValue } from 'awilix'
import { registerSearchModule } from '../di'
import {
  isReadReplicaEligible,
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

  it('routes TokenSearchStrategy.search to the read handle with primary fallback while keeping writes on primary', async () => {
    const primaryDb = { kind: 'primary' }
    const readDb = { kind: 'replica' }
    const em = {
      getKysely: jest.fn((opts?: { type?: 'read' | 'write' }) => (opts?.type === 'read' ? readDb : primaryDb)),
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

    // Replica connection failure -> retried once on primary
    const connErr = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    tagReplicaFailure(connErr, 'replica:0')
    mockSearchRankedCandidates
      .mockRejectedValueOnce(connErr)
      .mockResolvedValueOnce([])
    await withReadReplica(
      () => tokenStrategy.search('acme', { tenantId: 't-1' }),
      { source: 'api', module: 'search' },
    )
    expect(mockSearchRankedCandidates).toHaveBeenCalledTimes(3)
    expect(mockSearchRankedCandidates.mock.calls[1][0]).toBe(readDb)
    expect(mockSearchRankedCandidates.mock.calls[2][0]).toBe(primaryDb)

    // Write path (delete) always uses write handle even if called inside withReadReplica
    em.getKysely.mockClear()
    await withReadReplica(
      () => tokenStrategy.delete('customers:customer_entity', 'rec-1', 't-1'),
      { source: 'api', module: 'search' },
    )
    expect(em.getKysely).toHaveBeenCalledWith()
  })
})
