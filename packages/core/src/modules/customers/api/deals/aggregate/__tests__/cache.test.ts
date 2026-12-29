/** @jest-environment node */

import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'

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
const queryMock = jest.fn()
const loadCustomFieldDefinitionIndexMock = jest.fn()

const cache = {
  get: jest.fn(),
  set: jest.fn(),
}

const entityManager = {
  getConnection: () => ({ execute: executeMock }),
  getMetadata: () => ({
    find: (entity: { name: string }) => entity.name === 'CustomerDeal'
      ? { properties: { deletedAt: { fieldNames: ['deleted_at'] } } }
      : undefined,
  }),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'moduleConfigService') return undefined
    if (name === 'em') return entityManager
    if (name === 'queryEngine') return { query: queryMock }
    if (name === 'cache') return cache
    if (name === 'exchangeRateService') return { getRates: getRatesMock }
    if (name === 'accessScopeQueryHook' || name === 'accessScopeFieldHook') return undefined
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => getAuthFromRequestMock(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldDefinitionIndex: (args: unknown) => loadCustomFieldDefinitionIndexMock(args),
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
  ...jest.requireActual('../../../utils'),
  findMatchingEntityIdsBySearchTokensAcrossSources: jest.fn((...args: unknown[]) => (
    findMatchingEntityIdsBySearchTokensAcrossSourcesMock(...args)
  )),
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

function makeScope(activeTenantId = tenantId, activeOrganizationId = organizationId, visibleOrganizations = [activeOrganizationId]) {
  return {
    selectedId: activeOrganizationId,
    filterIds: visibleOrganizations,
    allowedIds: visibleOrganizations,
    tenantId: activeTenantId,
  }
}

function aggregateFilterRequest(field: string, value: string) {
  const params = new URLSearchParams(serializeTree(makeRuleTree({ field, operator: 'is', value })))
  return new Request(`http://localhost/api/customers/deals/aggregate?${params}`)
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
  executeMock.mockImplementation(async (sql: string) => sql.includes('SELECT DISTINCT status FROM customer_deals') ? [] : aggregateRows)
  getRatesMock.mockResolvedValue(new Map())
  cache.get.mockResolvedValue(null)
  cache.set.mockResolvedValue(undefined)
  findMatchingEntityIdsBySearchTokensAcrossSourcesMock.mockResolvedValue([])
  queryMock.mockResolvedValue({ items: [] })
  loadCustomFieldDefinitionIndexMock.mockResolvedValue(new Map())
})

afterAll(() => {
  process.env = originalEnvironment
})

describe('GET /api/customers/deals/aggregate caching', () => {
  it('applies an advanced deal type rule with a literal comma to the aggregate', async () => {
    const { GET } = await loadRoute()

    const response = await GET(aggregateFilterRequest('deal_type', 'Renewal, legacy'))

    expect(response.status).toBe(200)
    expect(queryMock).toHaveBeenCalledWith('customers:customer_deal', expect.objectContaining({
      filters: { deal_type: { $in: ['Renewal, legacy'] } },
    }))
  })

  it('composes a v2 tree with flat criteria and bypasses the legacy cache', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockResolvedValue(cachedResponse)
    const visibleOrganizations = [organizationId, otherOrganizationId]
    resolveOrganizationScopeForRequestMock.mockResolvedValue(makeScope(otherTenantId, organizationId, visibleOrganizations))
    resolveDealsOrganizationIdsMock.mockResolvedValue(visibleOrganizations)
    const dealId = '99999999-9999-4999-8999-999999999999'
    queryMock.mockResolvedValue({ items: [{ id: dealId }] })
    const params = new URLSearchParams({
      pipelineId,
      ...serializeTree(makeRuleTree({ field: 'status', operator: 'is', value: 'won' })),
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${params}`))

    expect(response.status).toBe(200)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(loadCustomFieldDefinitionIndexMock).not.toHaveBeenCalled()
    expect(queryMock).toHaveBeenCalledWith('customers:customer_deal', expect.objectContaining({
      tenantId: otherTenantId,
      organizationIds: [organizationId, otherOrganizationId],
      filters: { $and: [{ pipeline_id: { $eq: pipelineId } }, { status: { $in: ['win', 'won'] } }] },
    }))
    expect(executeMock).toHaveBeenCalledWith(
      expect.stringContaining('customer_deals.tenant_id = ? AND customer_deals.organization_id IN (?,?) AND customer_deals.deleted_at IS NULL AND customer_deals.id = ANY(?::uuid[])'),
      [otherTenantId, organizationId, otherOrganizationId, `{${dealId}}`],
    )
  })

  it('passes the scoped registration and custom-field predicate to the deal query engine', async () => {
    const key = 'market_segment'
    const visibleOrganizations = [organizationId, otherOrganizationId]
    resolveOrganizationScopeForRequestMock.mockResolvedValue(makeScope(otherTenantId, organizationId, visibleOrganizations))
    resolveDealsOrganizationIdsMock.mockResolvedValue(visibleOrganizations)
    loadCustomFieldDefinitionIndexMock.mockResolvedValue(new Map([[key, [{ key }]]]))
    const { GET } = await loadRoute()

    const tree = makeRuleTree({ field: `cf:${key}`, operator: 'is', value: 'retail' })
    tree.root.children.push({ type: 'rule', id: 'status', field: 'STATUS', operator: 'is', value: 'won' })
    const params = new URLSearchParams(serializeTree(tree))
    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${params}`))

    expect(response.status).toBe(200)
    expect(loadCustomFieldDefinitionIndexMock).toHaveBeenCalledTimes(1)
    expect(loadCustomFieldDefinitionIndexMock).toHaveBeenCalledWith(expect.objectContaining({
      entityIds: 'customers:customer_deal',
      tenantId: otherTenantId,
      organizationIds: visibleOrganizations,
    }))
    expect(queryMock).toHaveBeenCalledWith('customers:customer_deal', expect.objectContaining({
      authorizedCustomFields: { 'customers:customer_deal': [key] },
      filters: { $and: [{ [`cf:${key}`]: { $eq: 'retail' } }, { status: { $in: ['win', 'won'] } }] },
    }))
  })

  it('denies organization-specific custom fields when the list scope is all organizations', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId, selectedId: null, filterIds: null, allowedIds: null,
    })
    resolveDealsOrganizationIdsMock.mockResolvedValue([organizationId, otherOrganizationId])
    const key = 'organization_segment'
    loadCustomFieldDefinitionIndexMock.mockImplementation(({ organizationIds }: { organizationIds: string[] }) => (
      organizationIds.includes(organizationId) ? new Map([[key, [{ key }]]]) : new Map()
    ))
    const { GET } = await loadRoute()

    const response = await GET(aggregateFilterRequest(`cf:${key}`, 'retail'))

    expect(response.status).toBe(400)
    expect(loadCustomFieldDefinitionIndexMock).toHaveBeenCalledWith(expect.objectContaining({ organizationIds: [] }))
    expect(queryMock).not.toHaveBeenCalled()
  })

  it.each(['cf:unregistered', 'cf:deleted_at'])('returns 400 before looking up deals for %s', async (field) => {
    loadCustomFieldDefinitionIndexMock.mockResolvedValue(new Map([['deleted_at', [{ key: 'deleted_at' }]]]))
    const { GET } = await loadRoute()

    const response = await GET(aggregateFilterRequest(field, 'example'))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(expect.objectContaining({ error: expect.any(String) }))
    expect(queryMock).not.toHaveBeenCalled()
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('keeps explicit false cache-compatible and bypasses the cache for active attention', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockResolvedValue(cachedResponse)
    const { GET } = await loadRoute()
    const url = 'http://localhost/api/customers/deals/aggregate'

    const inactive = await GET(new Request(`${url}?needsAttention=false`))
    expect(await inactive.json()).toEqual(cachedResponse)
    expect(queryMock).not.toHaveBeenCalled()

    executeMock.mockResolvedValue([])
    const active = await GET(new Request(`${url}?needsAttention=true&isStuck=true&isOverdue=true`))
    expect(await active.json()).toEqual({ baseCurrencyCode: 'USD', perStage: [] })
    expect(cache.get).toHaveBeenCalledTimes(1)
    expect(cache.set).not.toHaveBeenCalled()
    expect(loadCustomFieldDefinitionIndexMock).not.toHaveBeenCalled()
    expect(executeMock).toHaveBeenLastCalledWith(
      expect.stringContaining('id = ANY(?::uuid[])'),
      [tenantId, organizationId, '{}'],
    )
  })
  it.each(['', `&pipelineId=${pipelineId}`])(
    'filters the aggregate to stuck deals from the first resolved organization%s',
    async (pipelineFilter) => {
      resolveDealsOrganizationIdsMock.mockResolvedValue([otherOrganizationId, organizationId])
      const { GET } = await loadRoute()
      const response = await GET(new Request(
        `http://localhost/api/customers/deals/aggregate?isStuck=true${pipelineFilter}`,
      ))

      expect(response.status).toBe(200)
      expect(executeMock).toHaveBeenCalledTimes(1)
      const [sql, values] = executeMock.mock.calls[0]
      expect(sql).toContain('MAX(transitioned_at)')
      expect(sql).toContain('customer_deals.organization_id = ?')
      expect(sql).toContain('GROUP BY pipeline_stage_id')
      expect(values).toEqual([
        ...(pipelineFilter ? [] : [tenantId, otherOrganizationId]),
        tenantId, otherOrganizationId, organizationId,
        ...(pipelineFilter ? [pipelineId] : []),
        otherOrganizationId, expect.any(String),
      ])
    },
  )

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
      await readKey('closedAtFrom=2026-03-31T23:59:59Z'),
      await readKey('closedAtTo=2026-03-31T23:59:59Z'),
      await readKey('isOverdue=true'),
    ]

    expect(sameScopeOtherUserKey).toBe(baselineKey)
    expect(new Set(variantKeys).size).toBe(variantKeys.length)
    expect(variantKeys).not.toContain(baselineKey)
  })

  it('ignores stray or empty filter[...] query params so they neither bypass cache nor scan deals', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    cache.get.mockResolvedValue(cachedResponse)
    const { GET } = await loadRoute()

    for (const query of ['filter[x]=1', 'filter[v]=2&filter[root][combinator]=and']) {
      const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?${query}`))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(cachedResponse)
    }

    expect(queryMock).not.toHaveBeenCalled()
    expect(executeMock).not.toHaveBeenCalled()
    expect(cache.get).toHaveBeenCalledTimes(2)
  })

  it('uses keyset pagination (page 1 + id > lastId) and returns 422 when matched deal IDs exceed the cap', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    }))
    const page2 = [
      { id: '00000000-0000-4000-8000-000000001001' },
      { id: '00000000-0000-4000-8000-000000001002' },
    ]
    queryMock
      .mockResolvedValueOnce({ items: page1 })
      .mockResolvedValueOnce({ items: page2 })
    const { GET } = await loadRoute()

    const response = await GET(aggregateFilterRequest('status', 'won'))
    expect(response.status).toBe(200)
    expect(queryMock).toHaveBeenCalledTimes(2)
    expect(queryMock).toHaveBeenNthCalledWith(1, 'customers:customer_deal', expect.objectContaining({
      page: { page: 1, pageSize: 1000 },
      sort: [{ field: 'id', dir: 'asc' }],
      filters: { status: { $in: ['win', 'won'] } },
    }))
    expect(queryMock).toHaveBeenNthCalledWith(2, 'customers:customer_deal', expect.objectContaining({
      page: { page: 1, pageSize: 1000 },
      sort: [{ field: 'id', dir: 'asc' }],
      filters: {
        $and: [
          { status: { $in: ['win', 'won'] } },
          { id: { $gt: page1[999].id } },
        ],
      },
    }))

    queryMock.mockReset()
    let callIndex = 0
    queryMock.mockImplementation(async () => {
      const start = callIndex * 1000
      callIndex += 1
      return {
        items: Array.from({ length: 1000 }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(start + i + 1).padStart(12, '0')}`,
        })),
      }
    })
    executeMock.mockClear()

    const tooBroad = await GET(aggregateFilterRequest('status', 'won'))
    expect(tooBroad.status).toBe(422)
    expect(await tooBroad.json()).toEqual(expect.objectContaining({
      code: 'deal_aggregate_filter_too_broad',
    }))
    expect(queryMock).toHaveBeenCalledTimes(21)
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(executeMock).toHaveBeenCalledWith(expect.stringContaining('SELECT DISTINCT status FROM customer_deals'), expect.any(Array))
  })
})
