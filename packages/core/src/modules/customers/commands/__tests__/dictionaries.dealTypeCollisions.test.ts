import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveDictionaryRouteContext } from '../../api/dictionaries/context'
import { PATCH } from '../../api/dictionaries/kind-settings/route'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../../data/entities'
import { seedDealTypes } from '../../lib/dealTypes'
import '../dictionaries'
import '../dictionaryKindSettings'

jest.mock('../../api/dictionaries/context', () => ({ resolveDictionaryRouteContext: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

type DictionaryRow = CustomerDictionaryEntry | CustomerDictionaryKindSetting
type DictionaryEntity = typeof CustomerDictionaryEntry | typeof CustomerDictionaryKindSetting

function setupRoot() {
  const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
  const auth = { orgId: scope.organizationId, tenantId: scope.tenantId, sub: randomUUID() }
  const rows: DictionaryRow[] = []
  function create(entity: DictionaryEntity, data: Record<string, unknown>) {
    return Object.assign(new entity(), { id: randomUUID() }, data)
  }
  const manager = {
    fork: () => manager,
    isInTransaction: () => true,
    execute: jest.fn(),
    findOne(entity: DictionaryEntity | typeof Organization, where: Record<string, unknown>) {
      if (entity === Organization) {
        return where.id === scope.organizationId && where.tenant === scope.tenantId && where.deletedAt === null
          ? { ancestorIds: [] }
          : null
      }
      return rows.find((row) =>
        row instanceof entity && Object.entries(where).every(([key, value]) => Reflect.get(row, key) === value),
      ) ?? null
    },
    create,
    persist: (row: DictionaryRow) => rows.push(row),
    flush: jest.fn(),
    upsert: jest.fn((entity: DictionaryEntity, data: Record<string, unknown>) => {
      const row = create(entity, data)
      rows.push(row)
      return row
    }),
  }
  const em = manager as unknown as EntityManager
  const commandBus = {
    async execute(id: string, { input, ctx }: { input: unknown; ctx: CommandRuntimeContext }) {
      const handler = commandRegistry.get(id)
      if (!handler) throw new Error(`[internal] Missing command ${id}`)
      return { result: await handler.execute(input, ctx) }
    },
  }
  const container = createContainer().register({
    em: asValue(em), cache: asValue(undefined), commandBus: asValue(commandBus),
    dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
  })
  const ctx: CommandRuntimeContext = {
    auth, container, organizationScope: null, organizationIds: [scope.organizationId], selectedOrganizationId: scope.organizationId,
  }
  jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
    ...scope, em, ctx, auth, container, readableOrganizationIds: [scope.organizationId], translate: (key) => key,
  })

  async function createEntry(kind: string) {
    const input = {
      ...scope, kind, value: 'renewal', label: `Extension ${kind}`, color: '#663399', icon: 'lucide:star',
    }
    const { result } = await commandBus.execute('customers.dictionaryEntries.create', { input, ctx })
    expect(result).toMatchObject({ mode: 'created' })
  }

  async function patchSetting(kind: string) {
    const setting = { kind, selectionMode: 'multi', visibleInTags: true, sortOrder: 42 }
    const response = await PATCH(new Request('http://localhost/api/customers/dictionaries/kind-settings', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(setting),
    }))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject(setting)
  }

  async function updateEntry(id: string, patch: Record<string, unknown>, kind = 'deal_type') {
    const input = { ...scope, id, kind, ...patch }
    return (await commandBus.execute('customers.dictionaryEntries.update', { input, ctx })).result
  }

  return { rows, createEntry, updateEntry, patchSetting, seed: () => seedDealTypes(em, scope) }
}

describe('deal type vocabulary collisions with existing dictionary commands and settings', () => {
  it('adopts the singular entry and keeps both spellings and the plural setting intact', async () => {
    const { rows, createEntry, patchSetting, seed } = setupRoot()
    await createEntry('deal_type')
    await createEntry('deal_types')
    await patchSetting('deal_types')
    const original = structuredClone(rows)

    await expect(seed()).resolves.toMatchObject({ outcome: 'adopted' })
    expect(rows).toEqual([
      ...original,
      expect.objectContaining({ kind: 'deal_type', visibleInTags: false, selectionMode: 'single' }),
    ])
  })

  it('seeds the four native entries when only plural rows exist', async () => {
    const { rows, createEntry, patchSetting, seed } = setupRoot()
    await createEntry('deal_types')
    await patchSetting('deal_types')
    const original = structuredClone(rows)

    await expect(seed()).resolves.toMatchObject({ outcome: 'seeded' })
    expect(rows.filter((row) => row.kind === 'deal_types')).toEqual(original)
    const entries = rows.filter((row): row is CustomerDictionaryEntry => row instanceof CustomerDictionaryEntry)
    expect(entries.filter((entry) => entry.kind === 'deal_type').map((entry) => entry.value).sort())
      .toEqual(['cross_sell', 'new_business', 'renewal', 'upsell'])
  })

  it('treats a singular kind setting created through PATCH as an existing marker', async () => {
    const { rows, createEntry, patchSetting, seed } = setupRoot()
    await createEntry('deal_types')
    await patchSetting('deal_type')
    await patchSetting('deal_types')
    const original = structuredClone(rows)

    await expect(seed()).resolves.toMatchObject({ outcome: 'present' })
    expect(rows).toEqual(original)
  })
})

describe('deal type value renames', () => {
  it('persists a case-only rename of the stored token', async () => {
    const { rows, createEntry, updateEntry } = setupRoot()
    await createEntry('deal_type')
    const entry = rows.find((row): row is CustomerDictionaryEntry => row instanceof CustomerDictionaryEntry)!

    await expect(updateEntry(entry.id, { value: 'RENEWAL', label: entry.label })).resolves.toMatchObject({ changed: true })

    expect(entry).toMatchObject({ value: 'RENEWAL', normalizedValue: 'renewal', label: 'Extension deal_type' })
  })

  it('keeps an untouched label when Settings sends only the new spelling', async () => {
    const { rows, createEntry, updateEntry } = setupRoot()
    await createEntry('deal_type')
    const entry = rows.find((row): row is CustomerDictionaryEntry => row instanceof CustomerDictionaryEntry)!

    await expect(updateEntry(entry.id, { value: 'RENEWAL' })).resolves.toMatchObject({ changed: true })

    expect(entry).toMatchObject({ value: 'RENEWAL', normalizedValue: 'renewal', label: 'Extension deal_type' })
  })

  it('still derives the label from a renamed token when the normalized value changes', async () => {
    const { rows, createEntry, updateEntry } = setupRoot()
    await createEntry('deal_type')
    const entry = rows.find((row): row is CustomerDictionaryEntry => row instanceof CustomerDictionaryEntry)!

    await expect(updateEntry(entry.id, { value: 'expansion' })).resolves.toMatchObject({ changed: true })

    expect(entry).toMatchObject({ value: 'expansion', normalizedValue: 'expansion', label: 'expansion' })
  })

  it('keeps case-only renames a no-op for dictionaries whose values carry fixed meaning', async () => {
    const { rows, createEntry, updateEntry } = setupRoot()
    await createEntry('status')
    const entry = rows.find((row): row is CustomerDictionaryEntry => row instanceof CustomerDictionaryEntry)!

    await expect(updateEntry(entry.id, { value: 'RENEWAL' }, 'status')).resolves.toMatchObject({ changed: false })

    expect(entry).toMatchObject({ value: 'renewal', normalizedValue: 'renewal', label: 'Extension status' })
  })

  it('leaves an entry unchanged when the submitted value is identical', async () => {
    const { rows, createEntry, updateEntry } = setupRoot()
    await createEntry('deal_type')
    const entry = rows.find((row): row is CustomerDictionaryEntry => row instanceof CustomerDictionaryEntry)!

    await expect(updateEntry(entry.id, { value: ' renewal ' })).resolves.toMatchObject({ changed: false })

    expect(entry).toMatchObject({ value: 'renewal', normalizedValue: 'renewal', label: 'Extension deal_type' })
  })
})
