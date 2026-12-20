import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { SearchIndexer } from '../../../indexer/search-indexer'
import { SearchService } from '../../../service'
import type { SearchModuleConfig, SearchStrategy } from '../../../types'
import fulltextUpsert from '../subscribers/fulltext_upsert'

function makeStrategy(id: 'fulltext' | 'vector' | 'tokens'): SearchStrategy {
  return {
    id,
    name: id,
    priority: 1,
    isAvailable: jest.fn().mockResolvedValue(true),
    ensureReady: jest.fn().mockResolvedValue(undefined),
    search: jest.fn().mockResolvedValue([]),
    index: jest.fn().mockResolvedValue(undefined),
    bulkIndex: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue(undefined),
  }
}

function makeIndexer(moduleConfigs: SearchModuleConfig[], strategies: SearchStrategy[]): SearchIndexer {
  const searchService = new SearchService({ strategies })
  return new SearchIndexer(searchService, moduleConfigs, {
    encryptedCustomFieldKeysResolver: async () => new Set<string>(),
  })
}

function makeContext(services: Record<string, unknown>) {
  return {
    hasRegistration: (name: string) => Object.prototype.hasOwnProperty.call(services, name),
    resolve: jest.fn(<T = unknown>(name: string): T => {
      if (Object.prototype.hasOwnProperty.call(services, name)) {
        return services[name] as T
      }
      throw new Error(`[internal] Service not registered: ${name}`)
    }),
  }
}

afterEach(() => {
  registerSearchModuleConfigs([])
})

describe('fulltext_upsert subscriber', () => {
  it('skips enqueueing and DB scope lookup when no fulltext strategy is registered', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    const fork = jest.fn()
    const strategies = [makeStrategy('tokens'), makeStrategy('vector')]
    const moduleConfigs: SearchModuleConfig[] = [
      { entities: [{ entityId: 'customers:customer_person_profile', enabled: true }] },
    ]
    const ctx = makeContext({
      searchStrategies: strategies,
      searchIndexer: makeIndexer(moduleConfigs, strategies),
      fulltextIndexQueue: { enqueue },
      em: { fork },
    })

    await fulltextUpsert(
      { entityId: 'customers:customer_person_profile', recordId: 'rec-1', tenantId: null, organizationId: null },
      ctx,
    )

    expect(fork).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('skips enqueueing when neither searchStrategies nor searchService is registered', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    const ctx = makeContext({ fulltextIndexQueue: { enqueue } })

    await fulltextUpsert(
      { entityId: 'customers:customer_person_profile', recordId: 'rec-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx,
    )

    expect(enqueue).not.toHaveBeenCalled()
  })

  it('falls back to searchService.getStrategy("fulltext") when searchStrategies is not registered', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    const fulltext = makeStrategy('fulltext')
    const searchService = new SearchService({ strategies: [fulltext] })
    const moduleConfigs: SearchModuleConfig[] = [
      { entities: [{ entityId: 'customers:customer_person_profile', enabled: true }] },
    ]
    const ctx = makeContext({
      searchService,
      searchIndexer: makeIndexer(moduleConfigs, [fulltext]),
      fulltextIndexQueue: { enqueue },
    })

    await fulltextUpsert(
      { entityId: 'customers:customer_person_profile', recordId: 'rec-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx,
    )

    expect(enqueue).toHaveBeenCalledWith({
      jobType: 'index',
      entityType: 'customers:customer_person_profile',
      recordId: 'rec-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('skips enqueueing and DB scope lookup when an entity has enabled: false in search.ts', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    const fork = jest.fn()
    const strategies = [makeStrategy('fulltext'), makeStrategy('tokens')]
    const moduleConfigs: SearchModuleConfig[] = [
      { entities: [{ entityId: 'customers:customer_interaction', enabled: false }] },
    ]
    const ctx = makeContext({
      searchStrategies: strategies,
      searchIndexer: makeIndexer(moduleConfigs, strategies),
      fulltextIndexQueue: { enqueue },
      em: { fork },
    })

    await fulltextUpsert(
      { entityId: 'customers:customer_interaction', recordId: 'rec-1', tenantId: null, organizationId: null },
      ctx,
    )

    expect(fork).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('skips enqueueing when an entity is not registered in searchIndexer', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    const strategies = [makeStrategy('fulltext')]
    const moduleConfigs: SearchModuleConfig[] = [
      { entities: [{ entityId: 'customers:customer_person_profile', enabled: true }] },
    ]
    const ctx = makeContext({
      searchStrategies: strategies,
      searchIndexer: makeIndexer(moduleConfigs, strategies),
      fulltextIndexQueue: { enqueue },
    })

    await fulltextUpsert(
      { entityId: 'unconfigured:entity', recordId: 'rec-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx,
    )

    expect(enqueue).not.toHaveBeenCalled()
  })

  it('skips enqueueing when an entity or module excludes the fulltext strategy', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    const strategies = [makeStrategy('fulltext'), makeStrategy('tokens')]
    const moduleConfigs: SearchModuleConfig[] = [
      {
        defaultStrategies: ['tokens'],
        entities: [
          { entityId: 'module:inherited_tokens_only' },
          { entityId: 'module:explicit_tokens_only', strategies: ['tokens'] },
        ],
      },
    ]
    const ctx = makeContext({
      searchStrategies: strategies,
      searchIndexer: makeIndexer(moduleConfigs, strategies),
      fulltextIndexQueue: { enqueue },
    })

    await fulltextUpsert(
      { entityId: 'module:inherited_tokens_only', recordId: 'rec-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx,
    )
    await fulltextUpsert(
      { entityId: 'module:explicit_tokens_only', recordId: 'rec-2', tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx,
    )

    expect(enqueue).not.toHaveBeenCalled()
  })

  it('enqueues the fulltext index job when fulltext is configured and the entity is enabled', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    const strategies = [makeStrategy('fulltext'), makeStrategy('tokens')]
    const moduleConfigs: SearchModuleConfig[] = [
      { entities: [{ entityId: 'customers:customer_person_profile', enabled: true }] },
    ]
    const ctx = makeContext({
      searchStrategies: strategies,
      searchIndexer: makeIndexer(moduleConfigs, strategies),
      fulltextIndexQueue: { enqueue },
    })

    await fulltextUpsert(
      { entityId: 'customers:customer_person_profile', recordId: 'rec-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx,
    )

    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith({
      jobType: 'index',
      entityType: 'customers:customer_person_profile',
      recordId: 'rec-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })
})
