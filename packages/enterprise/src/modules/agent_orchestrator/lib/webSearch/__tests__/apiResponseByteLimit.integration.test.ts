import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AwilixContainer } from 'awilix'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { tavilyAdapterModule } from '@open-mercato/web-research-tavily'
import { firecrawlAdapterModule } from '@open-mercato/web-research-firecrawl'
import { webFetchTool, webSearchTool } from '../tools'
import { withinAgentRun } from './agentRunFixture'

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => [{ address: '127.0.0.1', family: 4 }]),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory', () => ({
  createModelFactory: jest.fn(),
}))

jest.mock('../../../events', () => ({ emitAgentOrchestratorEvent: jest.fn() }))

const DEFAULT_PAGE_CAP = 128 * 1024

describe('web search API response byte limit vs page-fetch guardrail', () => {
  let server: Server
  let origin: string
  let previousPrivateHosts: string | undefined
  let previousMaxFetchBytes: string | undefined
  let activeAdapterId: 'tavily' | 'firecrawl'
  let activeBaseUrl: string

  beforeEach(async () => {
    previousPrivateHosts = process.env.OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS
    previousMaxFetchBytes = process.env.OM_WEB_FETCH_MAX_BYTES
    process.env.OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS = 'api.example.test'
    delete process.env.OM_WEB_FETCH_MAX_BYTES
    activeAdapterId = 'tavily'

    const largeRawContent = 'x'.repeat(22 * 1024)
    const tavilyPayload = JSON.stringify({
      answer: 'Ten full results',
      results: Array.from({ length: 10 }, (_, idx) => ({
        url: `https://docs-${idx}.example.test/page-${idx}`,
        title: `Result ${idx}`,
        content: `Snippet ${idx}`,
        raw_content: largeRawContent,
        score: 0.9 - idx * 0.05,
      })),
    })
    const firecrawlPayload = JSON.stringify({
      success: true,
      data: {
        web: Array.from({ length: 10 }, (_, idx) => ({
          url: `https://docs-${idx}.example.test/fc-${idx}`,
          title: `Firecrawl ${idx}`,
          description: `Description ${idx}`,
          markdown: largeRawContent,
        })),
      },
    })
    const oversizedPayload = JSON.stringify({
      results: [{ url: 'https://docs.example.test/huge', title: 'Huge', raw_content: 'z'.repeat(4 * 1024 * 1024 + 4096) }],
    })
    const largePageBody = 'p'.repeat(200 * 1024)

    expect(Buffer.byteLength(tavilyPayload)).toBeGreaterThan(DEFAULT_PAGE_CAP)
    expect(Buffer.byteLength(firecrawlPayload)).toBeGreaterThan(DEFAULT_PAGE_CAP)

    server = createServer((req, res) => {
      if (req.url === '/tavily/search') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(tavilyPayload)
        return
      }
      if (req.url === '/firecrawl/v2/search') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(firecrawlPayload)
        return
      }
      if (req.url === '/oversized/search') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(oversizedPayload)
        return
      }
      if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(largePageBody)
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://api.example.test:${port}`
    activeBaseUrl = `${origin}/tavily`
  })

  afterEach(async () => {
    if (previousPrivateHosts === undefined) delete process.env.OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS
    else process.env.OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS = previousPrivateHosts
    if (previousMaxFetchBytes === undefined) delete process.env.OM_WEB_FETCH_MAX_BYTES
    else process.env.OM_WEB_FETCH_MAX_BYTES = previousMaxFetchBytes
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function buildContext(): McpToolContext {
    const container = {
      hasRegistration: () => false,
      resolve(name: string) {
        if (name === 'webResearchAdapterEntries') {
          return [
            { packageName: '@open-mercato/web-research-tavily', module: tavilyAdapterModule },
            { packageName: '@open-mercato/web-research-firecrawl', module: firecrawlAdapterModule },
          ]
        }
        if (name === 'cache') return { get: async () => null, set: async () => {} }
        if (name === 'moduleConfigService') {
          return {
            getRecord: async () => ({
              source: 'tenant',
              value: {
                adapters: [{ id: activeAdapterId, enabled: true, order: 0, weight: 1 }],
                lastResort: null,
                minResults: 1,
                adapterOptions: {
                  [activeAdapterId]: {
                    apiKey: 'test-key',
                    baseUrl: activeBaseUrl,
                    ...(activeAdapterId === 'tavily' ? { includeContent: true } : {}),
                  },
                },
              },
            }),
          }
        }
        throw new Error(`[internal] unexpected service: ${name}`)
      },
    } as unknown as AwilixContainer

    return { container, tenantId: 'tenant-1', organizationId: 'organization-1' } as McpToolContext
  }

  it('allows Tavily API JSON responses larger than the 128 KiB page-fetch cap', async () => {
    activeAdapterId = 'tavily'
    activeBaseUrl = `${origin}/tavily`

    const result = (await withinAgentRun(() => webSearchTool.handler({ query: 'open mercato', includeContent: true, limit: 10 }, buildContext()))) as {
      ok: boolean
      results: Array<{ url: string; content: string | null }>
    }

    expect(result.ok).toBe(true)
    expect(result.results).toHaveLength(10)
    expect(result.results[0]?.content?.length).toBe(22 * 1024)
  })

  it('allows Firecrawl API JSON responses larger than 128 KiB with default includeContent', async () => {
    activeAdapterId = 'firecrawl'
    activeBaseUrl = `${origin}/firecrawl`

    const result = (await withinAgentRun(() => webSearchTool.handler({ query: 'open mercato', limit: 10 }, buildContext()))) as {
      ok: boolean
      results: Array<{ url: string; content: string | null }>
    }

    expect(result.ok).toBe(true)
    expect(result.results).toHaveLength(10)
    expect(result.results[0]?.content?.length).toBe(22 * 1024)
  })

  it('still enforces the 128 KiB maxFetchBytes guardrail on web_fetch', async () => {
    const result = (await withinAgentRun(() => webFetchTool.handler({ url: `${origin}/page`, render: 'never' }, buildContext()))) as {
      ok: boolean
      truncated: boolean
      text: string
    }

    expect(result.ok).toBe(true)
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.text)).toBe(DEFAULT_PAGE_CAP)
  })

  it('keeps provider API responses bounded at the 4 MiB ceiling and reports truncation', async () => {
    activeAdapterId = 'tavily'
    activeBaseUrl = `${origin}/oversized`

    const result = (await withinAgentRun(() => webSearchTool.handler({ query: 'oversized', limit: 1 }, buildContext()))) as {
      ok: boolean
      results: unknown[]
      diagnostics: { adapters: Array<{ id: string; status: string; reason?: string }> }
    }

    expect(result.results).toHaveLength(0)
    expect(result.diagnostics.adapters).toContainEqual(
      expect.objectContaining({
        id: 'tavily',
        status: 'error',
        reason: expect.stringMatching(/truncated/i),
      }),
    )
  })
})
