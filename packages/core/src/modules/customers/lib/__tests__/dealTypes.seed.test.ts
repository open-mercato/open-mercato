import type { EntityManager } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../../data/entities'
import { DEAL_TYPE_DEFAULTS, DEAL_TYPE_KIND } from '../dealTypeConstants'
import { resolveDealTypeOrganizationChain, seedDealTypes } from '../dealTypes'

const scope = { tenantId: 'TENANT', organizationId: 'ORG' }
const vocabulary = { ...scope, kind: DEAL_TYPE_KIND }
const organizationFilter = { id: scope.organizationId, tenant: scope.tenantId, deletedAt: null }
const entryConflict = { onConflictFields: ['organizationId', 'tenantId', 'kind', 'normalizedValue'], onConflictAction: 'ignore' }
const markerConflict = { onConflictFields: ['organizationId', 'tenantId', 'kind'], onConflictAction: 'ignore' }

function seedContext() {
  const manager = {
    isInTransaction: jest.fn(() => true),
    execute: jest.fn(),
    findOne: jest.fn().mockResolvedValue(null),
    upsert: jest.fn(),
  }
  const em = manager as unknown as EntityManager
  return { manager, em, seed: () => seedDealTypes(em, scope) }
}

describe('deal type vocabulary', () => {
  it('requires an active transaction before accessing the database', async () => {
    const { manager, seed } = seedContext()
    manager.isInTransaction.mockReturnValue(false)
    await expect(seed()).rejects.toThrow('[internal]')
    expect(manager.execute).not.toHaveBeenCalled()
    expect(manager.findOne).not.toHaveBeenCalled()
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', { ...organizationFilter, id: 'another org' }],
    ['deleted', { ...organizationFilter, deletedAt: new Date() }],
    ['other tenant', { ...organizationFilter, tenant: 'another tenant' }],
  ] as const)('rejects a %s organization before looking up or writing vocabulary', async (_name, row) => {
    const { manager, seed } = seedContext()
    manager.findOne.mockImplementation(async (entity, where: typeof organizationFilter) =>
      entity === Organization && row.id === where.id && row.tenant === where.tenant && row.deletedAt === where.deletedAt
        ? { ancestorIds: [] }
        : null,
    )
    await expect(seed()).rejects.toThrow('[internal]')
    expect(manager.findOne).toHaveBeenCalledTimes(1)
    expect(manager.findOne).toHaveBeenCalledWith(Organization, organizationFilter, { fields: ['ancestorIds'] })
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it('locks the root first and inserts defaults and a hidden single-select marker on the given manager', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: [] })
    await expect(seed()).resolves.toEqual({ outcome: 'seeded', organizationIds: ['ORG'] })
    expect(manager.execute).toHaveBeenCalledWith('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      'customers:deal-type-seed:tenant:org',
    ])
    expect(manager.execute.mock.invocationCallOrder[0]).toBeLessThan(manager.findOne.mock.invocationCallOrder[0])
    expect(manager.findOne.mock.calls).toEqual([
      [Organization, organizationFilter, { fields: ['ancestorIds'] }],
      [CustomerDictionaryKindSetting, vocabulary, { fields: ['id'] }],
      [CustomerDictionaryEntry, vocabulary, { fields: ['id'] }],
    ])
    expect(manager.upsert).toHaveBeenCalledTimes(5)
    for (const [index, entry] of DEAL_TYPE_DEFAULTS.entries()) {
      expect(manager.upsert).toHaveBeenNthCalledWith(index + 1, CustomerDictionaryEntry, expect.objectContaining({
        ...vocabulary, ...entry, normalizedValue: entry.value.trim().toLowerCase(),
      }), entryConflict)
    }
    expect(manager.upsert).toHaveBeenLastCalledWith(CustomerDictionaryKindSetting, expect.objectContaining({
      ...vocabulary, selectionMode: 'single', visibleInTags: false,
    }), markerConflict)
  })

  it('returns ancestors nearest-first without changing the stored order or writing above a child', async () => {
    const { em, manager, seed } = seedContext()
    const ancestorIds = ['root', 'parent']
    manager.findOne.mockResolvedValue({ ancestorIds })
    await expect(resolveDealTypeOrganizationChain(em, scope)).resolves.toEqual(['ORG', 'parent', 'root'])
    await expect(seed()).resolves.toEqual({ outcome: 'skipped', organizationIds: ['ORG', 'parent', 'root'] })
    expect(ancestorIds).toEqual(['root', 'parent'])
    expect(manager.findOne.mock.calls.map(([entity]) => entity)).toEqual([Organization, Organization])
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it('preserves an intentionally empty vocabulary when a marker already exists', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: [] }).mockResolvedValueOnce({ id: 'marker' })
    await expect(seed()).resolves.toMatchObject({ outcome: 'present' })
    expect(manager.findOne).toHaveBeenCalledTimes(2)
    expect(manager.upsert).not.toHaveBeenCalled()
  })

  it('adopts an existing entry and writes only the marker', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: [] }).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'entry' })
    await expect(seed()).resolves.toMatchObject({ outcome: 'adopted' })
    expect(manager.upsert).toHaveBeenCalledTimes(1)
    expect(manager.upsert).toHaveBeenCalledWith(CustomerDictionaryKindSetting, expect.objectContaining(vocabulary), markerConflict)
  })

  it('keeps an administrator’s same-value entry and kind setting when their inserts win a race', async () => {
    const { manager, seed } = seedContext()
    manager.findOne.mockResolvedValueOnce({ ancestorIds: [] })
    const original = { value: 'UpSell', normalizedValue: 'upsell', label: 'Expansion', color: '#123456', icon: 'lucide:star' }
    const entries = new Map([[original.normalizedValue, { ...original }]])
    const marker = { selectionMode: 'multi', visibleInTags: true }
    manager.upsert.mockImplementation(async (entity, row, options) => {
      if (entity === CustomerDictionaryKindSetting) {
        expect(options).toEqual(markerConflict)
        return marker
      }
      expect(options).toEqual(entryConflict)
      if (!entries.has(row.normalizedValue)) entries.set(row.normalizedValue, row)
      return entries.get(row.normalizedValue)
    })
    await expect(seed()).resolves.toMatchObject({ outcome: 'seeded' })
    expect(entries.size).toBe(4)
    expect(entries.get('upsell')).toEqual(original)
    expect(marker).toEqual({ selectionMode: 'multi', visibleInTags: true })
  })
})
