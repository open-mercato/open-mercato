import { MAILKUBE_VERIFY_TIMEOUT_MS, verifyMailkubeCredentials } from '../verify'

const credentials = { apiKey: 'mk_tenant', fromAddress: 'no-reply@Tenant.Example' }

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function apiKeyBody(domain: string): Record<string, unknown> {
  return {
    object: 'api_key',
    key_id: 'key-1',
    name: 'Production',
    created_at: '2026-11-30T09:00:00Z',
    allowed_source_ips: [],
    domain: { name: domain },
    organization: { name: 'Tenant', alias: 'tenant' },
    plan: { code: 'plan-1', name: 'Starter', status: 'active', quotas: [] },
  }
}

function stubFetch(response: Response | Error): jest.Mock {
  const fetchMock = jest.fn(async () => {
    if (response instanceof Error) throw response
    return response
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

describe('verifyMailkubeCredentials', () => {
  const originalEnv = process.env
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.MAILKUBE_BASE_URL
    delete process.env.MAILKUBE_LOG
  })

  afterEach(() => {
    process.env = originalEnv
    globalThis.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('reads GET /api-keys/me with the key and an 8 s timeout, and matches the domain case-insensitively', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout')
    const fetchMock = stubFetch(jsonResponse(200, apiKeyBody('tenant.example')))

    await expect(verifyMailkubeCredentials(credentials)).resolves.toEqual({ ok: true, domain: 'tenant.example' })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.mailkube.com/mta/v1/api-keys/me')
    expect(init.method).toBe('GET')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer mk_tenant')
    expect(timeout).toHaveBeenCalledWith(MAILKUBE_VERIFY_TIMEOUT_MS)
    expect(MAILKUBE_VERIFY_TIMEOUT_MS).toBe(8_000)
  })

  it('reports a From address off the key domain', async () => {
    stubFetch(jsonResponse(200, apiKeyBody('other.example')))

    await expect(verifyMailkubeCredentials(credentials)).resolves.toEqual({
      ok: false,
      reason: 'from_domain_mismatch',
      domain: 'other.example',
    })
  })

  it('maps 403 to api_rejected', async () => {
    stubFetch(jsonResponse(403, { name: 'invalid_api_key', message: 'Invalid API key', statusCode: 403 }))

    await expect(verifyMailkubeCredentials(credentials)).resolves.toEqual({
      ok: false,
      reason: 'api_rejected',
      status: 403,
      cause: 'AuthenticationError: Invalid API key',
    })
  })

  it('maps 429 to rate_limited, with retryAfter when the server sends one', async () => {
    const throttled = { name: 'rate_limit_exceeded', message: 'Too many requests', statusCode: 429 }

    stubFetch(jsonResponse(429, throttled, { 'retry-after': '42' }))
    await expect(verifyMailkubeCredentials(credentials)).resolves.toEqual(expect.objectContaining({
      ok: false,
      reason: 'rate_limited',
      status: 429,
      retryAfter: 42,
    }))

    stubFetch(jsonResponse(429, throttled))
    const result = await verifyMailkubeCredentials(credentials)
    expect(result).toEqual(expect.objectContaining({ reason: 'rate_limited' }))
    expect(result).not.toHaveProperty('retryAfter')
  })

  it('maps 5xx and network failures to request_failed', async () => {
    stubFetch(jsonResponse(503, { name: 'internal_error', message: 'Unavailable', statusCode: 503 }))
    await expect(verifyMailkubeCredentials(credentials)).resolves.toEqual({
      ok: false,
      reason: 'request_failed',
      status: 503,
      cause: 'ServerError: Unavailable',
    })

    stubFetch(new TypeError('getaddrinfo ENOTFOUND api.mailkube.com'))
    await expect(verifyMailkubeCredentials(credentials)).resolves.toEqual({
      ok: false,
      reason: 'request_failed',
      cause: 'ConnectionError: getaddrinfo ENOTFOUND api.mailkube.com',
    })
  })

  it('never puts the key in the reported cause', async () => {
    const fetchMock = stubFetch(jsonResponse(200, apiKeyBody('tenant.example')))

    const result = await verifyMailkubeCredentials({ apiKey: 'mk_secret\r\nX: y', fromAddress: 'a@tenant.example' })

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'request_failed' }))
    expect(JSON.stringify(result)).not.toContain('mk_secret')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
