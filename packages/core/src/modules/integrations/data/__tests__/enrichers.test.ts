import { CacheService } from '@open-mercato/cache'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  applyResponseEnrichers,
  applyResponseEnricherToRecord,
} from '@open-mercato/shared/lib/crud/enricher-runner'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { enrichers } from '../enrichers'
import { SyncExternalIdMapping } from '../entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/telemetry/runtime')
  return {
    ...actual,
    reportTelemetryError: jest.fn(),
  }
})

const mockedFindWithDecryption = jest.mocked(findWithDecryption)
const mockedReportTelemetryError = jest.mocked(reportTelemetryError)

beforeEach(() => {
  jest.clearAllMocks()
  registerResponseEnrichers([{ moduleId: 'integrations', enrichers }])
})

describe('external ID mapping response enricher', () => {
  it('enriches a concrete entity through the wildcard registry entry', async () => {
    const forkedEm = { id: 'forked-em' }
    const em = { fork: jest.fn(() => forkedEm) }
    const mapping = Object.assign(new SyncExternalIdMapping(), {
      id: 'mapping-1',
      integrationId: 'example-provider',
      internalEntityType: 'customers.person',
      internalEntityId: 'record-1',
      externalId: 'external-42',
      syncStatus: 'synced' as const,
      lastSyncedAt: new Date('2026-08-30T12:00:00.000Z'),
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockedFindWithDecryption.mockResolvedValue([mapping])

    const result = await applyResponseEnricherToRecord(
      { id: 'record-1', displayName: 'Ada Lovelace' },
      'customers.person',
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
        userFeatures: ['integrations.view'],
        em,
        container: {},
      },
    )

    expect(mockedFindWithDecryption).toHaveBeenCalledWith(
      forkedEm,
      SyncExternalIdMapping,
      {
        internalEntityType: 'customers.person',
        internalEntityId: 'record-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        deletedAt: null,
      },
      undefined,
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(result.record).toMatchObject({
      id: 'record-1',
      displayName: 'Ada Lovelace',
      _integrations: {
        'example-provider': {
          externalId: 'external-42',
          lastSyncedAt: '2026-08-30T12:00:00.000Z',
          syncStatus: 'synced',
        },
      },
    })
    expect(result._meta.enrichedBy).toEqual(['integrations.external-id-mapping'])
  })

  it('batch-enriches a concrete entity list through the wildcard registry entry', async () => {
    const forkedEm = { id: 'forked-em' }
    const em = { fork: jest.fn(() => forkedEm) }
    const mapping = Object.assign(new SyncExternalIdMapping(), {
      id: 'mapping-1',
      integrationId: 'example-provider',
      internalEntityType: 'customers.person',
      internalEntityId: 'record-1',
      externalId: 'external-42',
      syncStatus: 'synced' as const,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockedFindWithDecryption.mockResolvedValue([mapping])

    const result = await applyResponseEnrichers(
      [{ id: 'record-1' }, { id: 'record-2' }],
      'customers.person',
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
        userFeatures: ['integrations.view'],
        em,
        container: {},
      },
    )

    expect(mockedFindWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockedFindWithDecryption).toHaveBeenCalledWith(
      forkedEm,
      SyncExternalIdMapping,
      expect.objectContaining({
        internalEntityType: 'customers.person',
        internalEntityId: { $in: ['record-1', 'record-2'] },
      }),
      undefined,
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(result.items).toEqual([
      expect.objectContaining({
        id: 'record-1',
        _integrations: {
          'example-provider': expect.objectContaining({ externalId: 'external-42' }),
        },
      }),
      { id: 'record-2', _integrations: {} },
    ])
    expect(result._meta.enrichedBy).toEqual(['integrations.external-id-mapping'])
  })

  describe('without an organization in scope (#10188)', () => {
    function orglessContext(overrides: Record<string, unknown> = {}) {
      return {
        organizationId: '',
        tenantId: 'tenant-1',
        userId: 'api_key:key-1',
        userFeatures: ['integrations.view'],
        em: { fork: jest.fn(() => ({ id: 'forked-em' })) },
        container: {},
        ...overrides,
      }
    }

    beforeEach(() => {
      mockedFindWithDecryption.mockRejectedValue(new Error('invalid input syntax for type uuid: ""'))
    })

    it('skips the mapping query for a list instead of binding an empty organization id', async () => {
      const result = await applyResponseEnrichers(
        [{ id: 'record-1' }, { id: 'record-2' }],
        'customers.company',
        orglessContext(),
      )

      expect(mockedFindWithDecryption).not.toHaveBeenCalled()
      expect(result.items).toEqual([
        { id: 'record-1', _integrations: {} },
        { id: 'record-2', _integrations: {} },
      ])
      expect(result._meta.enrichedBy).toEqual(['integrations.external-id-mapping'])
      expect(result._meta.enricherErrors).toBeUndefined()
    })

    it('skips the mapping query for a single record instead of binding an empty organization id', async () => {
      const result = await applyResponseEnricherToRecord(
        { id: 'record-1' },
        'customers.company',
        orglessContext(),
      )

      expect(mockedFindWithDecryption).not.toHaveBeenCalled()
      expect(result.record).toEqual({ id: 'record-1', _integrations: {} })
      expect(result._meta.enricherErrors).toBeUndefined()
    })

    it('skips the mapping query when the tenant is missing too', async () => {
      const result = await applyResponseEnrichers(
        [{ id: 'record-1' }],
        'customers.company',
        orglessContext({ organizationId: 'org-1', tenantId: '' }),
      )

      expect(mockedFindWithDecryption).not.toHaveBeenCalled()
      expect(result.items).toEqual([{ id: 'record-1', _integrations: {} }])
    })
  })

  describe('empty tenant/org short-circuit (#14074)', () => {
    function createCache() {
      const store = new Map<string, unknown>()
      return {
        store,
        get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
        set: jest.fn(async (key: string, value: unknown) => {
          store.set(key, value)
        }),
      }
    }

    function createGuardedContext(options: {
      cache: { get: unknown; set: unknown } | null
      hasData?: boolean | (() => boolean)
      existenceError?: Error
    }) {
      const hasDataOption = options.hasData ?? true
      const execute = jest.fn(async () => {
        if (options.existenceError) throw options.existenceError
        return [{ has_data: typeof hasDataOption === 'function' ? hasDataOption() : hasDataOption }]
      })
      const forkedEm = { id: 'forked-em' }
      const fork = jest.fn(() => forkedEm)
      const em = {
        fork,
        getConnection: jest.fn(() => ({ execute })),
      }
      return {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
        userFeatures: ['integrations.view'],
        em,
        container: {
          resolve: (name: string) => {
            if (name === 'cache' && options.cache) return options.cache
            throw new Error(`Unexpected resolve: ${name}`)
          },
        },
        __spies: { execute, fork },
      }
    }

    function makeMapping() {
      return Object.assign(new SyncExternalIdMapping(), {
        id: 'mapping-1',
        integrationId: 'example-provider',
        internalEntityType: 'customers.person',
        internalEntityId: 'record-1',
        externalId: 'external-42',
        syncStatus: 'synced' as const,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      })
    }

    it('short-circuits enrichMany and enrichOne without forking or findWithDecryption when scope is empty and reuses cached false', async () => {
      const cache = createCache()
      const ctx = createGuardedContext({ cache, hasData: false })

      const listResult = await applyResponseEnrichers(
        [{ id: 'record-1' }, { id: 'record-2' }],
        'customers.person',
        ctx,
      )

      expect(listResult.items).toEqual([
        { id: 'record-1', _integrations: {} },
        { id: 'record-2', _integrations: {} },
      ])
      expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
      expect(ctx.__spies.execute).toHaveBeenCalledWith(
        expect.stringContaining('sync_external_id_mappings'),
        ['org-1', 'tenant-1'],
      )
      expect(ctx.__spies.fork).not.toHaveBeenCalled()
      expect(mockedFindWithDecryption).not.toHaveBeenCalled()
      expect(cache.set).toHaveBeenCalledWith(
        'integrations:external-id-mapping:has-data:tenant-1:org-1',
        false,
        {
          ttl: 30_000,
          tags: ['tenant:tenant-1', 'organization:org-1'],
        },
      )

      // enrichOne on another entity hits cached `false` without querying DB
      const singleResult = await applyResponseEnricherToRecord(
        { id: 'order-1' },
        'sales.sales_order',
        ctx,
      )
      expect(singleResult.record).toEqual({ id: 'order-1', _integrations: {} })
      expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
      expect(ctx.__spies.fork).not.toHaveBeenCalled()
      expect(mockedFindWithDecryption).not.toHaveBeenCalled()
    })

    it('passes through when scope has rows and caches the positive existence check', async () => {
      const cache = createCache()
      const ctx = createGuardedContext({ cache, hasData: true })
      mockedFindWithDecryption.mockResolvedValue([makeMapping()])

      const first = await applyResponseEnricherToRecord({ id: 'record-1' }, 'customers.person', ctx)
      expect(first.record).toMatchObject({
        id: 'record-1',
        _integrations: { 'example-provider': expect.objectContaining({ externalId: 'external-42' }) },
      })
      expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
      expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)

      await applyResponseEnrichers([{ id: 'record-1' }], 'customers.person', ctx)
      expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
      expect(ctx.__spies.fork).toHaveBeenCalledTimes(2)
    })

    it('resumes normal enrichment after the 30 s TTL expires in CacheService', async () => {
      const cache = new CacheService({ strategy: 'memory' })
      let hasData = false
      const nowSpy = jest.spyOn(Date, 'now')
      const start = 1_700_000_000_000
      nowSpy.mockReturnValue(start)

      try {
        const ctx = createGuardedContext({ cache, hasData: () => hasData })
        mockedFindWithDecryption.mockResolvedValue([makeMapping()])

        const empty = await applyResponseEnricherToRecord({ id: 'record-1' }, 'customers.person', ctx)
        expect(empty.record).toEqual({ id: 'record-1', _integrations: {} })
        expect(mockedFindWithDecryption).not.toHaveBeenCalled()

        hasData = true
        nowSpy.mockReturnValue(start + 30_001)

        const populated = await applyResponseEnricherToRecord({ id: 'record-1' }, 'customers.person', ctx)
        expect(populated.record).toMatchObject({
          id: 'record-1',
          _integrations: { 'example-provider': expect.objectContaining({ externalId: 'external-42' }) },
        })
        expect(ctx.__spies.execute).toHaveBeenCalledTimes(2)
        expect(mockedFindWithDecryption).toHaveBeenCalledTimes(1)
      } finally {
        nowSpy.mockRestore()
      }
    })

    it('fails open when cache is unavailable', async () => {
      const ctx = createGuardedContext({ cache: null, hasData: false })
      mockedFindWithDecryption.mockResolvedValue([makeMapping()])

      const result = await applyResponseEnricherToRecord({ id: 'record-1' }, 'customers.person', ctx)

      expect(ctx.__spies.execute).not.toHaveBeenCalled()
      expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
      expect(result.record).toMatchObject({
        _integrations: { 'example-provider': expect.objectContaining({ externalId: 'external-42' }) },
      })
    })

    it('fails open and reports telemetry error when cache.get throws', async () => {
      const cacheError = new Error('redis down')
      const ctx = createGuardedContext({
        cache: { get: jest.fn().mockRejectedValue(cacheError), set: jest.fn() },
        hasData: false,
      })
      mockedFindWithDecryption.mockResolvedValue([makeMapping()])

      const result = await applyResponseEnricherToRecord({ id: 'record-1' }, 'customers.person', ctx)

      expect(ctx.__spies.execute).not.toHaveBeenCalled()
      expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
      expect(result.record).toMatchObject({
        _integrations: { 'example-provider': expect.objectContaining({ externalId: 'external-42' }) },
      })
      expect(mockedReportTelemetryError).toHaveBeenCalledWith(cacheError, {
        module: 'integrations',
        code: 'integrations.external_id_existence_cache_failed',
        attributes: { operation: 'get' },
      })
    })

    it('returns live result and reports telemetry error when cache.set throws', async () => {
      const cacheError = new Error('redis write failed')
      const ctx = createGuardedContext({
        cache: { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockRejectedValue(cacheError) },
        hasData: false,
      })

      const result = await applyResponseEnrichers([{ id: 'record-1' }], 'customers.person', ctx)

      expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
      expect(ctx.__spies.fork).not.toHaveBeenCalled()
      expect(result.items).toEqual([{ id: 'record-1', _integrations: {} }])
      expect(mockedReportTelemetryError).toHaveBeenCalledWith(cacheError, {
        module: 'integrations',
        code: 'integrations.external_id_existence_cache_failed',
        attributes: { operation: 'set' },
      })
    })

    it('fails open and reports telemetry error when the existence SQL throws', async () => {
      const sqlError = new Error('db timeout')
      const cache = createCache()
      const ctx = createGuardedContext({ cache, existenceError: sqlError })
      mockedFindWithDecryption.mockResolvedValue([makeMapping()])

      const result = await applyResponseEnricherToRecord({ id: 'record-1' }, 'customers.person', ctx)

      expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
      expect(cache.set).not.toHaveBeenCalled()
      expect(result.record).toMatchObject({
        _integrations: { 'example-provider': expect.objectContaining({ externalId: 'external-42' }) },
      })
      expect(mockedReportTelemetryError).toHaveBeenCalledWith(sqlError, {
        module: 'integrations',
        code: 'integrations.external_id_existence_query_failed',
      })
    })
  })
})
