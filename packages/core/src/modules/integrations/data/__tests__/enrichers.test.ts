import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  applyResponseEnrichers,
  applyResponseEnricherToRecord,
} from '@open-mercato/shared/lib/crud/enricher-runner'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { resetEnricherPresenceStateForTests } from '@open-mercato/shared/lib/crud/enricher-presence'
import { enrichers } from '../enrichers'
import { SyncExternalIdMapping } from '../entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const mockedFindWithDecryption = jest.mocked(findWithDecryption)

beforeEach(() => {
  jest.clearAllMocks()
  resetEnricherPresenceStateForTests()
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

  describe('presenceGuard empty-scope short-circuit', () => {
    it('returns cloned empty _integrations with 1 cold probe and 0 warm probes without forking em', async () => {
      const store = new Map<string, unknown>()
      const cache = {
        get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
        set: jest.fn(async (key: string, value: unknown) => {
          store.set(key, value)
        }),
        delete: jest.fn(async (key: string) => {
          store.delete(key)
        }),
      }
      const execute = jest.fn(async () => [{ t_0: false }])
      const fork = jest.fn()
      const ctx = {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
        userFeatures: ['integrations.view'],
        em: { fork, getConnection: () => ({ execute }) },
        container: { resolve: (name: string) => (name === 'cache' ? cache : undefined) },
      }

      const cold = await applyResponseEnrichers([{ id: 'r-1' }, { id: 'r-2' }], 'customers.person', ctx)
      expect(cold.items).toEqual([
        { id: 'r-1', _integrations: {} },
        { id: 'r-2', _integrations: {} },
      ])
      expect(cold.items[0]._integrations).not.toBe(cold.items[1]._integrations)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(fork).not.toHaveBeenCalled()
      expect(mockedFindWithDecryption).not.toHaveBeenCalled()

      const warm = await applyResponseEnrichers([{ id: 'r-3' }], 'customers.person', ctx)
      expect(warm.items).toEqual([{ id: 'r-3', _integrations: {} }])
      expect(execute).toHaveBeenCalledTimes(1)
      expect(fork).not.toHaveBeenCalled()
    })
  })
})
