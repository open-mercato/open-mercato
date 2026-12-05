/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { seedSalesStatusDictionaries } from '../dictionaries'

jest.mock('@open-mercato/core/modules/dictionaries/data/entities', () => ({
  Dictionary: 'Dictionary',
  DictionaryEntry: 'DictionaryEntry',
}))

const scope = {
  tenantId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  organizationId: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
}

type EntryLike = {
  normalizedValue: string
  color: string | null
  icon: string | null
  updatedAt?: Date
}

function buildEm(existingOrderStatuses: EntryLike[]) {
  const byValue = new Map(existingOrderStatuses.map((entry) => [entry.normalizedValue, entry]))
  const created: Array<Record<string, unknown>> = []
  const persisted: unknown[] = []
  const em = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === 'Dictionary') {
        return { id: `dict-${String(where.key)}`, key: where.key }
      }
      if (entity === 'DictionaryEntry') {
        const dictionary = where.dictionary as { key?: string } | undefined
        if (dictionary?.key !== 'sales.order_status') return null
        return byValue.get(String(where.normalizedValue)) ?? null
      }
      return null
    }),
    find: jest.fn(async () => []),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      if (entity === 'DictionaryEntry') created.push(data)
      return { id: `created-${created.length}`, ...data }
    }),
    persist: jest.fn((entity: unknown) => {
      persisted.push(entity)
    }),
    flush: jest.fn(async () => undefined),
  } as unknown as EntityManager
  return { em, created, persisted }
}

describe('seedSalesStatusDictionaries on existing entries', () => {
  it('keeps a color and icon the tenant set', async () => {
    const draft: EntryLike = { normalizedValue: 'draft', color: '#123456', icon: 'lucide:star' }
    const { em, persisted } = buildEm([draft])

    await seedSalesStatusDictionaries(em, scope)

    expect(draft.color).toBe('#123456')
    expect(draft.icon).toBe('lucide:star')
    expect(draft.updatedAt).toBeUndefined()
    expect(persisted).not.toContain(draft)
  })

  it('fills the default color and icon when the entry has none', async () => {
    const draft: EntryLike = { normalizedValue: 'draft', color: null, icon: null }
    const { em, persisted } = buildEm([draft])

    await seedSalesStatusDictionaries(em, scope)

    expect(draft.color).toMatch(/^#[0-9a-f]{6}$/i)
    expect(draft.icon).toMatch(/^lucide:/)
    expect(persisted).toContain(draft)
  })

  it('creates missing entries with the default styling', async () => {
    const { em, created } = buildEm([])

    await seedSalesStatusDictionaries(em, scope)

    const draft = created.find((entry) => entry.normalizedValue === 'draft')
    expect(draft).toBeDefined()
    expect(draft?.color).toMatch(/^#[0-9a-f]{6}$/i)
    expect(draft?.icon).toMatch(/^lucide:/)
  })
})
