/** @jest-environment node */

import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { registerExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const otherUserId = '33333333-3333-4333-8333-333333333334'
const pipelineId = '44444444-4444-4444-8444-444444444444'
const stageOneId = '66666666-6666-4666-8666-666666666661'
const stageTwoId = '66666666-6666-4666-8666-666666666662'
const personOneId = '77777777-7777-4777-8777-777777777771'
const personTwoId = '77777777-7777-4777-8777-777777777772'
const dealOneId = '88888888-8888-4888-8888-888888888881'
const dealTwoId = '88888888-8888-4888-8888-888888888882'

const getAuthFromRequestMock = jest.fn()
const executeMock = jest.fn()
const queryMock = jest.fn()
const getGrantedFeaturesMock = jest.fn()
const loadAclMock = jest.fn()
const cacheStore = new Map<string, unknown>()
const cache = {
  get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => {
    cacheStore.set(key, value)
  }),
}
let mockFixture: RecordAccessFixture | null = null

const compilerDb = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const em = {
  find: jest.fn(async () => []),
  getConnection: () => ({ execute: executeMock }),
  getKysely: () => compilerDb,
}

function createContainer() {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'moduleConfigService') return undefined
      if (name === 'em') return em
      if (name === 'queryEngine') return { query: queryMock }
      if (name === 'cache') return cache
      if (name === 'exchangeRateService') return { getRates: jest.fn(async () => new Map()) }
      if (name === 'baseCurrencyService') return { resolveBaseCurrency: jest.fn(async () => ({ status: 'resolved', code: 'USD' })) }
      if (name === 'rbacService') return { getGrantedFeatures: getGrantedFeaturesMock, loadAcl: loadAclMock }
      if (name === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
      if (name === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
      throw new Error(`Unexpected container resolve: ${name}`)
    }),
  }
}

let mockContainer = createContainer()

const resolveOrganizationScopeForRequestMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => resolveOrganizationScopeForRequestMock(args)),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (req: Request) => getAuthFromRequestMock(req),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: jest.fn((_tenant: string | null, op: () => unknown) => op()),
}))

async function loadRoute() {
  jest.resetModules()
  return import('../route')
}

const originalEnv = { ...process.env }

function registerDealInterceptors(interceptors: ApiInterceptor[]) {
  registerApiInterceptors(interceptors.length ? [{ moduleId: 'app', interceptors }] : [])
}

function stageQueryRows(stageIds: Array<string | null>) {
  return stageIds.map((pipeline_stage_id) => ({ pipeline_stage_id }))
}

function aggregateRow(stageId: string | null, total: string, count: number, openCount: number) {
  return { stage_id: stageId, currency: 'USD', total, count: String(count), open_count: String(openCount) }
}

describe('GET /api/customers/deals/aggregate — deals list before interceptors (#10531)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    cacheStore.clear()
    mockFixture = null
    mockContainer = createContainer()
    process.env = { ...originalEnv }
    registerDealInterceptors([])
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    })
    getGrantedFeaturesMock.mockResolvedValue(['customers.deals.view'])
    loadAclMock.mockResolvedValue({ isSuperAdmin: false, organizations: [organizationId] })
    queryMock.mockResolvedValue({ items: [] })
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId])
      if (sql.includes('SELECT DISTINCT status FROM customer_deals')) return []
      return []
    })
  })

  afterEach(() => {
    registerDealInterceptors([])
    process.env = { ...originalEnv }
  })

  it('skips RBAC and stage discovery when no GET customers/deals before interceptor is registered', async () => {
    const { GET } = await loadRoute()
    executeMock.mockResolvedValueOnce([aggregateRow(stageOneId, '350', 3, 2)])

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))

    expect(response.status).toBe(200)
    expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(String(executeMock.mock.calls[0][0])).not.toContain('SELECT DISTINCT pipeline_stage_id')
  })

  it('reports feature lookup failures and stops before evaluating interceptors', async () => {
    const { GET } = await loadRoute()
    const failure = new Error('RBAC unavailable')
    const before = jest.fn(async () => ({ ok: true as const }))
    registerDealInterceptors([{
      id: 'app.restrict-board',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      features: ['app.board.restrict'],
      before,
    }])
    getGrantedFeaturesMock.mockRejectedValueOnce(failure)

    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    try {
      await expect(GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`)))
        .rejects.toThrow(failure)
      expect(report).toHaveBeenCalledWith(failure, {
        module: 'customers',
        code: 'customers.deal_board_feature_lookup_failed',
      })
      expect(before).not.toHaveBeenCalled()
      expect(executeMock).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })

  it('applies a stage-gated open-status default interceptor and isolates warm cache entries by effective status and caller features', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()
    const interceptor: ApiInterceptor = {
      id: 'app.default-open-board',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      features: ['app.board.open_default'],
      before: async (request) => {
        if (request.query?.pipelineStageId && !request.query?.status) {
          return { ok: true, query: { ...request.query, status: 'open' } }
        }
        return { ok: true }
      },
    }
    registerDealInterceptors([interceptor])

    const seenQueries: string[] = []
    executeMock.mockImplementation(async (sql: string, values: unknown[]) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId])
      if (sql.includes('SELECT DISTINCT status FROM customer_deals')) return []
      seenQueries.push(`${sql} :: ${JSON.stringify(values)}`)
      if (values.includes('open')) return [aggregateRow(stageOneId, '300', 2, 2)]
      if (values.includes('win')) return [aggregateRow(stageOneId, '500', 1, 0)]
      return [aggregateRow(stageOneId, '800', 3, 2)]
    })

    // User A has feature: default status becomes 'open' -> excludes closed deal (500)
    getGrantedFeaturesMock.mockResolvedValue(['customers.deals.view', 'app.board.open_default'])
    const defaulted = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))
    expect(defaulted.status).toBe(200)
    expect(await defaulted.json()).toMatchObject({
      perStage: [{ stageId: stageOneId, count: 2, openCount: 2, totalInBaseCurrency: 300, totalInBaseCurrencyExact: '300' }],
    })
    expect(seenQueries).toHaveLength(1)
    expect(seenQueries[0]).toContain('status IN (?)')
    expect(cacheStore.size).toBe(1)

    // Explicit status=win while cache is warm -> distinct key, misses cache, returns won deal (500)
    const explicitWon = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=win`))
    expect(explicitWon.status).toBe(200)
    expect(await explicitWon.json()).toMatchObject({
      perStage: [{ stageId: stageOneId, count: 1, openCount: 0, totalInBaseCurrency: 500, totalInBaseCurrencyExact: '500' }],
    })
    expect(seenQueries).toHaveLength(2)
    expect(cacheStore.size).toBe(2)

    // Explicit status=open while cache is warm -> hits cached open entry (no extra aggregate SQL)
    const explicitOpen = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=open`))
    expect(explicitOpen.status).toBe(200)
    expect(await explicitOpen.json()).toMatchObject({
      perStage: [{ stageId: stageOneId, count: 2, openCount: 2, totalInBaseCurrency: 300 }],
    })
    expect(seenQueries).toHaveLength(2)

    // User B lacks feature: interceptor skipped -> distinct key (no status), returns all 3 deals (800)
    getAuthFromRequestMock.mockResolvedValue({ sub: otherUserId, tenantId, orgId: organizationId })
    getGrantedFeaturesMock.mockResolvedValue(['customers.deals.view'])
    loadAclMock.mockResolvedValue({ isSuperAdmin: false, organizations: [organizationId] })
    const unfiltered = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))
    expect(unfiltered.status).toBe(200)
    expect(await unfiltered.json()).toMatchObject({
      perStage: [{ stageId: stageOneId, count: 3, openCount: 2, totalInBaseCurrency: 800 }],
    })
    expect(seenQueries).toHaveLength(3)
    expect(seenQueries[2]).not.toContain('status IN')
    expect(cacheStore.size).toBe(3)
  })

  it('supports interceptors inspecting request.url searchParams and pathname', async () => {
    const { GET } = await loadRoute()
    const seenUrls: string[] = []
    registerDealInterceptors([{
      id: 'app.url-based-open-default',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => {
        seenUrls.push(request.url)
        const parsed = new URL(request.url)
        if (parsed.pathname === '/api/customers/deals' && parsed.searchParams.has('pipelineStageId') && !parsed.searchParams.has('status')) {
          return { ok: true, query: { ...request.query, status: 'open' } }
        }
        return { ok: true }
      },
    }])
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId, null])
      return [aggregateRow(stageOneId, '300', 2, 2)]
    })

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))

    expect(response.status).toBe(200)
    expect(seenUrls).toEqual([
      `http://localhost/api/customers/deals?pipelineId=${pipelineId}&pipelineStageId=${stageOneId}`,
      `http://localhost/api/customers/deals?pipelineId=${pipelineId}&pipelineStageId=__unassigned`,
    ])
    const aggregateCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))
    expect(String(aggregateCall?.[0])).toContain('status IN (?)')
    expect(aggregateCall?.[1]).toContain('open')
  })

  it('combines stage-specific interceptor rewrites into one grouped query and bypasses cache', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()
    registerDealInterceptors([{
      id: 'app.per-stage-status',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => {
        if (request.query?.pipelineStageId === stageOneId) {
          return { ok: true, query: { ...request.query, status: 'open' } }
        }
        if (request.query?.pipelineStageId === stageTwoId) {
          return { ok: true, query: { ...request.query, status: 'win' } }
        }
        return { ok: true }
      },
    }])
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId, stageTwoId, null])
      if (sql.includes('SELECT DISTINCT status FROM customer_deals')) return []
      return [
        aggregateRow(stageOneId, '150', 2, 2),
        aggregateRow(stageTwoId, '400', 1, 0),
        aggregateRow(null, '75', 1, 1),
      ]
    })

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))
    expect(response.status).toBe(200)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()

    const aggregateCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))
    const sql = String(aggregateCall?.[0])
    const values = aggregateCall?.[1] as unknown[]
    expect(sql).toContain('customer_deals.pipeline_stage_id = ?')
    expect(sql).toContain('customer_deals.pipeline_stage_id IS NULL')
    expect(sql).toContain(' OR ')
    expect(values).toEqual(expect.arrayContaining([stageOneId, 'open', stageTwoId, 'win', 'won']))
  })

  it('batches distinct stage candidate filters and keeps their IDs and access terms separate', async () => {
    const { GET } = await loadRoute()
    const driver = new DummyDriver()
    const connection = await driver.acquireConnection()
    const executeCandidates = jest.spyOn(connection, 'executeQuery').mockImplementation(async (statement) => ({
      rows: [Object.fromEntries(statement.parameters.map((id, index) => [`ids_${index}`, id ? [id] : []]))] as never[],
    }))
    jest.spyOn(driver, 'acquireConnection').mockResolvedValue(connection)
    const batchDb = new Kysely<Record<string, Record<string, unknown>>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const engine = { query: queryMock }
    const originalResolve = mockContainer.resolve.getMockImplementation()
    mockContainer.resolve.mockImplementation((name: string) => name === 'queryEngine' ? engine : originalResolve?.(name))
    const seenFilters: unknown[] = []
    registerExportContinuation(engine, engine.query, async (_entity, options, readIds) => {
      expect(options.tenantId).toBe(tenantId)
      expect(options.organizationIds).toEqual([organizationId])
      seenFilters.push(options.filters)
      const filter = (options.filters as { value_currency: { $eq: string } }).value_currency
      const candidateId = filter.$eq === 'EUR' ? dealOneId : filter.$eq === 'GBP' ? dealTwoId : null
      const statement = sql`select ${candidateId}::uuid as id`
      const ids = await readIds?.(batchDb, statement, 'id', async () => candidateId ? [candidateId] : [])
      return { items: (ids ?? []).map((id) => ({ id })) as never[] }
    })
    registerDealInterceptors([{
      id: 'app.stage-currency',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => ({
        ok: true,
        query: {
          ...request.query,
          valueCurrency: request.query?.pipelineStageId === stageOneId ? 'EUR'
            : request.query?.pipelineStageId === stageTwoId ? 'GBP' : 'USD',
        },
        accessTerms: request.query?.pipelineStageId === stageOneId
          ? [{ op: 'eq', column: 'owner_user_id', value: userId }]
          : [],
      }),
    }])
    executeMock.mockImplementation(async (statement: string) => {
      if (statement.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId, stageTwoId, null])
      return []
    })

    try {
      const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))
      expect(response.status).toBe(200)
      expect(seenFilters).toEqual(expect.arrayContaining(['EUR', 'GBP', 'USD'].map((currency) =>
        expect.objectContaining({ value_currency: { $eq: currency } }),
      )))
      expect(executeCandidates).toHaveBeenCalledTimes(1)
      expect(String(executeCandidates.mock.calls[0][0].sql).match(/array\(select/g)).toHaveLength(3)
      expect(executeMock).toHaveBeenCalledTimes(2)
      const [aggregateSql, values] = executeMock.mock.calls[1]
      expect(String(aggregateSql)).toContain('"customer_deals"."owner_user_id"')
      expect(values.slice(2)).toEqual([stageOneId, userId, `{${dealOneId}}`, stageTwoId, `{${dealTwoId}}`, '{}'])
    } finally {
      await batchDb.destroy()
    }
  })

  it('shares search definitions across stages before issuing a single scoped token statement', async () => {
    const { GET } = await loadRoute()
    const tokenLookup = await import('@open-mercato/shared/lib/search/tokenLookup')
    const search = jest.spyOn(tokenLookup, 'findEntityIdsBySearchTokensAcrossSources').mockImplementation(async (input) => {
      expect(input.scope).toMatchObject({ tenantId, organizationIds: [organizationId] })
      expect(input.sources[0].fields).toContain('cf:qualification')
      const selectedId = input.query === 'first stage' ? dealOneId : dealTwoId
      const statement = sql`select ${selectedId}::uuid as entity_id`
      const ids = await input.readScopedIds?.(input.db, statement, 'entity_id', async () => [selectedId])
      return { matched: true, ids: ids ?? [] }
    })
    const driver = new DummyDriver()
    const connection = await driver.acquireConnection()
    const executeSearch = jest.spyOn(connection, 'executeQuery').mockImplementation(async (statement) => ({
      rows: statement.sql.includes('"custom_field_defs"')
        ? [{ entity_id: 'customers:customer_deal', key: 'qualification', kind: 'text' }] as never[]
        : [Object.fromEntries(statement.parameters.map((id, index) => [`ids_${index}`, [id]]))] as never[],
    }))
    jest.spyOn(driver, 'acquireConnection').mockResolvedValue(connection)
    const batchDb = new Kysely<Record<string, Record<string, unknown>>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const getDb = jest.spyOn(em, 'getKysely').mockReturnValue(batchDb)
    registerDealInterceptors([{
      id: 'app.stage-search',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => ({
        ok: true,
        query: {
          ...request.query,
          search: request.query?.pipelineStageId === stageOneId ? 'first stage' : 'second stage',
        },
      }),
    }])
    executeMock.mockImplementation(async (statement: string) => {
      if (statement.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId, stageTwoId])
      return []
    })

    try {
      expect((await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))).status).toBe(200)
      expect(search).toHaveBeenCalledTimes(2)
      const statements = executeSearch.mock.calls.map(([statement]) => statement.sql)
      expect(statements.filter((statement) => statement.includes('"custom_field_defs"'))).toHaveLength(1)
      expect(statements.filter((statement) => statement.includes('array(select'))).toHaveLength(1)
      expect(executeMock).toHaveBeenCalledTimes(2)
      expect(executeMock.mock.calls[1][1].slice(2)).toEqual([
        stageOneId, pipelineId, dealOneId, stageTwoId, pipelineId, dealTwoId,
      ])
    } finally {
      getDb.mockRestore()
      search.mockRestore()
      await batchDb.destroy()
    }
  })

  it('routes interceptor-added list-only filters and ids through the deal query engine with a synthetic request', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()
    registerDealInterceptors([{
      id: 'app.list-only-rewrite',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => ({
        ok: true,
        query: {
          ...request.query,
          valueCurrency: 'EUR',
          personId: personTwoId,
          ids: `${dealOneId},${dealTwoId}`,
        },
      }),
    }])
    queryMock.mockResolvedValueOnce({ items: [{ id: dealOneId }, { id: '99999999-9999-4999-8999-999999999999' }] })
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId])
      return [aggregateRow(stageOneId, '120', 1, 1)]
    })

    const response = await GET(
      new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&personId=${personOneId}`),
    )

    expect(response.status).toBe(200)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    const queryFilters = queryMock.mock.calls[0]?.[1]?.filters
    expect(queryFilters).toMatchObject({
      pipeline_id: { $eq: pipelineId },
      value_currency: { $eq: 'EUR' },
    })
    // Replaced personId must not still pull the stale personOneId from the original URL.
    const assocQuery = executeMock.mock.calls.find(([sql]) => String(sql).includes('customer_deal_people'))
    expect(assocQuery?.[1]).toContain(personTwoId)
    expect(assocQuery?.[1]).not.toContain(personOneId)
    const aggregateCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))
    expect(String(aggregateCall?.[0])).toContain('customer_deals.id = ANY(?::uuid[])')
    expect(aggregateCall?.[1]).toContain(`{${dealOneId}}`)
  })

  it('enforces interceptor-contributed accessTerms alongside existing row access and bypasses cache', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()
    mockFixture = createRecordAccessFixture({
      decisions: {
        'customers:customer_deal': {
          kind: 'terms',
          terms: [{ op: 'eq', column: 'status', value: 'open' }],
          fingerprint: 'open-only',
        },
      },
    })
    registerDealInterceptors([{
      id: 'app.own-deals-terms',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async () => ({
        ok: true,
        accessTerms: [{ op: 'eq', column: 'owner_user_id', value: userId }],
      }),
    }])
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId])
      return [aggregateRow(stageOneId, '200', 2, 2)]
    })

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))

    expect(response.status).toBe(200)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    const stageCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('SELECT DISTINCT pipeline_stage_id'))
    expect(String(stageCall?.[0])).toContain('("customer_deals"."status" = ?)')
    const aggregateCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))
    expect(String(aggregateCall?.[0])).toContain('("customer_deals"."status" = ?)')
    expect(String(aggregateCall?.[0])).toContain('("customer_deals"."owner_user_id" = ?)')
    expect(aggregateCall?.[1]).toEqual(expect.arrayContaining([tenantId, organizationId, 'open', userId]))
  })

  it('fails closed when an interceptor blocks the request even if the pipeline has no deals', async () => {
    const { GET } = await loadRoute()
    registerDealInterceptors([{
      id: 'app.block-deals',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async () => ({
        ok: false,
        statusCode: 403,
        code: 'BOARD_BLOCKED',
        message: 'Board access blocked',
      }),
    }])
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return []
      return []
    })

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'Board access blocked', code: 'BOARD_BLOCKED' })
    expect(executeMock.mock.calls.some(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))).toBe(false)
  })

  it('rejects malformed interceptor query rewrites with 400 before running the aggregate query', async () => {
    const { GET } = await loadRoute()
    registerDealInterceptors([{
      id: 'app.invalid-rewrite',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => ({ ok: true, query: { ...request.query, status: 123 } }),
    }])

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))

    expect(response.status).toBe(400)
    expect(executeMock.mock.calls.some(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))).toBe(false)
  })

  it('isolates in-place array mutations inside an interceptor across stages', async () => {
    const { GET } = await loadRoute()
    const seenStatuses: unknown[] = []
    registerDealInterceptors([{
      id: 'app.mutating-interceptor',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => {
        const status = request.query?.status as string[] | undefined
        seenStatuses.push(status ? [...status] : undefined)
        if (Array.isArray(status)) status.push(String(request.query?.pipelineStageId))
        return { ok: true }
      },
    }])
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId, stageTwoId])
      return []
    })

    const response = await GET(
      new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&status=open&status=in_progress`),
    )

    expect(response.status).toBe(200)
    expect(seenStatuses).toEqual([
      ['open', 'in_progress'],
      ['open', 'in_progress'],
    ])
  })

  it('applies a global deals interceptor even when pipelineId is omitted and aggregates full multi-page counts', async () => {
    const { GET } = await loadRoute()
    registerDealInterceptors([{
      id: 'app.global-open-only',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => {
        if (!request.query?.status) return { ok: true, query: { ...request.query, status: 'open' } }
        return { ok: true }
      },
    }])
    executeMock.mockResolvedValueOnce([aggregateRow(stageOneId, '4650', 30, 30)])

    const response = await GET(new Request('http://localhost/api/customers/deals/aggregate'))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      perStage: [{ stageId: stageOneId, count: 30, openCount: 30, totalInBaseCurrency: 4650 }],
    })
    const [sql, values] = executeMock.mock.calls[0]
    expect(String(sql)).not.toContain('LIMIT')
    expect(String(sql)).toContain('status IN (?)')
    expect(values).toEqual([tenantId, organizationId, 'open'])
  })

  it('preserves tenant and organization scoping when resolving distinct stages and aggregating', async () => {
    const { GET } = await loadRoute()
    registerDealInterceptors([{
      id: 'app.open-default',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => ({ ok: true, query: { ...request.query, status: 'open' } }),
    }])
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId])
      return [aggregateRow(stageOneId, '300', 2, 2)]
    })

    const response = await GET(new Request(`http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}`))

    expect(response.status).toBe(200)
    const stageCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('SELECT DISTINCT pipeline_stage_id'))
    expect(String(stageCall?.[0])).toContain('customer_deals.tenant_id = ?')
    expect(String(stageCall?.[0])).toContain('customer_deals.organization_id IN (?)')
    expect(String(stageCall?.[0])).toContain('customer_deals.deleted_at IS NULL')
    expect(stageCall?.[1]).toEqual([tenantId, organizationId, pipelineId])

    const aggregateCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))
    expect(String(aggregateCall?.[0])).toContain('customer_deals.tenant_id = ?')
    expect(String(aggregateCall?.[0])).toContain('customer_deals.organization_id IN (?)')
    expect(String(aggregateCall?.[0])).toContain('customer_deals.deleted_at IS NULL')
    expect(aggregateCall?.[1]).toEqual([tenantId, organizationId, pipelineId, 'open'])
  })

  it('ignores untouched caller-supplied list-only params when an interceptor only defaults status', async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GET } = await loadRoute()
    registerDealInterceptors([{
      id: 'app.default-open-only',
      targetRoute: 'customers/deals',
      methods: ['GET'],
      before: async (request) => ({ ok: true, query: { ...request.query, status: 'open' } }),
    }])
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT pipeline_stage_id')) return stageQueryRows([stageOneId])
      return [aggregateRow(stageOneId, '300', 2, 2)]
    })

    const response = await GET(
      new Request(
        `http://localhost/api/customers/deals/aggregate?pipelineId=${pipelineId}&valueCurrency=USD&exactOrganizationId=not-a-uuid`,
      ),
    )

    expect(response.status).toBe(200)
    expect(queryMock).not.toHaveBeenCalled()
    expect(cache.set).toHaveBeenCalledTimes(1)
    const aggregateCall = executeMock.mock.calls.find(([sql]) => String(sql).includes('GROUP BY pipeline_stage_id'))
    const aggregateSql = String(aggregateCall?.[0])
    const whereClause = aggregateSql.slice(aggregateSql.indexOf('WHERE '), aggregateSql.indexOf('GROUP BY '))
    expect(whereClause).toContain('status IN (?)')
    expect(whereClause).not.toContain('value_currency')
    expect(aggregateCall?.[1]).toEqual([tenantId, organizationId, pipelineId, 'open'])
  })
})
