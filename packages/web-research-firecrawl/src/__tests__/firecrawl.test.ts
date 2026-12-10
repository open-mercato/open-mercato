import { describeOptionsSchema, WebResearchError } from '@open-mercato/web-research'
import { createStubHttpClient, createTestContext, describeAdapterContract } from '@open-mercato/web-research/testing'
import { createFirecrawlAdapter, firecrawlAdapterModule } from '../adapter'

const SEARCH_BODY = JSON.stringify({
  success: true,
  data: {
    web: [
      {
        url: 'https://example.com/a',
        title: 'Alpha',
        description: 'Alpha snippet',
        markdown: '# Alpha\n\nBody text.',
        publishedDate: '2026-01-01',
      },
      { url: 'https://example.com/b', title: 'Beta', description: 'Beta snippet' },
    ],
  },
})

describe('firecrawl adapter', () => {
  it('retains search, scrape and health checks for v1-only custom endpoints', async () => {
    const baseUrl = 'https://firecrawl.example.com'
    const http = createStubHttpClient((url) => {
      if (url.startsWith(`${baseUrl}/v2/`)) {
        throw new WebResearchError('bad_response', 'Not found', { status: 404 })
      }
      return {
        body: JSON.stringify({
          success: true,
          data: url.endsWith('/scrape')
            ? { markdown: 'Legacy page' }
            : [{ url: 'https://example.com/legacy', title: 'Legacy result' }],
        }),
      }
    })
    const adapter = createFirecrawlAdapter({ apiKey: 'k', baseUrl })
    const context = createTestContext({ http })

    await expect(adapter.search({ query: 'legacy', limit: 1 }, context)).resolves.toMatchObject({
      status: 'ok',
      results: [{ title: 'Legacy result' }],
    })
    await expect(adapter.fetch?.({ url: 'https://example.com/legacy' }, context)).resolves.toMatchObject({
      status: 'ok',
      page: { text: 'Legacy page' },
    })
    await expect(adapter.healthCheck?.(context)).resolves.toMatchObject({ ok: true })
    expect(http.calls).toHaveLength(6)
  })

  it('does not retry the hosted API on v2 endpoint errors', async () => {
    const http = createStubHttpClient(() => {
      throw new WebResearchError('bad_response', 'Not found', { status: 404 })
    })
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    await expect(adapter.search({ query: 'hosted', limit: 1 }, createTestContext({ http }))).resolves.toMatchObject({
      status: 'error',
    })
    expect(http.calls).toHaveLength(1)
  })

  it('is unavailable without an API key and never calls out', async () => {
    const http = createStubHttpClient(() => ({ body: SEARCH_BODY }))
    const adapter = createFirecrawlAdapter({})

    const outcome = await adapter.search({ query: 'x', limit: 5 }, createTestContext({ http }))

    expect(outcome).toMatchObject({ status: 'unavailable' })
    expect(http.calls).toHaveLength(0)
  })

  it('maps search results including inline content', async () => {
    const http = createStubHttpClient(() => ({ body: SEARCH_BODY, contentType: 'application/json' }))
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    const outcome = await adapter.search({ query: 'x', limit: 5 }, createTestContext({ http }))

    expect(outcome.status).toBe('ok')
    if (outcome.status !== 'ok') return
    expect(outcome.results[0]).toEqual({
      url: 'https://example.com/a',
      title: 'Alpha',
      snippet: 'Alpha snippet',
      content: '# Alpha\n\nBody text.',
      publishedAt: '2026-01-01',
    })
    expect(outcome.results[1].content).toBeNull()
  })

  it('appends a site filter to the query', async () => {
    const bodies: string[] = []
    const http = createStubHttpClient((_url, init) => {
      bodies.push(String(init?.body ?? ''))
      return { body: SEARCH_BODY }
    })
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    await adapter.search({ query: 'pricing', limit: 5, site: 'example.com' }, createTestContext({ http }))

    expect(JSON.parse(bodies[0]).query).toBe('pricing site:example.com')
  })

  it('reports an unrecognized payload as an error rather than crashing', async () => {
    const http = createStubHttpClient(() => ({ body: '{"unexpected":true,"data":"nope"}' }))
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    const outcome = await adapter.search({ query: 'x', limit: 5 }, createTestContext({ http }))

    expect(outcome).toMatchObject({ status: 'error' })
  })

  it('reports a truncated response explicitly instead of unrecognized shape', async () => {
    const http = createStubHttpClient(() => ({ body: '{"success":true,"data":{"web":[', truncated: true }))
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    const outcome = await adapter.search({ query: 'x', limit: 5 }, createTestContext({ http }))

    expect(outcome).toMatchObject({ status: 'error', retriable: false })
    if (outcome.status === 'error') expect(outcome.reason).toMatch(/truncated/i)
  })

  it('returns empty rather than ok when the vendor found nothing', async () => {
    const http = createStubHttpClient(() => ({ body: JSON.stringify({ success: true, data: { web: [] } }) }))
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    const outcome = await adapter.search({ query: 'x', limit: 5 }, createTestContext({ http }))

    expect(outcome.status).toBe('empty')
  })

  it('scrapes a page into readable text via /v2/scrape', async () => {
    const urls: string[] = []
    const http = createStubHttpClient((url) => {
      urls.push(url)
      return {
        body: JSON.stringify({
          success: true,
          data: {
            markdown: 'Rendered content',
            metadata: { title: 'Title', sourceURL: 'https://example.com/a', statusCode: 200 },
          },
        }),
      }
    })
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    const outcome = await adapter.fetch?.({ url: 'https://example.com/a' }, createTestContext({ http }))

    expect(urls[0]).toMatch(/\/v2\/scrape$/)
    expect(outcome).toMatchObject({
      status: 'ok',
      page: { title: 'Title', text: 'Rendered content', renderedWith: 'browser' },
    })
  })

  it('calls /v2/search and falls back to metadata title and description', async () => {
    const urls: string[] = []
    const http = createStubHttpClient((url) => {
      urls.push(url)
      return {
        body: JSON.stringify({
          success: true,
          data: {
            web: [
              {
                url: 'https://example.com/meta',
                markdown: '# Meta page',
                metadata: { title: 'Meta Title', description: 'Meta Description' },
              },
            ],
          },
        }),
      }
    })
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    const outcome = await adapter.search({ query: 'x', limit: 5 }, createTestContext({ http }))

    expect(urls[0]).toMatch(/\/v2\/search$/)
    expect(outcome).toMatchObject({
      status: 'ok',
      results: [{ url: 'https://example.com/meta', title: 'Meta Title', snippet: 'Meta Description', content: '# Meta page' }],
    })
  })

  it('reports a truncated scrape response explicitly instead of missing content', async () => {
    const http = createStubHttpClient(() => ({ body: '{"success":true,"data":{"markdown":"cut', truncated: true }))
    const adapter = createFirecrawlAdapter({ apiKey: 'k' })

    const outcome = await adapter.fetch?.({ url: 'https://example.com/a' }, createTestContext({ http }))

    expect(outcome).toMatchObject({ status: 'error', retriable: false })
    if (outcome?.status === 'error') expect(outcome.reason).toMatch(/truncated/i)
  })

  it('sends the API key as a bearer token', async () => {
    const seen: Array<Record<string, string> | undefined> = []
    const http = createStubHttpClient((_url, init) => {
      seen.push(init?.headers as Record<string, string> | undefined)
      return { body: SEARCH_BODY }
    })
    const adapter = createFirecrawlAdapter({ apiKey: 'secret-key' })

    await adapter.search({ query: 'x', limit: 5 }, createTestContext({ http }))

    expect(seen[0]?.authorization).toBe('Bearer secret-key')
  })
})

describeAdapterContract(
  firecrawlAdapterModule,
  {
    unconfiguredOptions: {},
    configuredOptions: { apiKey: 'test-key' },
    context: () => createTestContext({ http: createStubHttpClient(() => ({ body: SEARCH_BODY })) }),
  },
  { describe, it, expect: expect as never },
)

describe('firecrawl settings defaults', () => {
  it('declares the default each unset boolean and enum option resolves to', () => {
    const declared = describeOptionsSchema(firecrawlAdapterModule as never)
      .filter((field) => field.kind === 'boolean' || field.kind === 'enum')
      .map((field) => [field.name, field.default])
    expect(declared).toEqual([['includeContent', true]])
  })
})
