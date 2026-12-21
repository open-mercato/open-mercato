import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CONTRACT_VERSION, READY, type AdapterModule, type SearchAdapter } from '@open-mercato/web-research'
import { POST as preview } from '../../../api/web-search/preview/route'
import { webSearchTool } from '../tools'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory', () => ({
  createModelFactory: jest.fn(),
}))
jest.mock('../../../events', () => ({ emitAgentOrchestratorEvent: jest.fn() }))

const mockReadPage = jest.fn(async (url: string) => ({
  url,
  status: 200,
  headers: new Map<string, string>(),
  contentType: 'text/plain',
  body: 'Fixture page text',
  truncated: false,
}))

jest.mock('@open-mercato/web-research', () => ({
  ...jest.requireActual('@open-mercato/web-research'),
  createHttpClient: () => ({ request: mockReadPage }),
}))

const tenantId = 'search-tenant'
const organizationId = 'search-org'
const userId = 'search-user'
const runId = 'search-run'
const adapterId = 'fixture-search'
const skippedId = 'fixture-unavailable'
const adapterKey = `agentweb:adapter:${tenantId}:${adapterId}`
const tenantKey = `agentweb:tenant:${tenantId}`
const searchRunKey = `agentweb:search:run:${runId}`
const fetchRunKey = `agentweb:fetch:run:${runId}`

function fixtureAdapter(
  id: string,
  search: SearchAdapter['search'],
  readiness: SearchAdapter['readiness'],
): AdapterModule {
  return {
    id,
    kind: 'api',
    contractVersion: CONTRACT_VERSION,
    optionsSchema: z.object({}),
    createAdapter: () => ({
      id,
      kind: 'api',
      capabilities: {
        search: true,
        fetch: false,
        snippets: false,
        content: false,
        freshness: false,
        siteFilter: false,
        cost: 'metered',
      },
      readiness,
      search,
    }),
  }
}

function fixture() {
  const search: SearchAdapter['search'] = async ({ query }) => ({
    status: 'ok',
    results: [{ url: `https://fixture.example/${encodeURIComponent(query)}`, title: query }],
  })
  const adapterSearch = jest.fn(search)
  const skippedSearch = jest.fn()
  const adapterModules = [
    fixtureAdapter(adapterId, adapterSearch, () => READY),
    fixtureAdapter(skippedId, skippedSearch, () => ({ ready: false, reason: 'fixture unavailable' })),
  ]
  const cached = new Map<string, unknown>()
  const cache = {
    get: jest.fn(async (key: string) => cached.get(key)),
    set: jest.fn(async (key: string, value: unknown) => {
      cached.set(key, value)
    }),
  }
  const usage = new Map<string, number>()
  const limiter = {
    get: jest.fn(async (key: string, { points }: { points: number }) => ({
      allowed: (usage.get(key) ?? 0) < points,
    })),
    consume: jest.fn(async (key: string, { points }: { points: number }) => {
      const used = (usage.get(key) ?? 0) + 1
      usage.set(key, used)
      return { allowed: used <= points }
    }),
    penalty: jest.fn(async (key: string, points: number) => {
      usage.set(key, (usage.get(key) ?? 0) + points)
    }),
  }
  const container = createContainer()
  container.register({
    webResearchAdapterEntries: asValue(adapterModules.map((module) => ({ packageName: module.id, module }))),
    cache: asValue(cache),
    rateLimiterService: asValue(limiter),
    agentRunSessionStore: asValue({
      resolveActiveRunId: async () => runId,
      resolveActiveAgentId: async () => 'fixture-agent',
    }),
    moduleConfigService: asValue({
      getRecord: async () => ({
        source: 'tenant',
        value: {
          adapters: adapterModules.map(({ id }, order) => ({
            id, enabled: true, order, weight: 1, maxCallsPerHour: 2,
          })),
          cacheTtlMs: 60_000,
          lastResort: null,
          minResults: 1,
          guardrails: {
            allowDomains: [], denyDomains: [], searchesPerRun: 5, fetchesPerRun: 5, callsPerTenantPerMinute: 5,
          },
        },
      }),
    }),
  })
  const context: McpToolContext = {
    container,
    tenantId,
    organizationId,
    userId,
    userFeatures: webSearchTool.requiredFeatures ?? [],
    isSuperAdmin: false,
    sessionId: 'fixture-session',
  }
  return { adapterSearch, skippedSearch, cache, limiter, usage, container, context }
}

beforeEach(() => {
  jest.clearAllMocks()
})

it('preserves cached adapter provenance and page text with no new adapter or page debits', async () => {
  const { adapterSearch, usage, context } = fixture()
  const search = (query: string) => webSearchTool.handler({ query, includeContent: true }, context)

  const cold = (await search('first')) as { diagnostics: { cached: boolean } }
  expect(cold).toMatchObject({
    ok: true,
    diagnostics: {
      cached: false,
      adapters: expect.arrayContaining([expect.objectContaining({ id: adapterId, status: 'ok' })]),
    },
    results: [{ content: 'Fixture page text' }],
  })
  expect(usage.get(adapterKey)).toBe(1)
  expect(usage.get(fetchRunKey)).toBe(1)

  const hit = await search('first')
  expect(hit).toEqual({ ...cold, diagnostics: { ...cold.diagnostics, cached: true } })
  expect(adapterSearch).toHaveBeenCalledTimes(1)
  expect(mockReadPage).toHaveBeenCalledTimes(1)
  expect(usage.get(adapterKey)).toBe(1)
  expect(usage.get(fetchRunKey)).toBe(1)

  const secondCold = await search('second')
  expect(secondCold).toMatchObject({ ok: true, diagnostics: { cached: false }, results: [{ title: 'second' }] })
  expect(adapterSearch).toHaveBeenCalledTimes(2)
  expect(mockReadPage).toHaveBeenCalledTimes(2)
  expect(usage.get(adapterKey)).toBe(2)
  expect(usage.get(fetchRunKey)).toBe(2)
  expect(usage.get(tenantKey)).toBe(3)
  expect(usage.get(searchRunKey)).toBe(3)
})

it('runs the uncached comparison and charges the invoked adapter while leaving the skipped adapter free', async () => {
  const { adapterSearch, skippedSearch, cache, limiter, usage, container, context } = fixture()
  const query = 'compare'
  await webSearchTool.handler({ query }, context)
  cache.get.mockClear()
  cache.set.mockClear()
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
  jest.mocked(createRequestContainer).mockResolvedValue(container)

  const response = await preview(
    new Request('https://fixture.example/api/agent_orchestrator/web-search/preview', {
      method: 'POST',
      body: JSON.stringify({ query }),
    }),
  )

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    diagnostics: {
      cached: false,
      adapters: expect.arrayContaining([expect.objectContaining({ id: skippedId, status: 'skipped' })]),
    },
    byAdapter: [{ adapterId }],
  })
  expect(cache.get).not.toHaveBeenCalled()
  expect(cache.set).not.toHaveBeenCalled()
  expect(adapterSearch).toHaveBeenCalledTimes(2)
  expect(skippedSearch).not.toHaveBeenCalled()
  expect(limiter.consume.mock.calls.map(([key]) => key)).toEqual([
    tenantKey, searchRunKey, adapterKey, tenantKey, adapterKey,
  ])
  expect(mockReadPage).not.toHaveBeenCalled()
  expect(usage.get(adapterKey)).toBe(2)
})
