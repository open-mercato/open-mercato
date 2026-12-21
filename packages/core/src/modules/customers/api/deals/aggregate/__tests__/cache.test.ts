/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '11111111-1111-4111-8111-111111111112'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '22222222-2222-4222-8222-222222222223'
const thirdOrganizationId = '22222222-2222-4222-8222-222222222224'
const userId = '33333333-3333-4333-8333-333333333333'
const otherUserId = '33333333-3333-4333-8333-333333333334'
const pipelineId = '44444444-4444-4444-8444-444444444444'
const otherPipelineId = '44444444-4444-4444-8444-444444444445'
const ownerUserId = '55555555-5555-4555-8555-555555555555'
const otherOwnerUserId = '55555555-5555-4555-8555-555555555556'
const personId = '66666666-6666-4666-8666-666666666666'
const otherPersonId = '66666666-6666-4666-8666-666666666667'
const companyId = '77777777-7777-4777-8777-777777777777'
const otherCompanyId = '77777777-7777-4777-8777-777777777778'

const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const resolveDealsOrganizationIdsMock = jest.fn()
const resolveOptionalBaseCurrencyCodeMock = jest.fn()
const executeMock = jest.fn()
const getRatesMock = jest.fn()
const runWithCacheTenantMock = jest.fn((_tenantId: string | null, operation: () => unknown) => operation())
const findMatchingEntityIdsBySearchTokensAcrossSourcesMock = jest.fn()
const fetchStuckDealIdsMock = jest.fn()

const cache = {
  get: jest.fn(),
  set: jest.fn(),
}

const entityManager = {
  createQueryBuilder: jest.fn(),
  getConnection: () => ({ execute: executeMock }),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return entityManager
    if (name === 'rbacService') return { getGrantedFeatures: mockGetGrantedFeatures }
    if (name === 'cache') return cache
    if (name === 'exchangeRateService') return { getRates: getRatesMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => getAuthFromRequestMock(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => resolveOrganizationScopeForRequestMock(args)),
}))

jest.mock('../../../../lib/dealsOrganizationScope', () => ({
  resolveDealsOrganizationIds: jest.fn((args: unknown) => resolveDealsOrganizationIdsMock(args)),
}))

jest.mock('../../../../lib/optionalBaseCurrency', () => ({
  resolveOptionalBaseCurrencyCode: jest.fn((...args: unknown[]) => resolveOptionalBaseCurrencyCodeMock(...args)),
}))

jest.mock('../../../utils', () => ({
  findMatchingEntityIdsBySearchTokensAcrossSources: jest.fn((...args: unknown[]) => (
    findMatchingEntityIdsBySearchTokensAcrossSourcesMock(...args)
  )),
}))

jest.mock('../../../../lib/stuckDeals', () => ({
  fetchStuckDealIds: jest.fn((...args: unknown[]) => fetchStuckDealIdsMock(...args)),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: jest.fn((tenant: string | null, operation: () => unknown) => (
    runWithCacheTenantMock(tenant, operation)
  )),
}))

const originalEnvironment = { ...process.env }

const aggregateRows = [
  {
    stage_id: '88888888-8888-4888-8888-888888888888',
    currency: 'USD',
    total: '1250',
    count: '2',
    open_count: '1',
  },
]

const cachedResponse = {
  baseCurrencyCode: 'USD',
  perStage: [
    {
      stageId: '88888888-8888-4888-8888-888888888888',
      count: 2,
      openCount: 1,
      totalInBaseCurrency: 1250,
      totalInBaseCurrencyExact: '1250',
      byCurrency: [{ currency: 'USD', total: 1250, totalExact: '1250', count: 2 }],
      convertedAll: true,
      missingRateCurrencies: [],
    },
  ],
}

const loadRoute = async () => {
  jest.resetModules()
  return import('../route')
}

function makeScope(activeTenantId = tenantId, activeOrganizationId = organizationId) {
  return {
    selectedId: activeOrganizationId,
    filterIds: [activeOrganizationId],
    allowedIds: [activeOrganizationId],
    tenantId: activeTenantId,
  }
}

function makeAuth(activeTenantId = tenantId, activeUserId = userId) {
  return {
    sub: activeUserId,
    tenantId: activeTenantId,
    orgId: organizationId,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env = { ...originalEnvironment }
  getAuthFromRequestMock.mockResolvedValue(makeAuth())
  resolveOrganizationScopeForRequestMock.mockResolvedValue(makeScope())
  resolveDealsOrganizationIdsMock.mockResolvedValue([organizationId])
  resolveOptionalBaseCurrencyCodeMock.mockResolvedValue('USD')
  executeMock.mockResolvedValue(aggregateRows)
  getRatesMock.mockResolvedValue(new Map())
  cache.get.mockResolvedValue(null)
  cache.set.mockResolvedValue(undefined)
  findMatchingEntityIdsBySearchTokensAcrossSourcesMock.mockResolvedValue([])
  fetchStuckDealIdsMock.mockResolvedValue([])
})

afterAll(() => {
  process.env = originalEnvironment
})

describe('GET /api/customers/deals/aggregate caching', () => {
  it('does not resolve or touch the cache when the CRUD cache flag is off', async () => {
    delete process.env.ENABLE_CRUD_API_CACHE
    const { GET } = await loadRoute()

    const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))

    expect(response.status).toBe(200)
    expect(container.resolve).not.toHaveBeenCalledWith('cache')
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('stores a miss for 30 seconds with every contributing deal collection tag', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    resolveDealsOrganizationIdsMock.mockResolvedValue([
      otherOrganizationId,
      organizationId,
      otherOrganizationId,
    ])
    const { GET } = await loadRoute()

    const response = await GET(new Request(
      `http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=open&status=won`,
    ))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual(cachedResponse)
    expect(cache.get).toHaveBeenCalledTimes(1)
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect(resolveOptionalBaseCurrencyCodeMock).toHaveBeenCalledTimes(1)
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(runWithCacheTenantMock).toHaveBeenCalledTimes(2)
    expect(runWithCacheTenantMock).toHaveBeenNthCalledWith(1, tenantId, expect.any(Function))
    expect(runWithCacheTenantMock).toHaveBeenNthCalledWith(2, tenantId, expect.any(Function))

    const [key, value, options] = cache.set.mock.calls[0]
    expect(key).toMatch(/^customers:deal:aggregate:v1:[a-f0-9]{64}$/)
    expect(value).toEqual(cachedResponse)
    expect(options).toEqual({
      ttl: 30_000,
      tags: [
        `crud:customers.deal:tenant:${tenantId}:org:${organizationId}:collection`,
        `crud:customers.deal:tenant:${tenantId}:org:${otherOrganizationId}:collection`,
      ],
    })
  })

  it('returns a schema-valid hit before base-currency, SQL, and exchange-rate work', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockResolvedValue(cachedResponse)
    const { GET } = await loadRoute()

    const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(cachedResponse)
    expect(resolveOptionalBaseCurrencyCodeMock).not.toHaveBeenCalled()
    expect(executeMock).not.toHaveBeenCalled()
    expect(getRatesMock).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('treats a malformed cached value as a miss and overwrites it', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockResolvedValue({ baseCurrencyCode: 'USD', perStage: 'invalid' })
    const { GET } = await loadRoute()

    const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))

    expect(response.status).toBe(200)
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect(cache.set.mock.calls[0][1]).toEqual(cachedResponse)
  })

  it('fails open when cache reads or writes throw', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockRejectedValueOnce(new Error('cache read failed'))
    cache.set.mockRejectedValueOnce(new Error('cache write failed'))
    const { GET } = await loadRoute()

    const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(cachedResponse)
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(cache.set).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['empty search', 'search='],
    ['false isStuck', 'isStuck=false'],
  ])('bypasses cache reads and writes when %s is present', async (_label, query) => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${query}`))

    expect(response.status).toBe(200)
    expect(container.resolve).not.toHaveBeenCalledWith('cache')
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(executeMock).toHaveBeenCalledTimes(1)
  })

  it('normalizes organization and filter sets without changing the currency-scope organization', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    resolveDealsOrganizationIdsMock
      .mockResolvedValueOnce([organizationId, thirdOrganizationId, otherOrganizationId, thirdOrganizationId])
      .mockResolvedValueOnce([organizationId, otherOrganizationId, thirdOrganizationId])
    const { GET } = await loadRoute()
    const firstQuery = [
      `pipelineId=${pipelineId}`,
      'status=won',
      'status=open',
      'status=won',
      'dealType=renewal',
      'dealType=upsell',
      'dealType=renewal',
      `ownerUserId=${otherOwnerUserId}`,
      `ownerUserId=${ownerUserId}`,
      `personId=${otherPersonId}`,
      `personId=${personId}`,
      `companyId=${otherCompanyId}`,
      `companyId=${companyId}`,
    ].join('&')
    const secondQuery = [
      `pipelineId=${pipelineId}`,
      'status=open',
      'status=won',
      'dealType=upsell',
      'dealType=renewal',
      `ownerUserId=${ownerUserId}`,
      `ownerUserId=${otherOwnerUserId}`,
      `personId=${personId}`,
      `personId=${otherPersonId}`,
      `companyId=${companyId}`,
      `companyId=${otherCompanyId}`,
    ].join('&')

    await GET(new Request(`http://localhost/api/customers/deals/aggregate?${firstQuery}`))
    await GET(new Request(`http://localhost/api/customers/deals/aggregate?${secondQuery}`))

    expect(cache.set).toHaveBeenCalledTimes(2)
    expect(cache.set.mock.calls[0][0]).toBe(cache.set.mock.calls[1][0])
    expect(cache.set.mock.calls[0][2].tags).toEqual(cache.set.mock.calls[1][2].tags)
  })

  it('partitions every tenant, scope, and aggregate-filter input while omitting caller identity', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()

    const readKey = async (query = '', options?: {
      activeTenantId?: string
      activeUserId?: string
      organizationIds?: string[]
    }) => {
      const activeTenantId = options?.activeTenantId ?? tenantId
      getAuthFromRequestMock.mockResolvedValueOnce(makeAuth(activeTenantId, options?.activeUserId ?? userId))
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(makeScope(activeTenantId))
      resolveDealsOrganizationIdsMock.mockResolvedValueOnce(options?.organizationIds ?? [organizationId])
      await GET(new Request(`http://localhost/api/customers/deals/aggregate${query ? `?${query}` : ''}`))
      return cache.set.mock.calls.at(-1)?.[0] as string
    }

    const baselineKey = await readKey()
    const sameScopeOtherUserKey = await readKey('', { activeUserId: otherUserId })
    const variantKeys = [
      await readKey('', { activeTenantId: otherTenantId }),
      await readKey('', { organizationIds: [otherOrganizationId, organizationId] }),
      await readKey('', { organizationIds: [organizationId, otherOrganizationId] }),
      await readKey(`pipelineId=${otherPipelineId}`),
      await readKey('status=won'),
      await readKey('dealType=a,b'),
      await readKey('dealType=a&dealType=b'),
      await readKey('dealType=A&dealType=b'),
      await readKey('dealTypeEmpty=false'),
      await readKey('dealTypeEmpty=true'),
      await readKey(`ownerUserId=${otherOwnerUserId}`),
      await readKey(`personId=${otherPersonId}`),
      await readKey(`companyId=${otherCompanyId}`),
      await readKey('expectedCloseAtFrom=2026-01-01'),
      await readKey('expectedCloseAtTo=2026-12-31'),
      await readKey('isOverdue=true'),
    ]

    expect(sameScopeOtherUserKey).toBe(baselineKey)
    expect(new Set(variantKeys).size).toBe(variantKeys.length)
    expect(variantKeys).not.toContain(baselineKey)
  })
})

const mockBefore = jest.fn()
const mockGetGrantedFeatures = jest.fn()
const mockListRegistry = jest.fn((): unknown[] => [])
jest.mock('@open-mercato/shared/lib/crud/interceptor-registry', () => ({
  getApiInterceptorsForRoute: () => mockListRegistry(),
}))

describe('intercepted board totals (#10531)', () => {
  const request = () => new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=open`)
  beforeEach(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    mockGetGrantedFeatures.mockResolvedValue(['customers.*'])
    mockListRegistry.mockReturnValue([{ moduleId: 'customers', interceptor: {
      id: 'test-board', before: mockBefore, features: ['customers.deals.view'],
    } }])
    mockBefore.mockResolvedValue({ ok: true })
  })
  afterEach(() => { mockListRegistry.mockReturnValue([]) })

  it('uses two statements and one feature lookup for 100,000 matching deals without loading list pages', async () => {
    const stages = Array.from({ length: 100 }, (_, index) => ({
      pipeline_stage_id: index === 0 ? null : `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`,
    }))
    executeMock.mockResolvedValueOnce(stages).mockResolvedValueOnce([{ ...aggregateRows[0], count: '100000' }])
    const { GET } = await loadRoute()
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect((await response.json()).perStage[0].count).toBe(100000)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(mockGetGrantedFeatures).toHaveBeenCalledTimes(1)
    expect(mockBefore.mock.calls.map(([payload]) => payload.query.pipelineStageId))
      .toEqual(stages.map(stage => stage.pipeline_stage_id ?? '__unassigned'))
    expect(executeMock).toHaveBeenCalledTimes(2)
    expect(executeMock.mock.calls[1][0]).not.toContain('LIMIT')
    expect(entityManager.createQueryBuilder).not.toHaveBeenCalled()
  })

  it('combines stage-specific ID and owner restrictions inside one scoped SQL aggregate', async () => {
    const { GET } = await loadRoute()
    const { EntitySchema, MikroORM } = await import('@mikro-orm/core')
    const { PostgreSqlDriver } = await import('@mikro-orm/postgresql')
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver, dbName: 'test', connect: false,
      entities: [new EntitySchema({
        name: 'BoardDeal', tableName: 'customer_deals',
        properties: {
          id: { type: 'string', primary: true },
          tenantId: { type: 'string' },
          status: { type: 'string' },
          pipelineId: { type: 'string' },
          pipelineStageId: { type: 'string', nullable: true },
          ownerUserId: { type: 'string' },
          organizationId: { type: 'string' },
          deletedAt: { type: 'Date', nullable: true },
        },
      })],
    })
    try {
      entityManager.createQueryBuilder.mockImplementation((_entity, alias) => orm.em.createQueryBuilder('BoardDeal', alias))
      executeMock.mockResolvedValueOnce([{ pipeline_stage_id: ownerUserId }, { pipeline_stage_id: null }])
      mockBefore.mockImplementation(async ({ query }) => ({
        ok: true,
        query: query.pipelineStageId === '__unassigned'
          ? { ...query, ids: companyId, status: 'win' }
          : { ...query, ids: personId, ownerUserId },
      }))
      const response = await GET(request())
      expect(response.status).toBe(200)
      expect(mockBefore).toHaveBeenCalledTimes(2)
      expect(executeMock).toHaveBeenCalledTimes(2)
      const [sql, bindings] = executeMock.mock.calls[1]
      expect(sql).toContain('id IN (select "visible"."id"')
      expect(sql).toContain('"visible"."pipeline_stage_id" is null')
      expect(sql).toContain('"visible"."owner_user_id"')
      expect(bindings).toEqual(expect.arrayContaining([tenantId, organizationId, ownerUserId, personId, companyId, 'open', 'win']))
      expect(sql).not.toContain(personId)
    } finally {
      await orm.close(true)
    }
  })

  const testWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? it : it.skip
  testWithPostgres('aggregates a 100,000-deal board in two statements with scoped stage rewrites', async () => {
    const { GET } = await loadRoute()
    const { GenericContainer, Wait } = await import('testcontainers')
    const { randomUUID } = await import('node:crypto')
    const { MikroORM } = await import('@mikro-orm/core')
    const { PostgreSqlDriver } = await import('@mikro-orm/postgresql')
    const entities = await import('../../../../data/entities')
    const password = randomUUID()
    const postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    try {
      const orm = await MikroORM.init({
        driver: PostgreSqlDriver,
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'postgres',
        user: 'postgres',
        password,
        entities: Object.values(entities).filter(value => typeof value === 'function') as never[],
      })
      try {
        const em = orm.em.fork()
        const connection = em.getConnection()
        await connection.execute(`CREATE TABLE customer_deals (
          id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, deleted_at timestamp,
          pipeline_id uuid, pipeline_stage_id uuid, owner_user_id uuid, status text,
          value_amount numeric, value_currency text
        )`)
        await connection.execute(`INSERT INTO customer_deals
          SELECT gen_random_uuid(), ?::uuid, ?::uuid, null, ?::uuid,
            CASE WHEN n % 2 = 0 THEN ?::uuid END,
            CASE WHEN n % 4 = 0 THEN ?::uuid END,
            CASE WHEN n % 2 = 0 THEN 'open' ELSE 'win' END, 1, 'USD'
          FROM generate_series(1, 100000) AS n`, [tenantId, organizationId, pipelineId, ownerUserId, ownerUserId])
        await connection.execute(`INSERT INTO customer_deals
          SELECT gen_random_uuid(), ?::uuid, ?::uuid, null, ?::uuid, null, null, 'win', 1, 'USD'`,
          [otherTenantId, otherOrganizationId, pipelineId])
        entityManager.createQueryBuilder.mockImplementation((entity, alias) => em.createQueryBuilder(entity, alias))
        executeMock.mockImplementation((sql, bindings) => connection.execute(sql, bindings))
        mockBefore.mockImplementation(async ({ query }) => ({
          ok: true,
          query: query.pipelineStageId === '__unassigned'
            ? { ...query, status: 'win' }
            : { ...query, ownerUserId },
        }))
        const response = await GET(request())
        expect(response.status).toBe(200)
        expect((await response.json()).perStage).toEqual(expect.arrayContaining([
          expect.objectContaining({ stageId: ownerUserId, count: 25000 }),
          expect.objectContaining({ stageId: '__unassigned', count: 50000 }),
        ]))
        expect(executeMock).toHaveBeenCalledTimes(2)
        expect(mockBefore).toHaveBeenCalledTimes(2)
      } finally {
        await orm.close(true)
      }
    } finally {
      await postgres.stop()
    }
  }, 180_000)

  it('honors feature gates on the selected organization and refuses a stale selection', async () => {
    const { GET } = await loadRoute()
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ ...makeScope(), selectionRejected: true })
    expect((await GET(request())).status).toBe(422)
    expect(executeMock).not.toHaveBeenCalled()

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(makeScope(tenantId, otherOrganizationId))
    resolveDealsOrganizationIdsMock.mockResolvedValueOnce([otherOrganizationId])
    mockGetGrantedFeatures.mockResolvedValueOnce(['customers.people.view'])
    executeMock.mockResolvedValueOnce([{ pipeline_stage_id: null }])
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(mockGetGrantedFeatures).toHaveBeenCalledWith(userId, { tenantId, organizationId: otherOrganizationId })
    expect(mockBefore).not.toHaveBeenCalled()
  })

  it('propagates a list refusal even on an empty pipeline', async () => {
    executeMock.mockResolvedValueOnce([])
    mockBefore.mockResolvedValueOnce({ ok: false, statusCode: 403, message: 'denied' })
    const { GET } = await loadRoute()
    const response = await GET(request())
    expect(response.status).toBe(403)
    expect(executeMock).toHaveBeenCalledTimes(1)
  })
})
