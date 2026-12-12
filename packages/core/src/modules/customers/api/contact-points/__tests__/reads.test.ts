import { randomUUID } from 'node:crypto'
import { IsolationLevel, RawQueryFragment } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { CustomerContactPoint, CustomerDictionaryEntry, CustomerEntity } from '../../../data/entities'
import { resolveTypeEntries } from '../../../lib/contactPoints/typeOptions'
import { GET as listPoints } from '../route'
import { GET as listTypeOptions } from '../type-options/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveFeatureCheckContext: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', translate: (key: string, fallback?: string) => fallback ?? key }),
  loadDictionary: async () => ({}),
}))
jest.mock('../../../lib/contactPoints/typeOptions', () => {
  const actual = jest.requireActual<typeof import('../../../lib/contactPoints/typeOptions')>('../../../lib/contactPoints/typeOptions')
  return { ...actual, resolveTypeEntries: jest.fn(actual.resolveTypeEntries) }
})

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const selectedId = randomUUID()
const ancestorId = randomUUID()
const filterIds = [selectedId, scope.organizationId]
const parentId = randomUUID()
const timestamp = new Date('2026-10-22T11:00:00Z')
const encrypted = 'AAAAAAAAAAAAAAAA:QQ==:AAAAAAAAAAAAAAAAAAAAAA==:v1'
const root = 'http://localhost/api/customers/contact-points'

function request(params: Record<string, string> = {}, options = false) {
  return new Request(root + (options ? '/type-options' : '') + '?' + new URLSearchParams({ entityId: parentId, ...params }))
}

function setup(kind: 'person' | 'company' = 'person') {
  const parent = Object.assign(new CustomerEntity(), {
    ...scope, id: parentId, kind, updatedAt: timestamp, primaryEmail: null, primaryPhone: null, deletedAt: null,
  }) as CustomerEntity
  const snapshot = { findOne: jest.fn(), find: jest.fn(), count: jest.fn(), flush: jest.fn(), persist: jest.fn() }
  const transactional = jest.fn(async (work: (em: EntityManager) => Promise<unknown>) => work(snapshot as unknown as EntityManager))
  const requestEm = { transactional, execute: jest.fn().mockResolvedValue([{ ids: [], total: 0, hasEntries: false }]), findOne: jest.fn(), find: jest.fn(), persist: jest.fn(), flush: jest.fn() }
  const resolveAncestorIds = jest.fn(async () => [ancestorId])
  const container = createContainer().register({
    em: asValue({ fork: () => requestEm }),
    rbacService: asValue({ userHasAllFeatures: async () => true, userHasAllFeaturesWithEntityManager: async () => true }),
    organizationHierarchyService: asValue({ resolveAncestorIds }),
  })
  jest.mocked(createRequestContainer).mockResolvedValue(container)
  jest.mocked(getAuthFromRequest).mockResolvedValue({ orgId: selectedId, tenantId: scope.tenantId, sub: randomUUID() })
  jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
    organizationId: selectedId, scope: { tenantId: scope.tenantId, selectedId, filterIds, allowedIds: filterIds }, allowedOrganizationIds: filterIds,
  })
  snapshot.findOne.mockImplementation(async (entity: unknown) => entity === CustomerEntity ? parent : null)
  snapshot.find.mockResolvedValue([])
  snapshot.count.mockResolvedValue(0)
  requestEm.findOne.mockResolvedValue(parent)
  requestEm.find.mockResolvedValue([])
  return { parent, snapshot, requestEm, transactional, container, resolveAncestorIds }
}

function point(parent: CustomerEntity, kind: 'email' | 'phone', value: string, type: string | null, isPrimary = false) {
  return Object.assign(new CustomerContactPoint(), {
    ...scope, id: randomUUID(), entity: parent, kind, type, value, normalizedValue: value.toLowerCase(), isPrimary,
    createdAt: timestamp, updatedAt: timestamp, deletedAt: null, deliverySource: 'private provenance',
  })
}

function dictionary(value: string, label: string, organizationId = scope.organizationId) {
  return Object.assign(new CustomerDictionaryEntry(), {
    id: randomUUID(), tenantId: scope.tenantId, organizationId, value, normalizedValue: value.toLowerCase(), label,
  })
}

beforeEach(() => jest.clearAllMocks())

describe('GET contact-points', () => {
  it.each([false, true])('hides a denied parent before contact or dictionary reads (options %s)', async (options) => {
    const { container, snapshot, requestEm } = setup()
    const decide = jest.fn(async () => ({ kind: 'deny' }))
    container.register('accessScopeQueryHook', asValue({
      governs: (entityId: string) => entityId === 'customers:customer_entity', decide,
    }))
    const response = await (options ? listTypeOptions : listPoints)(request({}, options))
    expect(response.status).toBe(404)
    expect(decide).toHaveBeenCalledWith('customers:customer_entity', expect.objectContaining({ tenantId: scope.tenantId }))
    expect((options ? requestEm : snapshot).findOne).toHaveBeenCalledTimes(1)
    expect(snapshot.count).not.toHaveBeenCalled()
    expect(requestEm.execute).not.toHaveBeenCalled()
  })

  it('applies the same row restriction to the count and the page without replacing parent scope', async () => {
    const { container, snapshot } = setup()
    Object.assign(snapshot, {
      getMetadata: () => ({ find: () => ({ properties: { kind: { name: 'kind', fieldNames: ['kind'] } } }) }),
    })
    container.register('accessScopeQueryHook', asValue({
      governs: (entityId: string) => entityId === 'customers:customer_contact_point',
      decide: async () => ({ kind: 'terms', terms: [{ op: 'eq', column: 'kind', value: 'email' }], fingerprint: 'email-only' }),
    }))
    expect((await listPoints(request({ kind: 'phone' }))).status).toBe(200)
    const where = { $and: [{ ...scope, entity: parentId, deletedAt: null, kind: 'phone' }, { kind: 'email' }] }
    expect(snapshot.count).toHaveBeenCalledWith(CustomerContactPoint, where)
    expect(snapshot.find).toHaveBeenCalledWith(CustomerContactPoint, where, expect.objectContaining({ limit: 20 }))
  })

  it('does not disclose counts or primary values when the child provider denies access', async () => {
    const { container, snapshot } = setup()
    container.register('accessScopeQueryHook', asValue({
      governs: (entityId: string) => entityId === 'customers:customer_contact_point',
      decide: async () => ({ kind: 'deny' }),
    }))
    expect((await listPoints(request())).status).toBe(404)
    expect(snapshot.count).not.toHaveBeenCalled()
    expect(snapshot.find).not.toHaveBeenCalled()
  })

  it.each([
    ['customers:customer_entity', 'primaryEmail'], ['customers:customer_contact_point', 'value'],
  ])('prevents a projected %s field from leaking through its mirror or normalized form', async (entity, field) => {
    const { container, snapshot, parent } = setup()
    const email = 'sensitive@example.test'
    parent.primaryEmail = email
    snapshot.find.mockResolvedValue([point(parent, 'email', email, null)])
    container.register('accessScopeFieldHook', asValue({
      governs: (entityId: string) => entityId === entity,
      validateQuery: async () => undefined,
      projectRows: async (_entity: string, _subject: unknown, rows: object[]) => rows.map(row => ({ ...row, [field]: '***' })),
    }))
    const response = await listPoints(request())
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain(email)
  })

  it('reads one repeatable snapshot and labels both the page and the off-page effective primary', async () => {
    const { parent, snapshot, transactional, requestEm, container } = setup()
    const email = point(parent, 'email', 'primary@example.org', 'office', true)
    const phone = point(parent, 'phone', '+12025550123', 'mobile', true)
    parent.primaryEmail = email.value
    parent.primaryPhone = '+12025550999'
    snapshot.findOne.mockImplementation(async (entity: unknown, where: { kind: string }) =>
      entity === CustomerEntity ? parent : where.kind === 'email' ? email : phone)
    snapshot.count.mockResolvedValue(2)
    snapshot.find.mockImplementation(async (entity: unknown) => entity === CustomerContactPoint
      ? [phone] : [dictionary('office', 'Main office'), dictionary('mobile', 'Mobile')])

    const response = await listPoints(request({ page: '2', pageSize: '1' }))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      total: 2, page: 2, pageSize: 1, totalPages: 2, entityUpdatedAt: timestamp.toISOString(),
      reconciliation: { email: 'reconciled', phone: 'required' },
      primaries: {
        email: { pending: false, id: email.id, isPrimary: true, typeEntry: { label: 'Main office' } },
        phone: { pending: true, id: null, value: parent.primaryPhone, kind: 'phone' },
      },
      items: [{ id: phone.id, isPrimary: false, typeEntry: { label: 'Mobile' } }],
    })
    expect(body.primaries.phone).toEqual({ pending: true, id: null, value: parent.primaryPhone, kind: 'phone' })
    expect(body.items[0]).not.toHaveProperty('deliverySource')
    expect(transactional).toHaveBeenCalledTimes(1)
    expect(transactional).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true })
    expect(requestEm.findOne).not.toHaveBeenCalled()
    expect(requestEm.find).not.toHaveBeenCalled()
    expect(snapshot.findOne).toHaveBeenCalledTimes(4)
    expect(snapshot.findOne.mock.calls.filter(([entity]) => entity === CustomerEntity)).toHaveLength(2)
    const base = { ...scope, entity: parent.id, deletedAt: null }
    for (const kind of ['email', 'phone']) {
      expect(snapshot.findOne).toHaveBeenCalledWith(CustomerContactPoint, { ...base, kind, isPrimary: true }, { exclude: ['deliverySource'] })
    }
    expect(snapshot.count.mock.calls).toEqual([[CustomerContactPoint, base]])
    expect(snapshot.find).toHaveBeenCalledTimes(3)
    const [entity, where, pageQuery] = snapshot.find.mock.calls[0]
    expect(entity).toBe(CustomerContactPoint)
    expect(where).toEqual(base)
    expect(pageQuery).toMatchObject({ limit: 1, offset: 1, exclude: ['deliverySource'] })
    const [priority, ...tieBreakers] = pageQuery.orderBy
    const [expression] = Reflect.ownKeys(priority)
    expect(priority[expression]).toBe('desc')
    expect(RawQueryFragment.getKnownFragment(expression)).toMatchObject({
      sql: expect.stringMatching(/is_primary.*kind.*any\(.*\?/i), params: [['email']],
    })
    expect(tieBreakers).toEqual([{ createdAt: 'asc' }, { id: 'asc' }])
    expect(resolveTypeEntries).toHaveBeenCalledTimes(1)
    expect(resolveTypeEntries).toHaveBeenCalledWith(snapshot, container, {
      ...scope, parentKind: 'person', tokens: new Set(['office', 'mobile']),
    })
    expect(snapshot.flush).not.toHaveBeenCalled()
    expect(snapshot.persist).not.toHaveBeenCalled()
  })

  it('looks up only the type tokens that rows and the effective primary actually carry', async () => {
    const { parent, snapshot, container } = setup()
    const untypedPrimary = point(parent, 'email', 'primary@example.org', null, true)
    const untyped = point(parent, 'phone', '+12025550123', null)
    const typed = point(parent, 'phone', '+12025550124', 'mobile')
    parent.primaryEmail = untypedPrimary.value
    snapshot.findOne.mockImplementation(async (entity: unknown, where: { kind: string }) =>
      entity === CustomerEntity ? parent : where.kind === 'email' ? untypedPrimary : null)
    snapshot.count.mockResolvedValue(3)
    snapshot.find.mockImplementation(async (entity: unknown) => entity === CustomerContactPoint
      ? [untypedPrimary, untyped, typed] : [dictionary('mobile', 'Mobile')])

    const response = await listPoints(request())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(resolveTypeEntries).toHaveBeenCalledWith(snapshot, container, { ...scope, parentKind: 'person', tokens: new Set(['mobile']) })
    expect(body.primaries.email).toMatchObject({ pending: false, id: untypedPrimary.id, typeEntry: null })
    expect(body.items.map((item: { typeEntry: unknown }) => item.typeEntry)).toEqual([null, null, expect.objectContaining({ label: 'Mobile' })])
  })

  it('combines both filters with the scoped parent in count and page queries', async () => {
    const { snapshot, parent } = setup('company')
    const foreign = point(Object.assign(new CustomerEntity(), { id: randomUUID() }), 'email', 'other@example.org', 'main')
    const match = (where: { id: string; entity: string; kind: string }) =>
      [foreign].filter((row) => row.id === where.id && row.entity.id === where.entity && row.kind === where.kind)
    snapshot.count.mockImplementation(async (_entity, where) => match(where).length)
    snapshot.find.mockImplementation(async (_entity, where) => match(where))
    const response = await listPoints(request({ id: foreign.id, kind: 'email' }))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ items: [], total: 0, page: 1, pageSize: 20, primaries: { email: null, phone: null } })
    const filters = { ...scope, deletedAt: null, entity: parent.id, id: foreign.id, kind: 'email' }
    expect(snapshot.count.mock.calls).toEqual([[CustomerContactPoint, filters]])
    expect(snapshot.find).toHaveBeenCalledWith(CustomerContactPoint, filters, expect.objectContaining({ limit: 20, offset: 0 }))
  })

  it.each(['value', 'normalizedValue'] as const)('rejects unreadable returned %s while another kind’s secondary stays isolated', async (field) => {
    const { parent, snapshot } = setup()
    const corrupt = point(parent, 'phone', '+12025550123', 'other')
    corrupt[field] = encrypted
    snapshot.find.mockImplementation(async (_entity, where: { kind: string }) => where.kind === 'phone' ? [corrupt] : [])
    snapshot.count.mockImplementation(async (_entity, where: { kind: string }) => where.kind === 'phone' ? 1 : 0)
    const healthy = await listPoints(request({ kind: 'email' }))
    expect(healthy.status).toBe(200)
    await expect(healthy.json()).resolves.toMatchObject({ items: [], reconciliation: { email: 'reconciled', phone: 'reconciled' } })
    const failed = await listPoints(request({ kind: 'phone' }))
    expect(failed.status).toBe(500)
    await expect(failed.json()).resolves.toEqual({ error: 'customers.contactPoints.errors.unreadable', code: 'CONTACT_POINT_UNREADABLE' })
  })

  it('returns the encryption service status, body and retry header on key unavailability', async () => {
    const { snapshot } = setup()
    const unavailable = new EncryptionUnavailableError({ retryAfterSeconds: 30 })
    snapshot.find.mockRejectedValue(unavailable)
    const response = await listPoints(request())
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    await expect(response.json()).resolves.toEqual(unavailable.body)
  })
})

describe.each([
  ['person', 'contact_points.person_type', ['mobile', 'private', 'work']],
  ['company', 'contact_points.company_type', ['billing', 'general', 'switchboard']],
] as const)('GET contact-points/type-options for %s', (kind, storedKind, defaults) => {
  it('returns virtual defaults from an empty chain without writing entries', async () => {
    const { requestEm, resolveAncestorIds } = setup(kind)
    const response = await listTypeOptions(request({}, true))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: defaults.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1), icon: null, color: null, isDefault: true })),
      total: 3, page: 1, pageSize: 50,
    })
    expect(requestEm.execute).toHaveBeenCalledWith(expect.stringContaining('customer_dictionary_entries'), expect.arrayContaining([
      scope.tenantId, [scope.organizationId, ancestorId], storedKind,
    ]))
    expect(requestEm.find).not.toHaveBeenCalled()
    expect(resolveAncestorIds).toHaveBeenCalledWith(scope)
    expect(requestEm.flush).not.toHaveBeenCalled()
    expect(requestEm.persist).not.toHaveBeenCalled()
  })

  it('pages and searches label and token after nearest-organization deduplication', async () => {
    const { requestEm } = setup(kind)
    const row = dictionary('after-hours', 'Emergency office', ancestorId)
    requestEm.execute.mockResolvedValue([{ ids: [row.id], total: 2, hasEntries: true }])
    requestEm.find.mockResolvedValue([row])
    const response = await listTypeOptions(request({ q: 'OFFICE', page: '2', pageSize: '1' }, true))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [{ value: 'after-hours', label: 'Emergency office', icon: null, color: null, isDefault: false }],
      total: 2, page: 2, pageSize: 1,
    })
  })
})
