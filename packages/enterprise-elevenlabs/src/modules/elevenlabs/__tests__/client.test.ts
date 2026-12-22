import { createElevenLabsClient, isElevenLabsApiError, type ElevenLabsFetch } from '../lib/client'
import {
  ELEVENLABS_REGION_BASE_URLS,
  normalizeElevenLabsRegion,
  resolveElevenLabsBaseUrl,
  resolveTestApiBaseUrlOverride,
} from '../lib/regions'

type Call = { url: string; init: RequestInit }

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function mockFetch(responses: Response[]): { fetchImpl: ElevenLabsFetch; calls: Call[] } {
  const calls: Call[] = []
  const queue = [...responses]
  const fetchImpl: ElevenLabsFetch = async (url, init) => {
    calls.push({ url, init })
    const next = queue.shift()
    if (!next) throw new Error('unexpected fetch')
    return next
  }
  return { fetchImpl, calls }
}

const API_KEY = 'xi_test_key_not_real'

describe('regions', () => {
  it('maps every region to its base URL', () => {
    expect(resolveElevenLabsBaseUrl('default')).toBe('https://api.elevenlabs.io')
    expect(resolveElevenLabsBaseUrl('us')).toBe('https://api.us.elevenlabs.io')
    expect(resolveElevenLabsBaseUrl('eu')).toBe('https://api.eu.residency.elevenlabs.io')
    expect(resolveElevenLabsBaseUrl('in')).toBe('https://api.in.residency.elevenlabs.io')
    expect(resolveElevenLabsBaseUrl('sg')).toBe('https://api.sg.residency.elevenlabs.io')
    expect(Object.keys(ELEVENLABS_REGION_BASE_URLS)).toHaveLength(5)
  })

  it('falls back to the global host for unknown values', () => {
    expect(normalizeElevenLabsRegion(' EU ')).toBe('eu')
    expect(normalizeElevenLabsRegion('mars')).toBe('default')
    expect(normalizeElevenLabsRegion(undefined)).toBe('default')
    expect(resolveElevenLabsBaseUrl(42)).toBe('https://api.elevenlabs.io')
  })

  it('honours the test base URL override only under the integration runner and for loopback hosts', () => {
    const testEnv = { OM_INTEGRATION_TEST: 'true', OM_TEST_MODE: '1' }
    expect(resolveTestApiBaseUrlOverride('http://127.0.0.1:5999/x', testEnv)).toBe('http://127.0.0.1:5999')
    expect(resolveTestApiBaseUrlOverride('http://localhost:5999', testEnv)).toBe('http://localhost:5999')
    expect(resolveTestApiBaseUrlOverride('https://evil.example.com', testEnv)).toBeNull()
    expect(resolveTestApiBaseUrlOverride('http://127.0.0.1:5999', { OM_INTEGRATION_TEST: 'true' })).toBeNull()
    expect(resolveTestApiBaseUrlOverride('http://127.0.0.1:5999', {})).toBeNull()
    expect(resolveTestApiBaseUrlOverride('file:///etc/passwd', testEnv)).toBeNull()
  })
})

describe('createElevenLabsClient', () => {
  it('refuses to build without an API key', () => {
    expect(() => createElevenLabsClient({ apiKey: '  ', baseUrl: 'https://api.elevenlabs.io' })).toThrow()
  })

  it('lists agents with the api key header and keeps unknown fields', async () => {
    const { fetchImpl, calls } = mockFetch([
      jsonResponse(200, {
        agents: [{ agent_id: 'agent_1', name: 'Support', tags: ['a'], extra_field: { nested: true } }],
        next_cursor: 'cur_2',
        has_more: true,
        unknown_top_level: 1,
      }),
    ])
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.eu.residency.elevenlabs.io/', fetchImpl })
    const result = await client.listAgents({ search: ' supp ', pageSize: 500 })
    expect(result.nextCursor).toBe('cur_2')
    expect(result.hasMore).toBe(true)
    expect(result.agents[0].agent_id).toBe('agent_1')
    expect((result.agents[0] as Record<string, unknown>).extra_field).toEqual({ nested: true })
    const url = new URL(calls[0].url)
    expect(url.origin).toBe('https://api.eu.residency.elevenlabs.io')
    expect(url.pathname).toBe('/v1/convai/agents')
    expect(url.searchParams.get('page_size')).toBe('100')
    expect(url.searchParams.get('search')).toBe('supp')
    expect(url.searchParams.has('cursor')).toBe(false)
    expect((calls[0].init.headers as Record<string, string>)['xi-api-key']).toBe(API_KEY)
  })

  it('creates webhook tools wrapped in tool_config', async () => {
    const { fetchImpl, calls } = mockFetch([jsonResponse(200, { id: 'tool_1', tool_config: { name: 'om_x' } })])
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.elevenlabs.io', fetchImpl })
    const tool = await client.createTool({
      type: 'webhook',
      name: 'om_x',
      description: 'x',
      response_timeout_secs: 5,
      tool_error_handling_mode: 'passthrough',
      api_schema: {
        url: 'https://om.example.com/api/elevenlabs/b/k/tools/x',
        method: 'POST',
        request_headers: {},
        request_body_schema: { type: 'object', properties: {} },
      },
    })
    expect(tool.id).toBe('tool_1')
    expect(calls[0].init.method).toBe('POST')
    const body = JSON.parse(String(calls[0].init.body))
    expect(body.tool_config.name).toBe('om_x')
  })

  it('maps workspace webhook creation to id + secret', async () => {
    const { fetchImpl, calls } = mockFetch([jsonResponse(200, { webhook_id: 'wh_1', webhook_secret: 'whsec_x' })])
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.elevenlabs.io', fetchImpl })
    const created = await client.createWorkspaceWebhook({ name: 'Open Mercato', webhookUrl: 'https://om.example.com/hook' })
    expect(created).toEqual({ webhookId: 'wh_1', webhookSecret: 'whsec_x' })
    const body = JSON.parse(String(calls[0].init.body))
    expect(body.settings).toEqual({ auth_type: 'hmac', name: 'Open Mercato', webhook_url: 'https://om.example.com/hook' })
  })

  it('reads a conversation token with the agent id query', async () => {
    const { fetchImpl, calls } = mockFetch([jsonResponse(200, { token: 'tok', conversation_id: 'conv_1' })])
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.elevenlabs.io', fetchImpl })
    await expect(client.getConversationToken('agent_1', { branchId: 'br_1' })).resolves.toEqual({ token: 'tok', conversationId: 'conv_1' })
    const url = new URL(calls[0].url)
    expect(url.pathname).toBe('/v1/convai/conversation/token')
    expect(url.searchParams.get('agent_id')).toBe('agent_1')
    expect(url.searchParams.get('branch_id')).toBe('br_1')
  })

  it('maps HTTP errors to typed codes with retry-after', async () => {
    const { fetchImpl } = mockFetch([
      jsonResponse(429, { detail: { status: 'too_many_concurrent_requests' } }, { 'retry-after': '7' }),
      jsonResponse(401, { detail: 'bad key' }),
      jsonResponse(404, {}),
    ])
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.elevenlabs.io', fetchImpl })
    const rateLimited = await client.getAgent('a').catch((error: unknown) => error)
    expect(isElevenLabsApiError(rateLimited) && rateLimited.code).toBe('rate_limited')
    expect(isElevenLabsApiError(rateLimited) && rateLimited.retryAfterSeconds).toBe(7)
    expect(isElevenLabsApiError(rateLimited) && rateLimited.detailCode).toBe('too_many_concurrent_requests')
    const unauthorized = await client.getAgent('a').catch((error: unknown) => error)
    expect(isElevenLabsApiError(unauthorized) && unauthorized.code).toBe('unauthorized')
    const missing = await client.deleteTool('t').catch((error: unknown) => error)
    expect(isElevenLabsApiError(missing) && missing.code).toBe('not_found')
  })

  it('never puts the api key into error messages', async () => {
    const { fetchImpl } = mockFetch([jsonResponse(500, { message: 'boom' })])
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.elevenlabs.io', fetchImpl })
    const error = await client.listTools().catch((caught: unknown) => caught)
    expect(isElevenLabsApiError(error)).toBe(true)
    expect(String((error as Error).message)).not.toContain(API_KEY)
  })

  it('rejects payloads that miss required fields', async () => {
    const { fetchImpl } = mockFetch([jsonResponse(200, { conversation_id: 'c' })])
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.elevenlabs.io', fetchImpl })
    const error = await client.getConversationToken('a').catch((caught: unknown) => caught)
    expect(isElevenLabsApiError(error) && error.code).toBe('invalid_response')
  })

  it('reports network failures as network_error', async () => {
    const fetchImpl: ElevenLabsFetch = async () => {
      throw new TypeError('fetch failed')
    }
    const client = createElevenLabsClient({ apiKey: API_KEY, baseUrl: 'https://api.elevenlabs.io', fetchImpl })
    const error = await client.listAgents().catch((caught: unknown) => caught)
    expect(isElevenLabsApiError(error) && error.code).toBe('network_error')
  })
})
