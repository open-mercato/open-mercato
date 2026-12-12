import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { CacheStrategy } from '@open-mercato/cache'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../../../data/entities'
import { customerDictionaryEntryCreateSchema } from '../../../data/validators'
import { listContactPointTypeOptions } from '../../../lib/contactPoints/typeOptions'
import { GET, POST } from '../[kind]/route'
import { createDictionaryCacheKey, createDictionaryCacheTags } from '../cache'
import { mapDictionaryKind, resolveDictionaryRouteContext } from '../context'
import { GET as getKindSettings, PATCH as patchKindSetting } from '../kind-settings/route'

jest.mock('../context', () => ({ ...jest.requireActual('../context'), resolveDictionaryRouteContext: jest.fn() }))
jest.mock('../../../commands/settings', () => ({ loadCustomerSettings: jest.fn(async () => null) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const tenantId = randomUUID()
const organizationId = randomUUID()
const parentOrgId = randomUUID()
const rootOrgId = randomUUID()
const siblingOrgId = randomUUID()
const scope = { tenantId, organizationId }
const auth = { tenantId, orgId: organizationId, sub: randomUUID() }
const orm = { execute: jest.fn(), find: jest.fn(), findOne: jest.fn(), fork: jest.fn() }
const em = orm as unknown as EntityManager
const cache = { get: jest.fn(), set: jest.fn(), deleteByTags: jest.fn() }
const execute = jest.fn()
const resolveAncestorIds = jest.fn()
const container = createContainer().register({
  organizationHierarchyService: asValue({ resolveAncestorIds }),
  rbacService: asValue({ userHasAllFeatures: async () => true }),
  commandBus: asValue({ execute }),
})
const ctx = { auth, container, organizationScope: null, organizationIds: [organizationId], selectedOrganizationId: organizationId }
const url = 'http://localhost/api/customers/dictionaries/'
const getDictionary = (kind: string) => GET(new Request(url + kind + '?labels=base'), { params: { kind } })

function makeEntry(orgId: string, kind: string, value: string, label: string) {
  return { id: randomUUID(), tenantId, organizationId: orgId, kind, value, normalizedValue: value.toLowerCase(), label }
}

beforeEach(() => {
  jest.resetAllMocks()
  resolveAncestorIds.mockResolvedValue([rootOrgId, parentOrgId])
  orm.fork.mockReturnValue(em)
  jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
    ...scope, em, auth, ctx, container,
    readableOrganizationIds: [organizationId, siblingOrgId],
    translate: (key, fallback) => fallback ?? key,
    cache: cache as unknown as CacheStrategy,
  })
})

describe.each([
  ['person', 'person_contact_types', 'contact_points.person_type', 'work'],
  ['company', 'company_contact_types', 'contact_points.company_type', 'general'],
] as const)('%s contact type dictionary', (parentKind, routeKind, storedKind, defaultValue) => {
  it('resolves and caches the nearest entry for each value within the selected ancestor chain', async () => {
    const local = makeEntry(organizationId, storedKind, 'desk', 'Desk')
    const inherited = makeEntry(parentOrgId, storedKind, 'office', 'Office')
    orm.find.mockResolvedValue([
      makeEntry(rootOrgId, storedKind, 'office', 'Root office'),
      makeEntry(parentOrgId, storedKind, 'desk', 'Parent desk'),
      inherited, local,
    ])
    const response = await getDictionary(routeKind)
    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([
      expect.objectContaining({ id: local.id, isInherited: false }),
      expect.objectContaining({ id: inherited.id, isInherited: true }),
    ])
    const chain = [organizationId, parentOrgId, rootOrgId]
    expect(resolveAncestorIds).toHaveBeenCalledWith(scope)
    expect(orm.find).toHaveBeenCalledWith(CustomerDictionaryEntry, {
      tenantId, kind: storedKind, organizationId: { $in: chain },
    }, expect.any(Object))
    expect(cache.set).toHaveBeenCalledWith(
      createDictionaryCacheKey({ ...scope, mappedKind: storedKind, readableOrganizationIds: chain, sortMode: 'label_asc' }),
      expect.any(Object),
      expect.objectContaining({ tags: createDictionaryCacheTags({ tenantId, mappedKind: storedKind, organizationIds: chain }) }),
    )
    cache.get.mockResolvedValueOnce(cache.set.mock.calls[0][1])
    expect((await getDictionary(routeKind)).status).toBe(200)
    expect(orm.find).toHaveBeenCalledTimes(1)
  })

  it('returns an empty management list until an entry is stored', async () => {
    orm.find.mockResolvedValue([])
    const response = await getDictionary(routeKind)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ items: [] })
    expect(execute).not.toHaveBeenCalled()
  })

  it('posts the mapped kind and returns 201 when the requested default has been materialized', async () => {
    const row = makeEntry(organizationId, storedKind, defaultValue, 'Preferred')
    execute.mockResolvedValue({ result: { entryId: row.id, mode: 'created' } })
    orm.findOne.mockResolvedValue(row)
    const input = { ...scope, kind: storedKind, value: defaultValue, label: row.label }
    expect(customerDictionaryEntryCreateSchema.parse(input)).toMatchObject(input)
    expect(mapDictionaryKind(routeKind)).toEqual({ kind: routeKind, mappedKind: storedKind })
    const response = await POST(new Request(url + routeKind, {
      method: 'POST', body: JSON.stringify({ value: defaultValue, label: row.label }),
    }), { params: { kind: routeKind } })
    expect(execute).toHaveBeenCalledWith('customers.dictionaryEntries.create', { input: expect.objectContaining(input), ctx })
    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toMatchObject({ id: row.id, value: defaultValue, label: row.label })
  })

  it('keeps the stored kind setting writable and visible without changing type options', async () => {
    const setting = { kind: storedKind, visibleInTags: true, selectionMode: 'multi', sortOrder: 10 }
    const settingId = randomUUID()
    const savedSettings: (typeof setting & { id: string })[] = []
    orm.find.mockImplementation(async (entity: unknown) => entity === CustomerDictionaryKindSetting ? savedSettings : [])
    execute.mockImplementationOnce(async (_command, { input }) => {
      savedSettings.push({ id: settingId, ...input })
      return { result: { settingId, ...input } }
    })
    orm.execute.mockResolvedValue([{ ids: [], total: 0, hasEntries: false }])
    const before = await listContactPointTypeOptions(em, container, { ...scope, parentKind })
    expect(before.items).toContainEqual(expect.objectContaining({ value: defaultValue, isDefault: true }))
    const path = url + 'kind-settings'
    const response = await patchKindSetting(new Request(path, { method: 'PATCH', body: JSON.stringify(setting) }))
    expect(response.status).toBe(200)
    expect(execute).toHaveBeenCalledWith('customers.dictionaryKindSettings.upsert', { ctx, input: { ...scope, ...setting } })
    await expect((await getKindSettings(new Request(path))).json()).resolves.toMatchObject({ items: [{ id: settingId, ...setting }] })
    await expect(listContactPointTypeOptions(em, container, { ...scope, parentKind })).resolves.toEqual(before)
  })
})
