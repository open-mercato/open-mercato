import { channelMailkubeHealthCheck } from '../health'

const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
const credentials = { apiKey: 'mk_tenant', fromAddress: 'no-reply@tenant.example' }

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function stubFetch(response: Response | Error): jest.Mock {
  const fetchMock = jest.fn(async () => {
    if (response instanceof Error) throw response
    return response
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

const keyBody = {
  key_id: 'key-1',
  domain: { name: 'tenant.example' },
  organization: { name: 'Tenant', alias: 'tenant' },
  plan: { code: 'plan-1', name: 'Starter', status: 'active', quotas: [{ name: 'emails_per_day', limit: 100, used: 1, remaining: 99, period: '2026-12-15' }] },
}

describe('channelMailkubeHealthCheck', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('reports invalid credentials without a request', async () => {
    const fetchMock = stubFetch(jsonResponse(200, keyBody))

    for (const value of [null, { apiKey: '', fromAddress: 'no-reply@tenant.example' }, { apiKey: 'mk', fromAddress: 'nope' }]) {
      await expect(channelMailkubeHealthCheck.check(value, scope)).resolves.toEqual({
        status: 'unhealthy',
        message: 'Mailkube credentials are invalid',
        details: { reason: 'invalid_credentials' },
      })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is healthy for a key on the From domain and returns only the endpoint and domain', async () => {
    stubFetch(jsonResponse(200, keyBody))

    await expect(channelMailkubeHealthCheck.check(credentials, scope)).resolves.toEqual({
      status: 'healthy',
      message: 'Mailkube API key is valid for its sending domain',
      details: { endpoint: 'api-keys/me', domain: 'tenant.example' },
    })
  })

  it('reports each failure reason, and retryAfter when throttled', async () => {
    const cases: Array<[Response | Error, Record<string, unknown>, string]> = [
      [jsonResponse(200, { ...keyBody, domain: { name: 'other.example' } }), { reason: 'from_domain_mismatch' }, 'The From address is not on other.example, the domain this API key belongs to'],
      [jsonResponse(403, { name: 'invalid_api_key', message: 'Invalid API key' }), { reason: 'api_rejected' }, 'Mailkube rejected the API key'],
      [jsonResponse(429, { name: 'rate_limit_exceeded', message: 'Slow down' }, { 'retry-after': '20' }), { reason: 'rate_limited', retryAfter: 20 }, 'Mailkube is throttling key checks'],
      [new TypeError('fetch failed'), { reason: 'request_failed' }, 'Could not reach Mailkube'],
    ]

    for (const [response, details, message] of cases) {
      stubFetch(response)
      await expect(channelMailkubeHealthCheck.check(credentials, scope)).resolves.toEqual({
        status: 'unhealthy',
        message,
        details,
      })
    }
  })
})
