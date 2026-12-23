import type { EntityManager } from '@mikro-orm/postgresql'
import { asFunction, asValue, createContainer } from 'awilix'
import { getTranslationOverlayPlugin, registerTranslationOverlayPlugin, type TranslationSearchParameter } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerDictionaryEntry } from '../../../data/entities'
import { localizeCustomerDictionaryEntries } from '../../dictionaryLabels'
import { COMPANY_CONTACT_TYPE_DICTIONARY_KIND, PERSON_CONTACT_TYPE_DICTIONARY_KIND } from '../constants'
import {
  assertContactPointType,
  builtInContactTypeOptions,
  listContactPointTypeOptions,
  loadContactTypeChain,
  resolveTypeEntries,
} from '../typeOptions'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../dictionaryLabels', () => ({ localizeCustomerDictionaryEntries: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'de', translate: (key: string, fallback?: string) => fallback ? `DE ${fallback}` : key }),
}))

const tenantId = 'tenant'
const organizationId = 'leaf'
const scope = { tenantId, organizationId }
const parent = { ...scope, parentKind: 'person' as const }
const company = { ...scope, parentKind: 'company' as const }
const count = jest.fn(async () => 0)
const execute = jest.fn()
const em = { count, execute } as unknown as EntityManager
const resolveAncestorIds = jest.fn<Promise<string[] | null>, [typeof scope]>()
const hierarchy = jest.fn((_em: EntityManager) => ({ resolveAncestorIds }))
const container = createContainer().register({
  em: asValue({}),
  organizationHierarchyService: asFunction(({ em: inputEm }: { em: EntityManager }) => hierarchy(inputEm)).scoped(),
})
const find = jest.mocked(findWithDecryption)
const localize = jest.mocked(localizeCustomerDictionaryEntries)
const invalidType = {
  status: 422,
  body: { error: 'customers.contactPoints.errors.invalidType', fieldErrors: { type: 'customers.contactPoints.errors.invalidType' } },
}

function entry(value: string, label: string, org = organizationId) {
  return Object.assign(new CustomerDictionaryEntry(), {
    id: org + '-' + value, value, normalizedValue: value.toLowerCase(), label, organizationId: org, tenantId, kind: PERSON_CONTACT_TYPE_DICTIONARY_KIND,
    icon: null, color: null,
  })
}

function stored(...rows: CustomerDictionaryEntry[]) {
  find.mockImplementation(async (_em, _entity, where, options) => {
    const filter = where as Record<PropertyKey, { $in?: string[] }>
    if (filter.id) return rows.filter(row => filter.id.$in?.includes(row.id))
    const normalized = Reflect.ownKeys(filter).find(key => !['tenantId', 'organizationId', 'kind', 'value'].includes(String(key)))
    if (normalized) {
      return rows.filter(row => filter[normalized].$in?.includes(row.normalizedValue?.trim() || row.value.trim().toLowerCase()))
    }
    if (filter.value) return rows.filter(row => filter.value.$in?.includes(row.value))
    return options?.limit ? rows.slice(0, options.limit) : rows
  })
  const ordered = [...rows].sort((left, right) => ['leaf', 'middle', 'root'].indexOf(left.organizationId) - ['leaf', 'middle', 'root'].indexOf(right.organizationId)
    || left.label.localeCompare(right.label))
  const nearest = ordered.filter((row, index) => ordered.findIndex(other => (other.normalizedValue?.trim() || other.value.toLowerCase())
    === (row.normalizedValue?.trim() || row.value.toLowerCase())) === index)
  execute.mockImplementation(async (_sql: string, params: (TranslationSearchParameter | number)[]) => {
    const query = String(params[6])
    const offset = Number(params[9])
    const size = Number(params[8])
    const matching = nearest.filter(row => row.label.toLowerCase().includes(query) || row.value.toLowerCase().includes(query))
    return [{ ids: matching.slice(offset, offset + size).map(row => row.id), total: matching.length, hasEntries: nearest.length > 0 }]
  })
  count.mockImplementation(async () => rows.length)
}

beforeEach(() => {
  jest.clearAllMocks()
  resolveAncestorIds.mockResolvedValue(['root', 'middle'])
  find.mockResolvedValue([])
  execute.mockResolvedValue([{ ids: [], total: 0, hasEntries: false }])
  count.mockResolvedValue(0)
  localize.mockImplementation(async (entries) => entries)
})

describe('contact type chain', () => {
  it('uses the supplied transaction for the hierarchy and dictionary, and prefers the closest organization', async () => {
    find.mockResolvedValueOnce([
      entry('shared', 'Root value', 'root'), entry('inherited', 'Inherited', 'root'),
      entry('shared', 'Nearest ancestor', 'middle'), entry('desk', 'Desk'),
      entry('desk', 'Middle desk', 'middle'),
    ])
    const result = await loadContactTypeChain(em, container, { ...scope, storedKind: PERSON_CONTACT_TYPE_DICTIONARY_KIND })
    expect(hierarchy).toHaveBeenCalledWith(em)
    expect(resolveAncestorIds).toHaveBeenCalledWith(scope)
    expect(result.organizationIds).toEqual(['leaf', 'middle', 'root'])
    expect(find).toHaveBeenCalledWith(em, CustomerDictionaryEntry, {
      tenantId, kind: PERSON_CONTACT_TYPE_DICTIONARY_KIND, organizationId: { $in: ['leaf', 'middle', 'root'] },
    }, undefined, scope)
    expect(result.entries.map(({ label }) => label)).toEqual(['Desk', 'Nearest ancestor', 'Inherited'])
  })

  it('shadows ancestor entries by normalized value as the dictionary route does', async () => {
    find.mockResolvedValueOnce([entry('Work', 'Root work', 'root'), entry('work', 'Leaf work'), entry('desk', 'Desk', 'middle')])
    const result = await loadContactTypeChain(em, container, { ...scope, storedKind: PERSON_CONTACT_TYPE_DICTIONARY_KIND })
    expect(result.entries.map(({ value, label }) => [value, label])).toEqual([['work', 'Leaf work'], ['desk', 'Desk']])
  })

  it('refuses a missing organization without substituting defaults', async () => {
    resolveAncestorIds.mockResolvedValueOnce(null)
    await expect(listContactPointTypeOptions(em, container, parent)).rejects.toMatchObject({ status: 404 })
    expect(find).not.toHaveBeenCalled()
  })
})

describe('type options', () => {
  it('paginates by distance then label and filters label or value after shadowing', async () => {
    stored(
      entry('night', 'After hours', 'root'), entry('z', 'Zulu'),
      entry('a', 'Alpine'), entry('z', 'Obsolete', 'middle'),
      entry('case-code', 'Afternoon', 'middle'),
    )
    const list = (q: string, page: number, pageSize: number) => listContactPointTypeOptions(em, container, { ...parent, q, page, pageSize })
    expect((await list('', 1, 2)).items.map(({ value }) => value)).toEqual(['a', 'z'])
    expect(await list('', 2, 2)).toEqual({
      total: 4, items: [
        { value: 'case-code', label: 'Afternoon', isDefault: false, icon: null, color: null },
        { value: 'night', label: 'After hours', isDefault: false, icon: null, color: null },
      ],
    })
    expect((await list(' AFtEr ', 1, 1)).total).toBe(2)
    expect((await list('code', 1, 1)).items[0].value).toBe('case-code')
    expect((await list('obsolete', 1, 1)).total).toBe(0)
  })

  it('uses one translation source and hydrates only the page even with a large total', async () => {
    const previous = getTranslationOverlayPlugin()
    const inherited = entry('night', 'Late', 'root')
    const query = jest.fn().mockResolvedValue([{ matches: [{ id: inherited.id, label: 'Büro' }], total: 1200, hasEntries: true }])
    const snapshot = { execute: query } as unknown as EntityManager
    const manager = { transactional: (work: (manager: EntityManager) => Promise<unknown>) => work(snapshot) } as unknown as EntityManager
    const owners = ['leaf', 'middle', 'root']
    const source = jest.fn(() => ({
      sql: 'select entity_id, organization_id, translated from test_labels where locale = ? and organization_id = any(array[?]::uuid[])',
      params: ['de', owners],
    }))
    const overlay = jest.fn()
    find.mockResolvedValue([inherited])
    registerTranslationOverlayPlugin(overlay, null, source)
    try {
      expect(await listContactPointTypeOptions(manager, container, { ...parent, q: 'BÜRO', page: 2, pageSize: 1 }))
        .toMatchObject({ total: 1200, items: [{ value: 'night', label: 'Büro' }] })
      expect(source).toHaveBeenCalledTimes(1)
      expect(source).toHaveBeenCalledWith(expect.objectContaining({
        tenantId, organizationIds: ['leaf', 'middle', 'root'], locale: 'de', field: 'label',
      }))
      expect(query).toHaveBeenCalledTimes(1)
      expect(query).toHaveBeenCalledWith(expect.stringContaining('from test_labels'), expect.arrayContaining(['de', owners, 'büro']))
      expect(query.mock.calls[0][1].slice(6, 8)).toEqual(['de', owners])
      expect(localize).not.toHaveBeenCalled()
      expect(overlay).not.toHaveBeenCalled()
      expect(find).toHaveBeenCalledTimes(1)
      expect(find).toHaveBeenCalledWith(snapshot, CustomerDictionaryEntry,
        expect.objectContaining({ id: { $in: [inherited.id] } }), undefined, scope)
    } finally {
      registerTranslationOverlayPlugin(previous.overlay, previous.resolveLocale, previous.searchSource)
    }
  })

  it('hydrates only the requested translated match and continues counting later batches', async () => {
    const previous = getTranslationOverlayPlugin()
    const first = entry('desk', 'Office')
    const second = entry('night', 'Late', 'root')
    const third = entry('büro-code', 'Other', 'root')
    const cursor = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second])
      .mockResolvedValueOnce([third])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
    const snapshot = { execute: cursor } as unknown as EntityManager
    const transactional = jest.fn(async (work: (manager: EntityManager) => Promise<unknown>) => work(snapshot))
    const manager = { transactional } as unknown as EntityManager
    localize.mockImplementation(async entries => entries.map(item => ({ ...item, label: 'Büro' })))
    find.mockResolvedValue([second])
    registerTranslationOverlayPlugin(async items => items, null)
    try {
      const result = await listContactPointTypeOptions(manager, container, { ...parent, q: 'BÜRO', page: 2, pageSize: 1 })
      expect(result).toEqual({ total: 3, items: [{ value: 'night', label: 'Büro', icon: null, color: null, isDefault: false }] })
      expect(localize).toHaveBeenCalledTimes(2)
      expect(find).toHaveBeenCalledTimes(1)
      expect(find).toHaveBeenCalledWith(snapshot, CustomerDictionaryEntry, {
        tenantId, organizationId: { $in: ['leaf', 'middle', 'root'] }, kind: PERSON_CONTACT_TYPE_DICTIONARY_KIND, id: { $in: [second.id] },
      }, undefined, scope)
      expect(cursor).toHaveBeenLastCalledWith('close contact_type_search')
    } finally {
      registerTranslationOverlayPlugin(previous.overlay, previous.resolveLocale, previous.searchSource)
    }
  })

  it('hydrates only the requested page of a large dictionary', async () => {
    const pageRow = entry('desk', 'Desk')
    execute.mockResolvedValue([{ ids: [pageRow.id], total: 4000, hasEntries: true }])
    find.mockResolvedValue([pageRow])
    const page = await listContactPointTypeOptions(em, container, { ...parent, page: 20, pageSize: 1 })
    expect(page.total).toBe(4000)
    expect(execute).toHaveBeenCalledWith(expect.stringMatching(/limit \? offset \?/i), expect.arrayContaining([1, 19]))
    expect(find).toHaveBeenCalledWith(em, CustomerDictionaryEntry, expect.objectContaining({ id: { $in: [pageRow.id] } }), undefined, scope)
    expect(localize.mock.calls[0][0]).toHaveLength(1)
  })

  it('inherits a populated chain and offers translated virtual defaults once its last entry disappears', async () => {
    stored(entry('inherited', 'Root', 'root'))
    expect((await listContactPointTypeOptions(em, container, parent)).items.map(({ value }) => value)).toEqual(['inherited'])
    stored()
    const personOptions = await listContactPointTypeOptions(em, container, parent)
    expect(personOptions.items).toEqual(['mobile', 'private', 'work'].map((value) => ({
      value, label: `DE ${value[0].toUpperCase()}${value.slice(1)}`, icon: null, color: null, isDefault: true,
    })))
    const translate = jest.fn((_key: string, fallback?: string) => fallback ?? '')
    expect(builtInContactTypeOptions('company', translate).map(({ label }) => label)).toEqual(['General', 'Billing', 'Switchboard'])
    expect(translate).toHaveBeenCalledWith('customers.contactPoints.defaultTypes.billing', 'Billing')
  })

  it('rejects an ancestor spelling whose stored key a nearer organization shadows, as the options list does', async () => {
    const ancestor = Object.assign(entry('Legacy Desk', 'Ancestor desk', 'root'), { normalizedValue: 'legacy-desk' })
    const leaf = Object.assign(entry('legacy-desk', 'Leaf desk'), { normalizedValue: 'legacy-desk' })
    stored(ancestor, leaf)
    expect((await listContactPointTypeOptions(em, container, parent)).items.map(({ value }) => value)).toEqual(['legacy-desk'])
    await expect(assertContactPointType(em, container, { ...parent, token: 'Legacy Desk' })).rejects.toMatchObject(invalidType)
    await expect(assertContactPointType(em, container, { ...parent, token: 'legacy-desk' })).resolves.toBeUndefined()
  })

  it('rejects an ancestor spelling shadowed by a nearer entry with no or a padded stored key, as the options list does', async () => {
    for (const nearerKey of [null, ' work ']) {
      const ancestor = entry('Work', 'Ancestor work', 'root')
      const nearer = Object.assign(entry('WORK', 'Nearer work', 'middle'), { normalizedValue: nearerKey as unknown as string })
      stored(ancestor, nearer)
      expect((await listContactPointTypeOptions(em, container, parent)).items.map(({ value }) => value)).toEqual(['WORK'])
      await expect(assertContactPointType(em, container, { ...parent, token: 'WORK' })).resolves.toBeUndefined()
      await expect(assertContactPointType(em, container, { ...parent, token: 'Work' })).rejects.toMatchObject(invalidType)
    }
  })

  it('resolves exact page and primary tokens in scoped lookups, including retired values', async () => {
    const row = Object.assign(entry('hotline', 'Hotline', 'root'), { color: '#ffffff', icon: 'phone' })
    stored(row, entry('desk', 'Desk'), ...Array.from({ length: 1500 }, (_, index) => entry('other-' + index, 'Unrelated')))
    const map = await resolveTypeEntries(em, container, { ...parent, tokens: ['desk', null, 'hotline', 'desk', 'retired', 'work', 'DESK'] })
    expect(find).toHaveBeenCalledTimes(2)
    expect(find).toHaveBeenCalledWith(em, CustomerDictionaryEntry, {
      value: { $in: ['desk', 'hotline', 'retired', 'work', 'DESK'] }, tenantId, kind: PERSON_CONTACT_TYPE_DICTIONARY_KIND, organizationId: { $in: ['leaf', 'middle', 'root'] },
    }, undefined, scope)
    const fetched = await Promise.all(find.mock.results.map(call => call.value))
    expect(fetched.map(rows => rows.length)).toEqual([2, 2])
    expect(count).not.toHaveBeenCalled()
    expect(resolveAncestorIds).toHaveBeenCalledTimes(1)
    expect(map).toEqual(new Map([
      ['desk', { label: 'Desk', icon: null, color: null }], ['hotline', { label: 'Hotline', icon: 'phone', color: '#ffffff' }],
      ['retired', null], ['work', null], ['DESK', null],
    ]))
  })

  it('resolves only the matching parent kind’s virtual defaults with a bounded existence check', async () => {
    expect(await resolveTypeEntries(em, container, { ...company, tokens: ['billing', 'mobile'] })).toEqual(new Map([
      ['billing', { label: 'DE Billing', icon: null, color: null }], ['mobile', null],
    ]))
    expect(find).toHaveBeenCalledTimes(2)
    expect(find).toHaveBeenCalledWith(em, CustomerDictionaryEntry, expect.objectContaining({ kind: COMPANY_CONTACT_TYPE_DICTIONARY_KIND }), undefined, scope)
    expect(count).not.toHaveBeenCalled()
  })

  it('validates tokens with a bounded existence check and keeps nearest-organization shadowing', async () => {
    stored(entry('Work', 'Root work', 'root'), entry('work', 'Leaf work'), entry('desk', 'Desk', 'middle'))
    const map = await resolveTypeEntries(em, container, { ...parent, tokens: ['Work', 'work'] })
    expect(map).toEqual(new Map([['Work', null], ['work', { label: 'Leaf work', icon: null, color: null }]]))
    expect(find).toHaveBeenCalledTimes(2)
    expect(count).not.toHaveBeenCalled()
  })

  it('accepts every type the options endpoint lists, whatever its stored normalized value', async () => {
    const legacy = Object.assign(entry('Legacy Desk', 'Legacy desk'), { normalizedValue: 'legacy-desk' })
    const unnormalized = Object.assign(entry('Night Line', 'Night line', 'middle'), { normalizedValue: null as unknown as string })
    stored(legacy, unnormalized, entry('desk', 'Desk', 'root'))
    const listed = await listContactPointTypeOptions(em, container, parent)
    expect(listed.items.map(({ value }) => value).sort()).toEqual(['Legacy Desk', 'Night Line', 'desk'])
    for (const { value } of listed.items) await assertContactPointType(em, container, { ...parent, token: value })
  })

  it('accepts cleared or unchanged stored tokens without reading or writing dictionary data', async () => {
    await assertContactPointType(em, container, { ...parent, token: null, storedToken: 'removed' })
    await assertContactPointType(em, container, { ...parent, token: 'removed', storedToken: 'removed' })
    expect(find).not.toHaveBeenCalled()
    expect(resolveAncestorIds).not.toHaveBeenCalled()
  })

  it('localizes stored labels through the dictionary translation overlay for options and row types, but not for write validation', async () => {
    localize.mockImplementation(async (entries) => entries.map((item) => ({ ...item, label: `Overlay ${item.label}` })))
    stored(Object.assign(entry('desk', 'Desk'), { id: 'desk-id' }), Object.assign(entry('night', 'Night', 'root'), { id: 'night-id' }))
    expect((await listContactPointTypeOptions(em, container, parent)).items.map(({ label }) => label)).toEqual(['Overlay Desk', 'Overlay Night'])
    expect(localize).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'desk-id', value: 'desk', organizationId }),
      expect.objectContaining({ id: 'night-id', value: 'night', organizationId: 'root' }),
    ], { kind: PERSON_CONTACT_TYPE_DICTIONARY_KIND, locale: 'de', tenantId, container })
    expect(await resolveTypeEntries(em, container, { ...parent, tokens: ['desk'] }))
      .toEqual(new Map([['desk', { label: 'Overlay Desk', icon: null, color: null }]]))
    expect(localize).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'desk-id' })], expect.objectContaining({ locale: 'de' }))
    localize.mockClear()
    await assertContactPointType(em, container, { ...parent, token: 'desk' })
    expect(localize).not.toHaveBeenCalled()
  })

  it('validates writes against exact scoped entries or matching virtual defaults only on an empty chain', async () => {
    await assertContactPointType(em, container, { ...company, token: 'billing' })
    await expect(assertContactPointType(em, container, { ...parent, token: 'billing' })).rejects.toMatchObject(invalidType)
    stored(entry('home-office', 'Home office', 'root'))
    await assertContactPointType(em, container, { ...parent, token: 'home-office' })
    for (const token of ['work', 'HOME-OFFICE', 'removed']) {
      await expect(assertContactPointType(em, container, { ...parent, token })).rejects.toMatchObject(invalidType)
    }
  })
})
