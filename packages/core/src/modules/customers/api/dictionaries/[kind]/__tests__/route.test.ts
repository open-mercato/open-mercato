const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const ancestorId = '99999999-9999-9999-9999-999999999999'
const siblingId = '88888888-8888-4888-8888-888888888888'
const resolveAncestorIdsMock = jest.fn(async (): Promise<string[] | null> => [ancestorId])
const userHasAllFeaturesMock = jest.fn<Promise<boolean>, [string, string[], { tenantId: string; organizationId: string | null }]>()
  .mockResolvedValue(true)

const em = {
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(),
}

const defaultContainer = {
  resolve: (key: string) => {
    if (key === 'organizationHierarchyService') return { resolveAncestorIds: resolveAncestorIdsMock }
    if (key === 'rbacService') return { userHasAllFeatures: userHasAllFeaturesMock }
    return undefined
  },
}

const defaultAuth = { sub: userId, tenantId, orgId: organizationId }

jest.mock('../../context', () => {
  const actual = jest.requireActual('../../context')
  return {
    ...actual,
    mapDictionaryKind: jest.fn((kind?: string) => actual.mapDictionaryKind(kind)),
    resolveDictionaryRouteContext: jest.fn(async () => ({
      auth: defaultAuth,
      translate: (_key: string, fallback?: string) => fallback ?? 'error',
      em,
      organizationId,
      tenantId,
      readableOrganizationIds: [organizationId, ancestorId, siblingId],
      cache: undefined,
      container: defaultContainer,
    })),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async (locale: string) => require(`../../../../i18n/${locale}.json`)),
  resolveTranslations: async () => ({
    locale: 'en',
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const mockOverlay = jest.fn(async (items: Record<string, unknown>[]) => items)

jest.mock('@open-mercato/shared/lib/localization/overlay-plugin', () => ({
  getTranslationOverlayPlugin: () => ({
    overlay: mockOverlay,
    resolveLocale: (req: Request) => new URL(req.url).searchParams.get('locale') ?? 'en',
  }),
}))

jest.mock('../../../../commands/settings', () => ({
  loadCustomerSettings: jest.fn(async () => null),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(),
}))

import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { GET, POST, metadata } from '../route'
import { CUSTOMER_DICTIONARY_READ_FEATURES, mapDictionaryKind, resolveDictionaryRouteContext } from '../../context'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../../../lib/dictionaries'
import { prepareDealTypeCacheInvalidation } from '../../../../lib/dealTypes'
import { CustomerDictionaryEntry } from '../../../../data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { createMemoryStrategy } from '@open-mercato/cache/strategies/memory'
import { randomUUID } from 'node:crypto'

describe('customer dictionary route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.find.mockReset()
    userHasAllFeaturesMock.mockResolvedValue(true)
  })

  it('returns local dictionary entries first while preserving inherited entries that are not overridden', async () => {
    em.find.mockResolvedValueOnce([
      {
        id: 'local-active',
        value: 'active',
        label: 'Active',
        color: '#3366ff',
        icon: 'circle',
        organizationId,
        normalizedValue: 'active',
      },
      {
        id: 'inherited-active',
        value: 'active',
        label: 'Active (parent)',
        color: '#94a3b8',
        icon: 'circle',
        organizationId: '99999999-9999-9999-9999-999999999999',
        normalizedValue: 'active',
      },
      {
        id: 'inherited-lead',
        value: 'lead',
        label: 'Lead',
        color: '#22c55e',
        icon: 'sparkles',
        organizationId: '99999999-9999-9999-9999-999999999999',
        normalizedValue: 'lead',
      },
    ])

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/statuses'),
      { params: { kind: 'statuses' } },
    )

    expect(response.status).toBe(200)
    expect(em.find).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        tenantId,
        kind: 'status',
        organizationId: {
          $in: [organizationId, ancestorId, siblingId],
        },
      }),
      expect.objectContaining({
        orderBy: { label: 'asc' },
      }),
    )

    const body = await response.json()
    expect(body.sortMode).toBe('label_asc')
    expect(body.items).toEqual([
      {
        id: 'local-active',
        value: 'active',
        label: 'Active',
        color: '#3366ff',
        icon: 'circle',
        organizationId,
        isInherited: false,
      },
      {
        id: 'inherited-lead',
        value: 'lead',
        label: 'Lead',
        color: '#22c55e',
        icon: 'sparkles',
        organizationId: '99999999-9999-9999-9999-999999999999',
        isInherited: true,
      },
    ])
  })

  it('passes organization overrides through to the dictionary context resolver', async () => {
    em.find.mockResolvedValueOnce([])

    await GET(
      new Request(`http://localhost/api/customers/dictionaries/statuses?organizationId=${organizationId}`),
      { params: { kind: 'statuses' } },
    )

    expect(resolveDictionaryRouteContext).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ selectedId: organizationId }),
    )
  })

  it('returns persisted behavior for activity types', async () => {
    const behavior = {
      schemaVersion: 1,
      baseKind: 'meeting',
      selectable: true,
      order: 10,
      fields: {
        endTime: true,
        allDay: true,
        recurrence: false,
        location: 'location',
        people: 'attendees',
        priority: false,
        resources: false,
      },
      customFieldsetIds: [],
    }
    jest.mocked(mapDictionaryKind).mockReturnValueOnce({
      kind: 'activity-types',
      mappedKind: 'activity_type',
    })
    em.find.mockResolvedValueOnce([{
      id: 'activity-meeting',
      value: 'meeting',
      normalizedValue: 'meeting',
      label: 'Meeting',
      organizationId,
      activityTypeBehavior: behavior,
    }])

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/activity-types'),
      { params: { kind: 'activity-types' } },
    )

    expect(response.status).toBe(200)
    expect(resolveAncestorIdsMock).toHaveBeenCalledWith({ tenantId, organizationId })
    expect(em.find).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
      tenantId, kind: 'activity_type', organizationId: { $in: [organizationId, ancestorId] },
    }), expect.any(Object))
    await expect(response.json()).resolves.toMatchObject({
      items: [expect.objectContaining({ value: 'meeting', behavior })],
    })
  })

  it('fails closed for activity types when the selected organization is missing', async () => {
    jest.mocked(mapDictionaryKind).mockReturnValueOnce({ kind: 'activity-types', mappedKind: 'activity_type' })
    resolveAncestorIdsMock.mockResolvedValueOnce(null)
    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/activity-types'),
      { params: { kind: 'activity-types' } },
    )
    expect(response.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('returns a stable error code when organization context is unavailable', async () => {
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValueOnce({
      auth: defaultAuth,
      translate: (_key: string, fallback?: string) => fallback ?? 'error',
      em,
      organizationId: null,
      tenantId,
      readableOrganizationIds: [],
      cache: undefined,
      container: defaultContainer,
    } as never)

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/statuses'),
      { params: { kind: 'statuses' } },
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'Organization context is required',
      code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE,
    })
  })

  it('does not seed/persist pipeline_stage entries for stages lacking one (read-only GET, #2735)', async () => {
    const stage = {
      id: '33333333-3333-4333-8333-333333333333',
      label: 'Legacy Stage Without Entry',
      organizationId,
      tenantId,
    }
    // First find loads dictionary entries (none); second loads pipeline stages.
    em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([stage])
    em.findOne.mockResolvedValue(null)
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({
      id: 'seeded-entry',
      normalizedValue: String((payload as { value?: string }).value ?? '').trim().toLowerCase(),
      ...payload,
    }))

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/pipeline-stages'),
      { params: { kind: 'pipeline-stages' } },
    )

    expect(response.status).toBe(200)

    // A GET must not have write side effects — a pipeline stage missing its
    // dictionary entry must NOT be auto-seeded inside the read handler (#2735).
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('requires only authentication in GET metadata while keeping settings.manage on POST', () => {
    expect(metadata.GET).toEqual({ requireAuth: true })
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['customers.settings.manage'] })
  })

  it.each([
    ['customers.deals.view', 'deal-statuses'],
    ['customers.deals.view', 'pipeline-stages'],
    ['customers.companies.view', 'statuses'],
    ['customers.companies.view', 'industries'],
    ['customers.people.view', 'statuses'],
    ['customers.settings.manage', 'deal-statuses'],
    ['customers.pipelines.view', 'pipeline-stages'],
    ['customers.activities.view', 'activity-types'],
    ['customers.interactions.view', 'interaction-statuses'],
    ['customers.roles.view', 'person-company-roles'],
    ['customers.roles.view', 'customer-role-types'],
  ])('allows %s to read %s dictionary entries', async (grantedFeature, kind) => {
    userHasAllFeaturesMock.mockImplementation(async (_actor: string, required: string[]) => required[0] === grantedFeature)
    em.find.mockResolvedValueOnce([])

    const response = await GET(
      new Request(`http://localhost/api/customers/dictionaries/${kind}`),
      { params: { kind } },
    )

    expect(response.status).toBe(200)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, [grantedFeature], { tenantId, organizationId })
  })

  it('denies callers without any matching dictionary read feature before querying the database', async () => {
    userHasAllFeaturesMock.mockResolvedValue(false)

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/deal-statuses'),
      { params: { kind: 'deal-statuses' } },
    )

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Forbidden',
      requiredFeatures: [...CUSTOMER_DICTIONARY_READ_FEATURES],
    })
    expect(em.find).not.toHaveBeenCalled()
  })

  it('denies kind-specific features on unrelated dictionary kinds', async () => {
    userHasAllFeaturesMock.mockImplementation(async (_actor: string, required: string[]) => required[0] === 'customers.pipelines.view')

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/statuses'),
      { params: { kind: 'statuses' } },
    )

    expect(response.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('fails closed with 403 before validating invalid kinds for unauthorized callers', async () => {
    userHasAllFeaturesMock.mockResolvedValue(false)

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/INVALID_KIND'),
      { params: { kind: 'INVALID_KIND' } },
    )

    expect(response.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when rbacService or actor subject is missing', async () => {
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValueOnce({
      auth: { tenantId, orgId: organizationId },
      translate: (_key: string, fallback?: string) => fallback ?? 'error',
      em,
      organizationId,
      tenantId,
      readableOrganizationIds: [organizationId],
      cache: undefined,
      container: { resolve: () => undefined },
    } as never)

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/deal-statuses'),
      { params: { kind: 'deal-statuses' } },
    )

    expect(response.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
  })
})


describe('localized customer dictionary reads', () => {
  const entries = [
    { id: '33333333-3333-4333-8333-333333333333', value: 'archived', label: 'Archived', organizationId, normalizedValue: 'archived' },
    { id: '44444444-4444-4444-8444-444444444444', value: 'inactive', label: 'Inactive', organizationId, normalizedValue: 'inactive' },
  ]

  beforeEach(() => {
    jest.clearAllMocks()
    userHasAllFeaturesMock.mockResolvedValue(true)
    em.find.mockReset()
    mockOverlay.mockImplementation(async (items) => items)
  })

  it('sorts the displayed translated labels while keeping stable values', async () => {
    em.find.mockResolvedValueOnce(entries)
    const response = await GET(new Request('http://localhost/api/customers/dictionaries/statuses?locale=pl'), { params: { kind: 'statuses' } })
    const body = await response.json()
    expect(body.items.map((item: { value: string; label: string }) => [item.value, item.label])).toEqual([
      ['inactive', 'Nieaktywny'], ['archived', 'Zarchiwizowany'],
    ])
    expect(entries[0].label).toBe('Archived')
  })

  it('caches base labels and re-applies translations on a cache hit', async () => {
    const stored = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => stored.get(key) ?? null),
      set: jest.fn(async (key: string, payload: unknown) => { stored.set(key, payload) }),
    }
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
      auth: defaultAuth,
      translate: (key: string, fallback?: string) => fallback ?? key,
      em, tenantId, organizationId, readableOrganizationIds: [organizationId], cache, container: defaultContainer,
    } as never)
    em.find.mockResolvedValue(entries)
    const req = new Request('http://localhost/api/customers/dictionaries/statuses?locale=pl')
    const first = await GET(req, { params: { kind: 'statuses' } })
    expect((await first.json()).items[0].label).toBe('Nieaktywny')
    expect(Array.from(stored.values())[0]).toMatchObject({ items: [{ label: 'Archived' }, { label: 'Inactive' }] })

    mockOverlay.mockImplementation(async (items) => items.map((item) => ({ ...item, label: `Custom ${item.label}` })))
    const second = await GET(req, { params: { kind: 'statuses' } })
    expect((await second.json()).items[0].label).toBe('Custom Nieaktywny')
    expect(em.find).toHaveBeenCalledTimes(1)

    const english = await GET(new Request('http://localhost/api/customers/dictionaries/statuses?locale=en'), { params: { kind: 'statuses' } })
    expect((await english.json()).items[0].label).toBe('Custom Archived')
    expect(em.find).toHaveBeenCalledTimes(1)
    expect(stored.size).toBe(1)
    expect(Array.from(stored.keys())[0]).not.toContain('locale')
  })
})

describe('base customer dictionary labels for management screens', () => {
  const entries = [
    { id: '55555555-5555-4555-8555-555555555555', value: 'active', label: 'Active', organizationId, normalizedValue: 'active' },
    { id: '66666666-6666-4666-8666-666666666666', value: 'vip', label: 'VIP', organizationId, normalizedValue: 'vip' },
  ]
  const labelsById = (items: Array<{ id: string; label: string }>) =>
    Object.fromEntries(items.map((item) => [item.id, item.label]))

  beforeEach(() => {
    jest.clearAllMocks()
    userHasAllFeaturesMock.mockResolvedValue(true)
    em.find.mockReset()
    mockOverlay.mockImplementation(async (items) => items.map((item) => ({ ...item, label: `Przetłumaczone ${item.label}` })))
  })

  it('returns stored labels under a non-English locale without applying seeded or explicit translations', async () => {
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
      auth: defaultAuth,
      translate: (key: string, fallback?: string) => fallback ?? key,
      em, tenantId, organizationId, readableOrganizationIds: [organizationId], cache: undefined, container: defaultContainer,
    } as never)
    em.find.mockResolvedValueOnce(entries)

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/statuses?locale=pl&labels=base'),
      { params: { kind: 'statuses' } },
    )

    expect(response.status).toBe(200)
    expect(labelsById((await response.json()).items)).toEqual({
      '55555555-5555-4555-8555-555555555555': 'Active',
      '66666666-6666-4666-8666-666666666666': 'VIP',
    })
    expect(mockOverlay).not.toHaveBeenCalled()
  })

  it('shares the cached base payload between localized and base reads', async () => {
    const stored = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => stored.get(key) ?? null),
      set: jest.fn(async (key: string, payload: unknown) => { stored.set(key, payload) }),
    }
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
      auth: defaultAuth,
      translate: (key: string, fallback?: string) => fallback ?? key,
      em, tenantId, organizationId, readableOrganizationIds: [organizationId], cache, container: defaultContainer,
    } as never)
    em.find.mockResolvedValue(entries)

    const localized = await GET(
      new Request('http://localhost/api/customers/dictionaries/statuses?locale=pl'),
      { params: { kind: 'statuses' } },
    )
    expect(labelsById((await localized.json()).items)['55555555-5555-4555-8555-555555555555']).toBe('Przetłumaczone Aktywny')

    const base = await GET(
      new Request('http://localhost/api/customers/dictionaries/statuses?locale=pl&labels=base'),
      { params: { kind: 'statuses' } },
    )
    expect(labelsById((await base.json()).items)).toEqual({
      '55555555-5555-4555-8555-555555555555': 'Active',
      '66666666-6666-4666-8666-666666666666': 'VIP',
    })
    expect(em.find).toHaveBeenCalledTimes(1)
    expect(stored.size).toBe(1)
  })

  it('rejects an unknown label projection', async () => {
    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/statuses?labels=raw'),
      { params: { kind: 'statuses' } },
    )
    expect(response.status).toBe(400)
    expect(em.find).not.toHaveBeenCalled()
  })
})

describe('deal type dictionary reads', () => {
  const rootId = '77777777-7777-4777-8777-777777777777'
  let cache: ReturnType<typeof createMemoryStrategy>

  function entry(organizationId: string, value: string, label: string) {
    return { id: randomUUID(), organizationId, value, normalizedValue: value.toLowerCase(), label }
  }

  function readDictionary(kind: string) {
    return GET(new Request(`http://localhost/api/customers/dictionaries/${kind}`), { params: { kind } })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    cache = createMemoryStrategy()
    em.find.mockReset()
    em.findOne.mockReset().mockResolvedValue({ ancestorIds: [rootId, ancestorId] })
    mockOverlay.mockImplementation(async (items) => items)
    userHasAllFeaturesMock.mockImplementation(async (_actor: string, required: string[]) => required[0] === 'customers.deals.view')
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
      auth: defaultAuth,
      translate: (key: string, fallback?: string) => fallback ?? key,
      em, tenantId, organizationId, readableOrganizationIds: [rootId, ancestorId, siblingId, organizationId],
      cache, container: defaultContainer,
    } as never)
  })

  it('resolves deal_types to the nearest entry for each normalized value on the selected chain', async () => {
    const entries = [
      entry(rootId, 'UPSOLD', 'Root override'),
      entry(rootId, 'Referred', 'Root referral'),
      entry(rootId, 'annual', 'Root only'),
      entry(ancestorId, 'upsold', 'Parent override'),
      entry(ancestorId, 'referred', 'Parent referral'),
      entry(organizationId, 'Upsold', 'Local override'),
      entry(siblingId, 'exclusive', 'Sibling only'),
    ]
    em.find.mockImplementation(async (_entity: unknown, where: { organizationId: { $in: string[] } }) =>
      entries.filter((fixture) => where.organizationId.$in.includes(fixture.organizationId)),
    )

    const response = await readDictionary('deal_types')

    expect(response.status).toBe(200)
    expect(em.findOne).toHaveBeenCalledWith(
      Organization, { id: organizationId, tenant: tenantId, deletedAt: null }, expect.anything(),
    )
    expect(em.find).toHaveBeenCalledWith(
      CustomerDictionaryEntry,
      { tenantId, kind: 'deal_type', organizationId: { $in: [organizationId, ancestorId, rootId] } },
      expect.anything(),
    )
    expect((await response.json()).items).toEqual([
      expect.objectContaining({ label: 'Local override', value: 'Upsold', isInherited: false }),
      expect.objectContaining({ label: 'Parent referral', value: 'referred', isInherited: true }),
      expect.objectContaining({ label: 'Root only', value: 'annual', isInherited: true }),
    ])
    expect(resolveAncestorIdsMock).not.toHaveBeenCalled()
    expect(mapDictionaryKind('deal-types')).toEqual({ kind: 'deal-types', mappedKind: 'deal-types' })
    expect(() => mapDictionaryKind('deal_type')).toThrow()
  })

  it('requires a concrete organization for deal types when all organizations are selected', async () => {
    userHasAllFeaturesMock.mockResolvedValue(true)
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
      auth: defaultAuth,
      translate: (key: string, fallback?: string) => fallback ?? key,
      em, tenantId, organizationId, allOrganizationsSelected: true,
      readableOrganizationIds: [organizationId], cache, container: defaultContainer,
    } as never)
    em.find.mockResolvedValue([entry(organizationId, 'home_only', 'Home only')])

    const dealTypes = await readDictionary('deal_types')

    expect(dealTypes.status).toBe(400)
    await expect(dealTypes.json()).resolves.toMatchObject({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()

    const statuses = await readDictionary('statuses')
    expect(statuses.status).toBe(200)
    expect((await statuses.json()).items.map(({ value }: { value: string }) => value)).toEqual(['home_only'])
  })

  it('rejects deal type writes when all organizations are selected before any guard or command runs', async () => {
    const resolve = jest.fn(defaultContainer.resolve)
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
      auth: defaultAuth,
      translate: (key: string, fallback?: string) => fallback ?? key,
      em, tenantId, organizationId, allOrganizationsSelected: true,
      readableOrganizationIds: [organizationId], cache, container: { resolve },
    } as never)

    const response = await POST(
      new Request('http://localhost/api/customers/dictionaries/deal_types', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: 'pilot', label: 'Pilot' }),
      }),
      { params: { kind: 'deal_types' } },
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('returns 403 before reading a cached vocabulary when the organization no longer resolves', async () => {
    em.find.mockResolvedValue([])
    expect((await readDictionary('deal_types')).status).toBe(200)
    const getCached = jest.spyOn(cache, 'get')
    em.find.mockClear()
    em.findOne.mockResolvedValueOnce(null)

    const forbidden = await readDictionary('deal_types')

    expect(forbidden.status).toBe(403)
    await expect(forbidden.json()).resolves.toEqual({ error: 'Organization not accessible' })
    expect(getCached).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
  })

  it('adds one chain lookup on cold and warm reads and evicts the child payload by its root tag', async () => {
    em.findOne.mockResolvedValue({ ancestorIds: [rootId] })
    em.find.mockResolvedValue([entry(rootId, 'custom', 'First label')])
    const writes = jest.spyOn(cache, 'set')
    const evictions = jest.spyOn(cache, 'deleteByTags')

    async function countReads(kind: string) {
      em.find.mockClear()
      em.findOne.mockClear()
      const response = await readDictionary(kind)
      expect(response.status).toBe(200)
      expect((await response.json()).items[0].label).toBe('First label')
      return { entries: em.find.mock.calls.length, organizations: em.findOne.mock.calls.length }
    }

    const baselineCold = await countReads('statuses')
    const baselineWarm = await countReads('statuses')
    expect(baselineCold).toEqual({ entries: 1, organizations: 0 })
    expect(baselineWarm).toEqual({ entries: 0, organizations: 0 })
    await expect(countReads('deal_types')).resolves.toEqual({
      entries: baselineCold.entries, organizations: baselineCold.organizations + 1,
    })
    await expect(countReads('deal_types')).resolves.toEqual({
      entries: baselineWarm.entries, organizations: baselineWarm.organizations + 1,
    })
    const rootTag = `customers:dictionaries:${tenantId}:deal_type:org:${rootId}`
    expect(writes).toHaveBeenLastCalledWith(expect.any(String), expect.anything(), expect.objectContaining({
      tags: expect.arrayContaining([rootTag, `customers:dictionaries:${tenantId}:deal_type:org:${organizationId}`]),
    }))

    await prepareDealTypeCacheInvalidation({ cache, tenantId, organizationId: rootId })()
    expect(evictions).toHaveBeenCalledWith([rootTag])
    em.find.mockResolvedValue([entry(rootId, 'custom', 'Edited at root')])
    const refreshed = await readDictionary('deal_types')
    expect((await refreshed.json()).items[0].label).toBe('Edited at root')
    expect(em.find).toHaveBeenCalledTimes(1)
    await expect(countReads('statuses')).resolves.toEqual(baselineWarm)
  })
})

describe('customer dictionary POST mutation guards', () => {
  const active = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', value: 'active', organizationId }
  const archived = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', value: 'archived', organizationId }
  const guards = jest.mocked(runRouteMutationGuards)
  const execute = jest.fn()
  const afterSuccess = jest.fn()
  const reload = jest.fn()
  const container = { resolve: (key: string) => key === 'commandBus' ? { execute } : defaultContainer.resolve(key) }

  function post(payload: Record<string, unknown>) {
    const request = new Request('http://localhost/api/customers/dictionaries/statuses', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValueOnce({
      auth: defaultAuth, tenantId, organizationId, container,
      translate: (key: string, fallback?: string) => fallback ?? key,
      em: { ...em, fork: () => em },
      ctx: { auth: defaultAuth, request, container, selectedOrganizationId: organizationId },
    } as never)
    return POST(request, { params: { kind: 'statuses' } })
  }

  function guardDenial() {
    const errorBody = { error: 'Dictionary entry is locked', code: 'record_locked' }
    return { ok: false as const, errorStatus: 423, errorBody, response: Response.json(errorBody, { status: 423 }) }
  }

  function rewriteOnNextPass(changes: Record<string, unknown>, runAfterSuccess = afterSuccess) {
    guards.mockImplementationOnce(async ({ input }) => ({
      ok: true, modifiedPayload: { ...input.mutationPayload, ...changes }, runAfterSuccess,
    }))
  }

  beforeEach(() => {
    execute.mockReset()
    reload.mockReset()
    afterSuccess.mockReset()
    guards.mockReset().mockResolvedValue({ ok: true, runAfterSuccess: afterSuccess })
    em.findOne.mockReset().mockImplementation(async (_entity: unknown, where: string | { id?: string; normalizedValue?: string }) => {
      if (typeof where === 'string') return reload(where)
      if (where.id) return reload(where.id)
      return [active, archived].find((entry) => entry.value === where.normalizedValue) ?? null
    })
  })

  it.each([
    { value: ' New ', createOnly: false, normalizedValue: 'new', operation: 'create', resourceId: null },
    { value: ' ACTIVE ', createOnly: false, normalizedValue: 'active', operation: 'update', resourceId: active.id },
    { value: ' Active ', createOnly: true, normalizedValue: 'active', operation: 'create', resourceId: active.id },
  ])('guards "$value" with createOnly=$createOnly as $operation before dispatch', async ({
    value, createOnly, normalizedValue, operation, resourceId,
  }) => {
    const blocked = guardDenial()
    guards.mockResolvedValueOnce(blocked)

    const response = await post({ value, createOnly })

    expect(em.findOne.mock.calls[0]?.[1]).toEqual({ tenantId, organizationId, kind: 'status', normalizedValue })
    expect(guards).toHaveBeenCalledTimes(1)
    expect(guards).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ userId, tenantId, organizationId }),
      legacyOperation: 'create',
      legacyValidationResourceId: '',
      input: expect.objectContaining({
        resourceKind: 'customers.dictionary_entry', resourceId, operation,
        mutationPayload: expect.objectContaining({ value: value.trim() }),
      }),
    }))
    expect(response).toBe(blocked.response)
    expect(execute).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(afterSuccess).not.toHaveBeenCalled()
  })

  it.each([
    { value: 'Archived', operation: 'update', resourceId: archived.id, savedId: archived.id, mode: 'updated', status: 200 },
    { value: 'New', operation: 'create', resourceId: null, savedId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', mode: 'created', status: 201 },
  ])('validates the rewritten $operation target, binds it to the command input, and runs its callback after reload', async ({
    value, operation, resourceId, savedId, mode, status,
  }) => {
    const order: string[] = []
    const finalAfterSuccess = jest.fn(async () => { order.push('afterSuccess') })
    rewriteOnNextPass({ value })
    rewriteOnNextPass({ label: ' Final label ' }, finalAfterSuccess)
    execute.mockImplementation(async () => {
      await Promise.resolve()
      order.push('command resolved')
      return { result: { entryId: savedId, mode } }
    })
    reload.mockImplementation(async () => {
      await Promise.resolve()
      order.push('entry reloaded')
      return { id: savedId, value, label: 'Final label', organizationId }
    })

    const response = await post({ value: 'Active', label: 'Original label', icon: 'circle' })

    expect(guards).toHaveBeenCalledTimes(2)
    expect(guards.mock.calls[0][0].input).toMatchObject({ resourceId: active.id, operation: 'update' })
    expect(guards.mock.calls[1][0].input).toMatchObject({
      resourceId, operation, mutationPayload: { value, label: 'Original label', icon: 'circle' },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith('customers.dictionaryEntries.create', expect.objectContaining({
      input: expect.objectContaining({
        tenantId,
        organizationId,
        kind: 'status',
        value,
        label: 'Final label',
        icon: 'circle',
        expectedOperation: operation,
        expectedEntryId: resourceId,
      }),
    }))
    expect(response.status).toBe(status)
    expect(reload).toHaveBeenCalledWith(savedId)
    await expect(response.json()).resolves.toMatchObject({ id: savedId, value, label: 'Final label' })
    expect(afterSuccess).not.toHaveBeenCalled()
    expect(finalAfterSuccess).toHaveBeenCalledWith(savedId)
    expect(order).toEqual(['command resolved', 'entry reloaded', 'afterSuccess'])
  })

  it('honors a denial when a rewrite changes only the operation on the same entry', async () => {
    const blocked = guardDenial()
    rewriteOnNextPass({ createOnly: true })
    guards.mockResolvedValueOnce(blocked)

    const response = await post({ value: active.value })

    expect(guards.mock.calls.map(([{ input }]) => [input.operation, input.resourceId])).toEqual([
      ['update', active.id], ['create', active.id],
    ])
    expect(response).toBe(blocked.response)
    expect(execute).not.toHaveBeenCalled()
    expect(afterSuccess).not.toHaveBeenCalled()
  })

  it('returns a conflict if the second guard selects another entry', async () => {
    rewriteOnNextPass({ value: archived.value })
    rewriteOnNextPass({ value: active.value })

    const response = await post({ value: active.value })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'customers.errors.dictionary_guard_target_changed' })
    expect(guards).toHaveBeenCalledTimes(2)
    expect(execute).not.toHaveBeenCalled()
    expect(afterSuccess).not.toHaveBeenCalled()
  })
})
