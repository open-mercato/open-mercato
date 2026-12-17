import { getMailkubeChannelAdapter } from '../adapter'
import { validateMailkubeCredentials } from '../validate-credentials'

const mockWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
    child: () => logger,
  }
  return { createLogger: () => logger }
})

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function stubFetch(response: Response | Error): jest.Mock {
  const fetchMock = jest.fn(async () => {
    if (response instanceof Error) throw response
    return response
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

const keyBody = { key_id: 'key-1', domain: { name: 'tenant.example' }, organization: { name: 'Tenant', alias: 'tenant' } }
const credentials = { apiKey: 'mk_tenant', fromAddress: 'no-reply@tenant.example' }

describe('validateMailkubeCredentials', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    mockWarn.mockClear()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('returns zod field errors without a request', async () => {
    const fetchMock = stubFetch(jsonResponse(200, keyBody))

    const empty = await validateMailkubeCredentials(undefined)
    expect(empty.ok).toBe(false)
    expect(Object.keys(empty.errors ?? {}).sort()).toEqual(['apiKey', 'fromAddress'])

    const badFrom = await validateMailkubeCredentials({ apiKey: 'mk_tenant', fromAddress: 'nope' })
    expect(Object.keys(badFrom.errors ?? {})).toEqual(['fromAddress'])

    await expect(validateMailkubeCredentials('not-an-object')).resolves.toEqual({ ok: false, errors: {} })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('accepts a key whose domain matches the From address', async () => {
    stubFetch(jsonResponse(200, keyBody))

    await expect(validateMailkubeCredentials(credentials)).resolves.toEqual({ ok: true })
    expect(mockWarn).not.toHaveBeenCalled()
  })

  it('maps each failure to a fixed field error and logs the cause without the key', async () => {
    const cases: Array<[Response | Error, Record<string, string>]> = [
      [jsonResponse(403, { name: 'invalid_api_key', message: 'Invalid API key' }), { apiKey: 'Mailkube rejected the API key.' }],
      [jsonResponse(200, { ...keyBody, domain: { name: 'other.example' } }), { fromAddress: 'Use an address on other.example, the domain this API key belongs to.' }],
      [jsonResponse(429, { name: 'rate_limit_exceeded', message: 'Slow down' }), { apiKey: 'Mailkube is throttling key checks; try again in a minute.' }],
      [new TypeError('fetch failed'), { apiKey: 'Could not reach Mailkube.' }],
    ]

    for (const [response, errors] of cases) {
      stubFetch(response)
      await expect(validateMailkubeCredentials(credentials)).resolves.toEqual({ ok: false, errors })
    }

    expect(mockWarn).toHaveBeenCalledTimes(4)
    expect(mockWarn).toHaveBeenCalledWith('Mailkube credential validation failed', expect.objectContaining({
      reason: 'api_rejected',
      status: 403,
      cause: 'AuthenticationError: Invalid API key',
    }))
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain('mk_tenant')
  })

  it('is what the adapter runs before the hub saves credentials', async () => {
    stubFetch(jsonResponse(403, { name: 'invalid_api_key', message: 'Invalid API key' }))

    await expect(getMailkubeChannelAdapter().validateCredentials!({
      providerKey: 'mailkube',
      credentials,
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    })).resolves.toEqual({ ok: false, errors: { apiKey: 'Mailkube rejected the API key.' } })
  })
})
