import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import '../../commands/dictionaries'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../../data/entities'
import { RELATIONSHIP_HEALTH_DEFAULTS, RELATIONSHIP_HEALTH_KIND } from '../relationshipHealthConstants'
import { seedRelationshipHealth } from '../relationshipHealthSeed'

const scope = {
  tenantId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
  organizationId: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
}
const vocabulary = { ...scope, kind: RELATIONSHIP_HEALTH_KIND }
const entryConflict = { onConflictFields: ['organizationId', 'tenantId', 'kind', 'normalizedValue'], onConflictAction: 'ignore' }
const markerConflict = { onConflictFields: ['organizationId', 'tenantId', 'kind'], onConflictAction: 'ignore' }
const marker = { ...vocabulary, selectionMode: 'single', visibleInTags: false }

function seedContext() {
  const manager = {
    isInTransaction: jest.fn(() => true),
    execute: jest.fn(),
    findOne: jest.fn().mockResolvedValue(null),
    upsert: jest.fn(),
  }
  const em = manager as unknown as EntityManager
  return { manager, seed: () => seedRelationshipHealth(em, scope) }
}

describe('seedRelationshipHealth', () => {
  it('requires a transaction before touching the database', async () => {
    const { manager, seed } = seedContext()
    manager.isInTransaction.mockReturnValue(false)
    await expect(seed()).rejects.toThrow('[internal]')
    expect(manager.execute).not.toHaveBeenCalled()
    expect(manager.findOne).not.toHaveBeenCalled()
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it('rejects an inaccessible organization before reading its dictionary', async () => {
    const { manager, seed } = seedContext()
    await expect(seed()).rejects.toThrow('[internal]')
    expect(manager.findOne).toHaveBeenCalledTimes(1)
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it('locks the root scope first and inserts defaults and a hidden single-select marker', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: [] })
    await expect(seed()).resolves.toEqual({ outcome: 'seeded', organizationIds: [scope.organizationId] })
    expect(manager.execute).toHaveBeenCalledWith('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      `customers:relationship-health-seed:${scope.tenantId.toLowerCase()}:${scope.organizationId.toLowerCase()}`,
    ])
    expect(manager.execute.mock.invocationCallOrder[0]).toBeLessThan(manager.findOne.mock.invocationCallOrder[0])
    expect(manager.findOne.mock.calls).toEqual([
      [Organization, { id: scope.organizationId, tenant: scope.tenantId, deletedAt: null }, { fields: ['ancestorIds'] }],
      [CustomerDictionaryKindSetting, vocabulary, { fields: ['id'] }],
      [CustomerDictionaryEntry, vocabulary, { fields: ['id'] }],
    ])
    expect(manager.upsert).toHaveBeenCalledTimes(4)
    for (const [index, entry] of RELATIONSHIP_HEALTH_DEFAULTS.entries()) {
      expect(manager.upsert).toHaveBeenNthCalledWith(index + 1, CustomerDictionaryEntry, expect.objectContaining({
        ...vocabulary, ...entry, normalizedValue: entry.value,
      }), entryConflict)
    }
    expect(manager.upsert).toHaveBeenLastCalledWith(CustomerDictionaryKindSetting, expect.objectContaining(marker), markerConflict)
  })

  it('skips child organizations without touching any dictionary', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: ['root', 'parent'] })
    await expect(seed()).resolves.toEqual({ outcome: 'skipped', organizationIds: [scope.organizationId, 'parent', 'root'] })
    expect(manager.findOne).toHaveBeenCalledTimes(1)
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it('preserves an intentionally emptied dictionary', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: [] }).mockResolvedValueOnce({ id: 'marker' })
    await expect(seed()).resolves.toMatchObject({ outcome: 'present' })
    expect(manager.findOne).toHaveBeenCalledTimes(2)
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it('adopts an existing dictionary and writes only the marker', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: [] }).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'entry' })
    await expect(seed()).resolves.toMatchObject({ outcome: 'adopted' })
    expect(manager.upsert).toHaveBeenCalledTimes(1)
    expect(manager.upsert).toHaveBeenCalledWith(CustomerDictionaryKindSetting, expect.objectContaining(marker), markerConflict)
  })
})

describe('first administrator entry and relationship health seeding', () => {
  it.each([
    ['before the seed', 'Custom', 'adopted', ['custom']],
    ['after the seed', 'Custom', 'seeded', ['at_risk', 'custom', 'healthy', 'monitor']],
    ['during the seed', 'Custom', 'seeded', ['at_risk', 'custom', 'healthy', 'monitor']],
    ['during the seed', 'MoNiTor', 'seeded', ['at_risk', 'healthy', 'monitor']],
  ] as const)('preserves the administrator entry created %s with value %s', async (timing, value, outcome, expectedValues) => {
    const { manager, seed } = seedContext()
    const entries: CustomerDictionaryEntry[] = []
    const settings: CustomerDictionaryKindSetting[] = []
    manager.findOne.mockImplementation(async (entity: unknown, where: { normalizedValue?: string }) => {
      if (entity === Organization) return { id: scope.organizationId, ancestorIds: [] }
      if (entity === CustomerDictionaryKindSetting) return settings[0] ?? null
      return entries.find((entry) => !where.normalizedValue || entry.normalizedValue === where.normalizedValue) ?? null
    })
    const adminManager = {
      findOne: manager.findOne,
      create: (_entity: unknown, data: CustomerDictionaryEntry) => ({ ...data, id: 'admin-entry' }),
      persist: (entry: CustomerDictionaryEntry) => entries.push(entry),
      flush: jest.fn(),
    }
    const container = createContainer().register({
      em: asValue({ fork: () => adminManager }),
      cache: asValue(undefined),
    })
    const create = commandRegistry.get('customers.dictionaryEntries.create')!
    const createEntry = async () => {
      const result = await create.execute({ ...vocabulary, value, label: 'Administrator label', expectedOperation: 'create' }, {
        container, auth: null, organizationScope: null, selectedOrganizationId: scope.organizationId, organizationIds: [scope.organizationId],
      })
      expect(result).toMatchObject({ mode: 'created' })
    }
    manager.upsert.mockImplementation(async (entity, row, options) => {
      if (entity === CustomerDictionaryKindSetting) {
        expect(options).toEqual(markerConflict)
        settings.push(row)
        return
      }
      if (timing === 'during the seed' && !entries.length) await createEntry()
      expect(options).toEqual(entryConflict)
      if (!entries.some((entry) => entry.normalizedValue === row.normalizedValue)) entries.push(row)
    })

    if (timing === 'before the seed') await createEntry()
    await expect(seed()).resolves.toMatchObject({ outcome })
    if (timing === 'after the seed') await createEntry()
    await expect(seed()).resolves.toMatchObject({ outcome: 'present' })
    expect(entries.map((entry) => entry.normalizedValue).sort()).toEqual(expectedValues)
    expect(entries).toContainEqual(expect.objectContaining({ ...vocabulary, value, label: 'Administrator label', id: 'admin-entry' }))
    expect(settings).toEqual([expect.objectContaining(marker)])
  })
})
