/** @jest-environment node */

import { GET } from '../route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const firstOrganizationId = '22222222-2222-4222-8222-222222222222'
const secondOrganizationId = '33333333-3333-4333-8333-333333333333'
const userId = 'user-1'

const fixtures = [
  {
    id: '44444444-4444-4444-8444-444444444444',
    organizationId: firstOrganizationId,
    title: 'First Deal',
    person: { id: 'person-1', displayName: 'First Contact' },
    company: { id: 'company-1', displayName: 'First Company' },
  },
  {
    id: '55555555-5555-4555-8555-555555555555',
    organizationId: secondOrganizationId,
    title: 'Second Deal',
    person: { id: 'person-2', displayName: 'Second Contact' },
    company: { id: 'company-2', displayName: 'Second Company' },
  },
]

const mockQuery = jest.fn()
const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockCacheStore = new Map<string, unknown>()
const mockCache = {
  get: jest.fn(async (key: string) => mockCacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => {
    mockCacheStore.set(key, structuredClone(value))
  }),
}

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, run: () => Promise<unknown>) => run(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockGetAuthFromRequest(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockResolveOrganizationScope(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => {
      const services: Record<string, unknown> = {
        em: {},
        rbacService: {
          userHasAllFeatures: mockUserHasAllFeatures,
          // Association grants do not imply permission to read interactions.
          loadOrganizationAcls: async () => new Map([
            [firstOrganizationId, { features: ['customers.people.view'], isSuperAdmin: false }],
            [secondOrganizationId, { features: ['customers.companies.view'], isSuperAdmin: false }],
          ]),
        },
        queryEngine: { query: mockQuery },
        cache: mockCache,
      }
      return services[token]
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldDefinitionIndex: async () => new Map(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const listUrl = 'https://example.test/api/customers/deals'
const noAssociations = { people: [], personIds: [], companies: [], companyIds: [] }

describe('deal list association permissions', () => {
  const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE

  beforeAll(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
  })

  afterAll(() => {
    if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockCacheStore.clear()
    mockGetAuthFromRequest.mockResolvedValue({ sub: userId, tenantId, orgId: firstOrganizationId, roles: [] })
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId,
      selectedId: firstOrganizationId,
      filterIds: [firstOrganizationId, secondOrganizationId],
      allowedIds: [firstOrganizationId, secondOrganizationId],
    })
    mockQuery.mockResolvedValue({
      items: fixtures.map(({ id, organizationId, title }) => ({
        id,
        title,
        organization_id: organizationId,
        tenant_id: tenantId,
      })),
      total: fixtures.length,
    })
    mockUserHasAllFeatures.mockImplementation(async (
      _userId: string,
      features: string[],
      scope: { organizationId: string },
    ) => features.every((feature) => {
      if (feature === 'customers.people.view') return scope.organizationId === firstOrganizationId
      if (feature === 'customers.companies.view') return scope.organizationId === secondOrganizationId
      return false
    }))
    mockFindWithDecryption.mockImplementation(async (
      _entityManager: unknown,
      _entity: unknown,
      filter: { deal: { id: { $in: string[] }; tenantId: string; organizationId: string } },
      options: { populate: ['person' | 'company'] },
    ) => fixtures
      .filter((fixture) => filter.deal.id.$in.includes(fixture.id)
        && filter.deal.tenantId === tenantId
        && filter.deal.organizationId === fixture.organizationId)
      .map((fixture) => {
        const association = options.populate[0]
        return {
          deal: { id: fixture.id },
          [association]: {
            ...fixture[association],
            tenantId,
            organizationId: fixture.organizationId,
          },
        }
      }))
  })

  it('returns the original close date contradiction before querying or loading recency', async () => {
    const response = await GET(new Request(`${listUrl}?hasExpectedCloseAt=false&isOverdue=true`))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'undated_with_overdue' })
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
  })

  it('applies independent grants in each returned deal’s organization', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: userId, tenantId: '77777777-7777-4777-8777-777777777777', orgId: firstOrganizationId, roles: [],
    })
    const response = await GET(new Request(listUrl))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      total: 2,
      items: [
        {
          ...noAssociations,
          id: fixtures[0].id,
          people: [{ id: 'person-1', label: 'First Contact' }],
          personIds: ['person-1'],
        },
        {
          ...noAssociations,
          id: fixtures[1].id,
          companies: [{ id: 'company-2', label: 'Second Company' }],
          companyIds: ['company-2'],
        },
      ],
    })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      userId, ['customers.people.view'], { tenantId, organizationId: firstOrganizationId },
    )
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      userId, ['customers.companies.view'], { tenantId, organizationId: secondOrganizationId },
    )
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(2)
    for (const [fixture, kind] of [[fixtures[0], 'person'], [fixtures[1], 'company']] as const) {
      const scope = { tenantId, organizationId: fixture.organizationId }
      expect(mockFindWithDecryption).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { deal: { id: { $in: [fixture.id] }, ...scope }, [kind]: { ...scope, kind, deletedAt: null } },
        { populate: [kind] },
        scope,
      )
    }
  })

  it('preserves the primary link flag without relying on person order or querying each contact', async () => {
    mockUserHasAllFeatures.mockImplementation(async (_actor: string, [feature]: string[], scope: { organizationId: string }) =>
      feature === 'customers.people.view' && scope.organizationId === firstOrganizationId)
    const deal = { id: fixtures[0].id }
    mockFindWithDecryption.mockResolvedValueOnce([
      { deal, person: { id: 'secondary', displayName: 'Secondary' }, isPrimary: false },
      { deal, person: fixtures[0].person, isPrimary: true },
    ])
    const response = await GET(new Request(listUrl))
    expect(await response.json()).toMatchObject({
      items: [
        { id: deal.id, people: [
          { id: 'secondary', label: 'Secondary', isPrimary: false },
          { id: 'person-1', label: 'First Contact', isPrimary: true },
        ] },
        { id: fixtures[1].id, ...noAssociations },
      ],
    })
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('uses the API key subject for a delegated key’s scoped grants', async () => {
    const keyId = '66666666-6666-4666-8666-666666666666'
    const subject = `api_key:${keyId}`
    mockGetAuthFromRequest.mockResolvedValue({
      sub: subject, keyId, isApiKey: true, userId, tenantId, orgId: firstOrganizationId, roles: [],
    })
    mockUserHasAllFeatures.mockImplementation(async (
      actorId: string,
      features: string[],
      scope: { organizationId: string },
    ) => actorId === subject && features.includes('customers.people.view') && scope.organizationId === firstOrganizationId)

    const response = await GET(new Request(listUrl))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [
        { ...noAssociations, id: fixtures[0].id, people: [{ label: 'First Contact' }], personIds: ['person-1'] },
        { ...noAssociations, id: fixtures[1].id },
      ],
    })
  })

  it.each([null, secondOrganizationId])('leaves associations empty with mismatched or missing row scope %s', async (reportedOrganizationId) => {
    mockUserHasAllFeatures.mockImplementation(async (_actor: string, [feature]: string[]) => feature !== 'customers.interactions.view')
    mockQuery.mockResolvedValueOnce({
      items: [{
        id: fixtures[0].id,
        title: fixtures[0].title,
        organization_id: reportedOrganizationId,
        tenant_id: tenantId,
      }],
      total: 1,
    })

    const response = await GET(new Request(listUrl))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      total: 1,
      items: [{ id: fixtures[0].id, ...noAssociations }],
    })
  })

  it.each(['missing subject', 'missing tenant'])('clears preexisting association values with %s', async (condition) => {
    if (condition === 'missing subject') {
      mockGetAuthFromRequest.mockResolvedValue({ tenantId, orgId: firstOrganizationId, roles: [] })
    }
    mockQuery.mockResolvedValueOnce({
      items: [{
        id: fixtures[0].id,
        organization_id: firstOrganizationId,
        tenant_id: condition === 'missing tenant' ? null : tenantId,
        people: [fixtures[0].person],
        personIds: [fixtures[0].person.id],
        companies: [fixtures[0].company],
        companyIds: [fixtures[0].company.id],
      }],
      total: 1,
    })

    const response = await GET(new Request(listUrl))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ items: [{ id: fixtures[0].id, ...noAssociations }] })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it.each(['view', 'full'])('applies the same association grants to the %s CSV export', async (exportScope) => {
    const response = await GET(new Request(`${listUrl}?format=csv&exportScope=${exportScope}`))

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/csv')
    const csv = await response.text()
    expect(csv).toContain('First Deal')
    expect(csv).toContain('Second Deal')
    expect(csv).toContain('First Contact')
    expect(csv).toContain('Second Company')
    expect(csv).not.toContain('Second Contact')
    expect(csv).not.toContain('First Company')
    expect(csv).not.toContain('person-2')
    expect(csv).not.toContain('company-1')
  })

  it.each([
    { cf_id: fixtures[1].id, cf_organization_id: secondOrganizationId },
    { cf_tenant_id: '77777777-7777-4777-8777-777777777777' },
  ])('keeps full export association lookups inside the request scope when custom fields shadow it', async (customFields) => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId, selectedId: firstOrganizationId, filterIds: [firstOrganizationId], allowedIds: null,
    })
    mockUserHasAllFeatures.mockImplementation(async (_actor: string, [feature]: string[]) => feature !== 'customers.interactions.view')
    mockQuery.mockResolvedValueOnce({
      items: [{
        id: fixtures[0].id, title: fixtures[0].title, tenant_id: tenantId,
        organization_id: firstOrganizationId, ...customFields,
      }],
      total: 1,
    })

    const response = await GET(new Request(`${listUrl}?format=csv&exportScope=full`))
    expect(response.status).toBe(200)
    const csv = await response.text()
    expect(csv).toContain('First Deal')
    expect(csv).not.toContain('Second Contact')
    expect(csv).not.toContain('Second Company')
    expect(csv).toContain('First Contact')
    expect(csv).toContain('First Company')
    const scope = { tenantId, organizationId: firstOrganizationId }
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(2)
    for (const kind of ['person', 'company']) {
      expect(mockFindWithDecryption).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { deal: { id: { $in: [fixtures[0].id] }, ...scope }, [kind]: { ...scope, kind, deletedAt: null } },
        { populate: [kind] },
        scope,
      )
    }
  })

  it.each([
    { organization_id: secondOrganizationId, cf_organization_id: firstOrganizationId },
    { tenant_id: '77777777-7777-4777-8777-777777777777', cf_tenant_id: tenantId },
  ])('does not let custom fields authorize a deal outside the export scope', async (scopeFields) => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId, selectedId: firstOrganizationId, filterIds: [firstOrganizationId], allowedIds: null,
    })
    mockUserHasAllFeatures.mockImplementation(async (_actor: string, [feature]: string[]) => feature !== 'customers.interactions.view')
    mockQuery.mockResolvedValueOnce({
      items: [{
        id: fixtures[1].id, tenant_id: tenantId, organization_id: firstOrganizationId, ...scopeFields,
      }],
      total: 1,
    })

    const response = await GET(new Request(`${listUrl}?format=csv&exportScope=full`))
    expect(response.status).toBe(200)
    expect(await response.text()).not.toContain('Second Contact')
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('clears the cached failure status when association loading recovers', async () => {
    mockFindWithDecryption.mockRejectedValueOnce(new Error('internal lookup details'))
    const degradedResponse = await GET(new Request(listUrl))
    expect(degradedResponse.headers.get('x-om-cache')).toBe('miss')
    expect((await degradedResponse.json()).items[0]).toMatchObject({
      ...noAssociations,
      _associations: { ok: false, reason: 'unavailable' },
    })

    const recoveredResponse = await GET(new Request(listUrl))
    expect(recoveredResponse.headers.get('x-om-cache')).toBe('hit')
    const { items } = await recoveredResponse.json()
    expect(items[0]).toMatchObject({ people: [{ label: 'First Contact' }] })
    expect(items[0]).not.toHaveProperty('_associations')
  })

  it.each(['permissions change', 'association loading fails'])(
    'clears cached association values when %s',
    async (condition) => {
      mockUserHasAllFeatures.mockImplementation(async (_actor: string, [feature]: string[]) => feature !== 'customers.interactions.view')
      const warmResponse = await GET(new Request(listUrl))
      expect(warmResponse.status).toBe(200)
      expect(warmResponse.headers.get('x-om-cache')).toBe('miss')
      expect((await warmResponse.json()).items[0]).toMatchObject({
        people: [{ label: 'First Contact' }],
        companies: [{ label: 'First Company' }],
      })

      if (condition === 'permissions change') {
        mockUserHasAllFeatures.mockResolvedValue(false)
      } else {
        mockFindWithDecryption.mockRejectedValue(new Error('Association loading failed'))
      }

      const cachedResponse = await GET(new Request(listUrl))

      expect(cachedResponse.status).toBe(200)
      expect(cachedResponse.headers.get('x-om-cache')).toBe('hit')
      expect(await cachedResponse.json()).toMatchObject({
        total: 2,
        items: fixtures.map(({ id }) => ({ id, ...noAssociations })),
      })
      expect(mockQuery).toHaveBeenCalledTimes(1)
    },
  )
})
