/** @jest-environment node */

// Regression coverage for issue #3663: the people detail route must add a gated
// get-then-set cache that (a) is inert when ENABLE_CRUD_API_CACHE is off,
// (b) keys on tenant/org/personId + effective RBAC scope and stores the payload
// tagged with the reused customers.* collection tags, and (c) serves a hit
// without running the expensive decryption sweeps.

const mockGetAuthFromRequest = jest.fn()
const mockGetGrantedFeatures = jest.fn(async () => ['customers.*', 'example.*'])
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveCustomerInteractionFeatureFlags = jest.fn()
const mockLoadCustomFieldValues = jest.fn()
const mockResolvePersonCustomFieldRouting = jest.fn()
const mockMergePersonCustomFieldValues = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockLoadPersonCompanyLinks = jest.fn()
const mockSummarizePersonCompanies = jest.fn()
const mockUserHasAllFeatures = jest.fn()

const mockLoadLastContactedAt = jest.fn(async () => new Map<string, string | null>())
jest.mock('../../../../lib/interactionRecency', () => ({
  ...jest.requireActual('../../../../lib/interactionRecency'),
  loadLastContactedAt: mockLoadLastContactedAt,
}))

const mockEm = {
  getMetadata: () => ({ getByClassName: () => undefined }),
  findOne: jest.fn(),
  find: jest.fn(),
  count: jest.fn(),
  createQueryBuilder: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
  })),
}

const cache = {
  get: jest.fn(),
  set: jest.fn(),
} as { get: jest.Mock; set: jest.Mock }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'cache') return cache
    if (token === 'rbacService') return { getGrantedFeatures: mockGetGrantedFeatures, userHasAllFeatures: mockUserHasAllFeatures }
    if (token === 'queryEngine') return { query: jest.fn(async () => ({ items: [] })) }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: jest.fn(() => true),
}))

jest.mock('../../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn((...args: unknown[]) => mockResolveCustomerInteractionFeatureFlags(...args)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn((args: unknown) => mockLoadCustomFieldValues(args)),
}))

jest.mock('../../../../lib/customFieldRouting', () => ({
  resolvePersonCustomFieldRouting: jest.fn((...args: unknown[]) => mockResolvePersonCustomFieldRouting(...args)),
  mergePersonCustomFieldValues: jest.fn((...args: unknown[]) => mockMergePersonCustomFieldValues(...args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('../../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async () => []),
}))

jest.mock('../../../../lib/personCompanies', () => ({
  loadPersonCompanyLinks: jest.fn((...args: unknown[]) => mockLoadPersonCompanyLinks(...args)),
  summarizePersonCompanies: (...args: unknown[]) => mockSummarizePersonCompanies(...args),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_entity: 'customer_entity',
      customer_person_profile: 'customer_person_profile',
    },
  },
}), { virtual: true })

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const USER_ID = 'user-1'
const PERSON_ID = '2408107d-0000-4000-8000-000000000010'

function buildPerson() {
  const createdAt = new Date('2026-04-10T08:00:00.000Z')
  return {
    id: PERSON_ID,
    kind: 'person',
    deletedAt: null,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    displayName: 'Ada Lovelace',
    description: null,
    ownerUserId: null,
    primaryEmail: null,
    primaryPhone: null,
    status: null,
    lifecycleStage: null,
    source: null,
    temperature: null,
    renewalQuarter: null,
    nextInteractionAt: null,
    nextInteractionName: null,
    nextInteractionRefId: null,
    nextInteractionIcon: null,
    nextInteractionColor: null,
    isActive: true,
    createdAt,
    updatedAt: createdAt,
  }
}

const ORIGINAL_ENV = { ...process.env }

const makeRequest = (search = '') =>
  new Request(`http://localhost/api/customers/people/${PERSON_ID}${search}`)

const loadRoute = async () => {
  jest.resetModules()
  return import('../route')
}

describe('GET /api/customers/people/[id] — caching (issue #3663)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV }

    mockEm.count.mockResolvedValue(0)
    mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ filterIds: [ORG_ID], selectedId: ORG_ID, tenantId: TENANT_ID })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockResolvePersonCustomFieldRouting.mockResolvedValue(new Map())
    mockMergePersonCustomFieldValues.mockReturnValue({})
    mockLoadPersonCompanyLinks.mockResolvedValue([])
    mockSummarizePersonCompanies.mockReturnValue([])
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockFindOneWithDecryption.mockResolvedValueOnce(buildPerson()).mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
  })

  afterAll(() => {
    process.env = ORIGINAL_ENV
  })

  it('computes the current last contact on both a cache miss and a hit without storing it', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()
    const first = '2026-04-10T09:00:00.000Z'
    const second = '2026-04-12T10:00:00.000Z'
    mockLoadLastContactedAt.mockClear()
      .mockResolvedValueOnce(new Map([[PERSON_ID, first]]))
      .mockResolvedValueOnce(new Map([[PERSON_ID, second]]))
    cache.get.mockResolvedValueOnce(null)
    const miss = await GET(makeRequest(), { params: { id: PERSON_ID } })
    expect((await miss.json()).person.lastContactedAt).toBe(first)
    const [key, stored] = cache.set.mock.calls[0]
    expect(JSON.stringify(stored)).not.toContain('lastContactedAt')

    mockFindOneWithDecryption.mockResolvedValueOnce(buildPerson())
    cache.get.mockResolvedValueOnce(stored)
    const hit = await GET(makeRequest(), { params: { id: PERSON_ID } })
    expect((await hit.json()).person.lastContactedAt).toBe(second)
    expect(cache.get).toHaveBeenLastCalledWith(key)
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect(mockLoadLastContactedAt).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(stored)).not.toContain('lastContactedAt')
  })

  it('does not touch the cache when the crud cache flag is off', async () => {
    delete process.env.ENABLE_CRUD_API_CACHE
    const { GET } = await loadRoute()

    const res = await GET(makeRequest(), { params: { id: PERSON_ID } })

    expect(res.status).toBe(200)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).toHaveBeenCalled()
  })

  it('runs get-then-set with the scoped key and reused collection tags on a miss', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockResolvedValue(null)
    const { GET } = await loadRoute()

    const res = await GET(makeRequest('?include=comments'), { params: { id: PERSON_ID } })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { person: { id: string } }
    expect(body.person.id).toBe(PERSON_ID)

    expect(cache.get).toHaveBeenCalledTimes(1)
    expect(cache.set).toHaveBeenCalledTimes(1)

    const [getKey] = cache.get.mock.calls[0]
    expect(getKey).toBe(
      `customers:person-detail:v2:${PERSON_ID}:tenant=${TENANT_ID}:org=${ORG_ID}:caller=${USER_ID}:selOrg=${ORG_ID}:scope=${ORG_ID}:mode=legacy:include=comments:view=activities,deals,interactions,people:companies=true`,
    )

    const [setKey, setValue, setOpts] = cache.set.mock.calls[0]
    expect(setKey).toBe(getKey)
    expect((setValue as { person: { id: string } }).person.id).toBe(PERSON_ID)
    expect(setOpts.ttl).toBe(60_000)
    // Canonicalized resource tags (camelCase ids are split + lowercased the same
    // way invalidateCrudCache does) so write/undo/redo invalidation actually
    // matches these set tags (#3663).
    expect(setOpts.tags).toEqual([
      `crud:customers.person:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
      `crud:customers.address:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
      `crud:customers.tag.assignment:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
      `crud:customers.label.assignment:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
      `crud:customers.person.company.link:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
      `crud:customers.interaction:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
      `crud:customers.activity:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
      `crud:customers.deal:tenant:${TENANT_ID}:org:${ORG_ID}:collection`,
    ])
  })

  it('keys the cache by the effective RBAC caller so visibility never leaks', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockResolvedValue(null)
    mockGetAuthFromRequest.mockReset()
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'api_key:abc', tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true })
    const { GET } = await loadRoute()

    await GET(makeRequest(), { params: { id: PERSON_ID } })

    const [setKey] = cache.set.mock.calls[0]
    expect(setKey).toContain('caller=api_key:abc')
    expect(setKey).toContain('include=none')
  })

  it.each([false, true])('skips restricted related reads when unified interactions are %s', async (unified) => {
    mockGetGrantedFeatures.mockResolvedValueOnce(['customers.people.view'])
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified })
    mockFindOneWithDecryption.mockReset().mockResolvedValueOnce({
      ...buildPerson(),
      nextInteractionAt: new Date('2026-01-01T00:00:00Z'),
      nextInteractionName: 'Scheduled follow-up',
      nextInteractionRefId: 'follow-up',
    }).mockResolvedValue(null)
    mockEm.count.mockResolvedValue(7)
    const { GET } = await loadRoute()

    const response = await GET(makeRequest('?include=addresses,notes,activities,interactions,tasks,deals'), {
      params: { id: PERSON_ID },
    })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      person: { id: PERSON_ID, nextInteractionAt: null, nextInteractionName: null, nextInteractionRefId: null },
      addresses: [], comments: [], activities: [], interactions: [], todos: [], deals: [],
      counts: { addresses: 0, comments: 0, activities: 0, interactions: 0, todos: 0, deals: 0 },
    })
    expect(body).not.toHaveProperty('plannedActivitiesPreview')
    expect(mockEm.count).not.toHaveBeenCalled()
    const relatedEntities = [
      'CustomerAddress', 'CustomerComment', 'CustomerActivity', 'CustomerInteraction',
      'CustomerTodoLink', 'CustomerDealCompanyLink', 'CustomerDealPersonLink',
    ]
    const loadedEntities = mockFindWithDecryption.mock.calls.map(([, entity]) => entity.name)
    expect(loadedEntities.filter((entity) => relatedEntities.includes(entity))).toEqual([])
  })

  it('does not reuse cached summaries after related-record permissions are revoked', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const stored = new Map<string, unknown>()
    cache.get.mockImplementation(async (key: string) => stored.get(key))
    cache.set.mockImplementation(async (key: string, payload: unknown) => stored.set(key, payload))
    mockFindOneWithDecryption.mockReset().mockResolvedValueOnce(buildPerson()).mockResolvedValue(null)
    const { GET } = await loadRoute()

    const authorized = await GET(makeRequest(), { params: { id: PERSON_ID } })
    expect(authorized.status).toBe(200)
    expect(await authorized.json()).toHaveProperty('plannedActivitiesPreview')

    mockGetGrantedFeatures.mockResolvedValueOnce(['customers.people.view'])
    mockFindOneWithDecryption.mockResolvedValueOnce(buildPerson())
    mockEm.count.mockClear()

    const restricted = await GET(makeRequest(), { params: { id: PERSON_ID } })
    expect(restricted.status).toBe(200)
    const body = await restricted.json()
    expect(body).not.toHaveProperty('plannedActivitiesPreview')
    expect(body.counts).toMatchObject({
      activities: 0, addresses: 0, comments: 0, deals: 0, interactions: 0, todos: 0,
    })
    expect(mockEm.count).not.toHaveBeenCalled()
    expect(cache.get.mock.calls[0][0]).not.toBe(cache.get.mock.calls[1][0])
  })

  it('serves a cache hit without running the decryption sweeps', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const cachedPayload = { interactionMode: 'legacy', person: { id: PERSON_ID, displayName: 'Cached' } }
    cache.get.mockResolvedValue(cachedPayload)
    const { GET } = await loadRoute()

    const res = await GET(makeRequest('?include=comments'), { params: { id: PERSON_ID } })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual(cachedPayload)
    expect(cache.set).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(mockLoadCustomFieldValues).not.toHaveBeenCalled()
    expect(mockEm.count).not.toHaveBeenCalled()
  })

  it('does not serve cached company data after company view access is revoked', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const stored = new Map<string, unknown>()
    cache.get.mockImplementation(async (key: string) => stored.get(key))
    cache.set.mockImplementation(async (key: string, value: unknown) => { stored.set(key, value) })
    const companyId = '2408107d-0000-4000-8000-000000000011'
    const profile = { id: 'profile-1', company: { id: companyId }, updatedAt: new Date() }
    const person = buildPerson()
    mockFindOneWithDecryption.mockReset()
    mockFindOneWithDecryption.mockImplementation(async (_em, entity: { name: string }) => {
      if (entity.name === 'CustomerEntity') return person
      if (entity.name === 'CustomerPersonProfile') return profile
      return null
    })
    mockSummarizePersonCompanies.mockReturnValue([{ companyId, displayName: 'Linked company', isPrimary: true }])
    const { GET } = await loadRoute()

    const allowed = await GET(makeRequest(), { params: { id: PERSON_ID } })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({
      canViewCompanies: true,
      company: { id: companyId },
      companies: [{ id: companyId }],
      profile: { companyEntityId: companyId },
      counts: { companies: 1 },
      isPrimary: true,
    })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['customers.companies.view'], {
      tenantId: TENANT_ID, organizationId: ORG_ID,
    })

    mockLoadPersonCompanyLinks.mockClear()
    mockUserHasAllFeatures.mockResolvedValue(false)
    const denied = await GET(makeRequest(), { params: { id: PERSON_ID } })
    expect(denied.status).toBe(200)
    expect(await denied.json()).toMatchObject({
      canViewCompanies: false,
      company: null,
      companies: [],
      profile: { companyEntityId: null },
      counts: { companies: 0 },
      isPrimary: false,
    })
    expect(mockLoadPersonCompanyLinks).not.toHaveBeenCalled()
    expect(cache.get.mock.calls[0][0]).not.toBe(cache.get.mock.calls[1][0])
  })
})
