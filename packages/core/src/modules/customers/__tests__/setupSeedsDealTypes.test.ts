import { beginTransactionLifetime, completeTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { EventManager, EventType, type TransactionEventArgs } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ensureDictionaryEntry } from '../commands/shared'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../data/entities'
import { setup } from '../setup'

jest.mock('../cli', () => ({
  seedCustomerDictionaries: jest.requireActual<typeof import('../cli')>('../cli').seedCustomerDictionaries,
  seedCurrencyDictionary: jest.fn(),
  seedDefaultPipeline: jest.fn(),
  ensureCustomerCustomFieldDefinitions: jest.fn(),
}))
jest.mock('../commands/shared', () => ({ ensureDictionaryEntry: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: EntityManager, ...args: Parameters<EntityManager['findOne']>) => em.findOne(...args),
}))

const scope = { tenantId: 'tenant', organizationId: 'organization' }

function setupFixture(ancestorIds: string[] = []) {
  const organization = { ancestorIds }
  const rows: Array<{ entity: unknown; data: Record<string, unknown> }> = []
  const eventManager = new EventManager([])
  let transaction: TransactionEventArgs['transaction']
  const manager = {
    findOne: async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Organization) return organization
      if (entity === CustomerDictionaryEntry || entity === CustomerDictionaryKindSetting) {
        const found = rows.find((row) =>
          row.entity === entity && Object.entries(where).every(([key, value]) => row.data[key] === value),
        )
        return found?.data ?? null
      }
      return {}
    },
    upsert: async (entity: unknown, data: Record<string, unknown>) => {
      rows.push({ entity, data })
    },
    execute: jest.fn(),
    flush: jest.fn(),
    getContext: () => manager,
    isInTransaction: () => Boolean(transaction),
    getTransactionContext: () => transaction,
    getEventManager: () => eventManager,
    begin: async () => { transaction = {} as NonNullable<TransactionEventArgs['transaction']> },
    commit: jest.fn(async () => {
      await eventManager.dispatchEvent(EventType.afterTransactionCommit, { em, transaction })
      transaction = undefined
    }),
    rollback: jest.fn(async () => {
      await eventManager.dispatchEvent(EventType.afterTransactionRollback, { em, transaction })
      transaction = undefined
    }),
  }
  const em = manager as unknown as EntityManager
  const cache = { deleteByTags: jest.fn() }
  const container = createContainer().register('cache', asValue(cache))
  const run = () => setup.seedDefaults!({ ...scope, em, container })
  return { run, manager, cache, rows, organization, em }
}

describe('deal type defaults from customers setup', () => {
  it('seeds four entries and one marker when a child becomes a root, and preserves them on rerun', async () => {
    const { run, manager, cache, rows, organization } = setupFixture(['root'])
    await run()
    expect(rows).toEqual([])
    expect(cache.deleteByTags).not.toHaveBeenCalled()

    organization.ancestorIds = []
    await run()
    expect(rows.filter(({ entity }) => entity === CustomerDictionaryEntry).map(({ data }) => data.value).sort())
      .toEqual(['cross_sell', 'new_business', 'renewal', 'upsell'])
    expect(rows.filter(({ entity }) => entity === CustomerDictionaryKindSetting).map(({ data }) => data))
      .toEqual([expect.objectContaining({ ...scope, kind: 'deal_type', selectionMode: 'single', visibleInTags: false })])
    for (const { data } of rows) {
      expect(data).toMatchObject({ ...scope, kind: 'deal_type' })
    }
    expect(ensureDictionaryEntry).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'deal_type' }))
    expect(cache.deleteByTags).toHaveBeenCalledWith(['customers:dictionaries:tenant:deal_type:org:organization'])
    expect(manager.commit.mock.invocationCallOrder[1]).toBeLessThan(cache.deleteByTags.mock.invocationCallOrder[0])

    await run()
    expect(rows).toHaveLength(5)
    expect(cache.deleteByTags).toHaveBeenCalledTimes(1)
  })

  it.each(['commit', 'rollback'] as const)('waits for the outer transaction to %s when adopting entries', async (outcome) => {
    const { run, manager, cache, rows, em } = setupFixture()
    rows.push({ entity: CustomerDictionaryEntry, data: { ...scope, kind: 'deal_type', value: 'custom' } })
    await manager.begin()
    const transactionLifetime = beginTransactionLifetime(em)
    await run()
    expect(rows).toHaveLength(2)
    expect(manager.commit).not.toHaveBeenCalled()
    expect(cache.deleteByTags).not.toHaveBeenCalled()
    await manager[outcome]()
    await completeTransactionLifetime(em, transactionLifetime, outcome === 'commit' ? 'committed' : 'rolled_back')
    expect(cache.deleteByTags).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0)
  })
})
