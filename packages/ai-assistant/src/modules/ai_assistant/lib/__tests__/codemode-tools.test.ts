import type { McpToolContext } from '../types'
import { getApiEndpoints, getRawOpenApiSpec } from '../api-endpoint-index'
import { fetchWithTimeout } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { getToolRegistry } from '../tool-registry'
import {
  authorizeCodeModeApiRequest,
  CODE_MODE_MAX_API_CALLS,
  CODE_MODE_MAX_CONCURRENT_GLOBAL,
  CODE_MODE_MAX_CONCURRENT_PER_TENANT,
  CODE_MODE_MAX_CONCURRENT_PER_USER,
  CODE_MODE_MAX_MUTATION_CALLS,
  CODE_MODE_MAX_WAIT_QUEUE,
  CODE_MODE_MAX_WAITERS_PER_TENANT,
  CODE_MODE_REQUIRED_FEATURES,
  CODE_MODE_RESERVED_IDLE_TENANT_SLOTS,
  CODE_MODE_SLOT_WAIT_TIMEOUT_MS,
  createApiRequestFn,
  createCodeModeConcurrencyLimiter,
  getCodeModeConcurrencySnapshot,
  isUnsafeApiRequestPath,
  isUnsafeHttpMethod,
  loadCodeModeTools,
  matchApiEndpointPath,
  resetCodeModeConcurrencySlots,
  resolveCodeModeSlotKeys,
} from '../codemode-tools'

jest.mock('../api-endpoint-index', () => ({
  getApiEndpoints: jest.fn(),
  getRawOpenApiSpec: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/http/fetchWithTimeout', () => ({
  fetchWithTimeout: jest.fn(),
  resolveTimeoutMs: jest.fn(() => 30000),
}))

const mockedGetApiEndpoints = jest.mocked(getApiEndpoints)
const mockedGetRawOpenApiSpec = jest.mocked(getRawOpenApiSpec)
const mockedFetchWithTimeout = jest.mocked(fetchWithTimeout)

function okResponse() {
  return {
    ok: true,
    status: 200,
    text: jest.fn().mockResolvedValue('{}'),
  } as unknown as Response
}

/**
 * Replicate the execute() handler's per-run counters so the regression test
 * exercises the same accounting that gates real api.request() calls.
 */
function createCountingOnCall() {
  let apiCallCount = 0
  let mutationCallCount = 0
  const onCall = (normalizedMethod: string) => {
    apiCallCount++
    if (apiCallCount > CODE_MODE_MAX_API_CALLS) {
      throw new Error(`API call limit exceeded (max ${CODE_MODE_MAX_API_CALLS})`)
    }
    if (isUnsafeHttpMethod(normalizedMethod)) {
      mutationCallCount++
      if (mutationCallCount > CODE_MODE_MAX_MUTATION_CALLS) {
        throw new Error(`Mutation API call limit exceeded (max ${CODE_MODE_MAX_MUTATION_CALLS})`)
      }
    }
  }
  return {
    onCall,
    counts: () => ({ apiCallCount, mutationCallCount }),
  }
}

type MockRbacService = {
  hasAllFeatures: jest.Mock<boolean, [string[], string[]]>
}

function createContext(
  overrides: Partial<McpToolContext> = {},
  rbacService?: MockRbacService
): McpToolContext {
  const defaultRbacService: MockRbacService = rbacService ?? {
    hasAllFeatures: jest.fn((requiredFeatures: string[], userFeatures: string[]) =>
      requiredFeatures.every((feature) => userFeatures.includes(feature))
    ),
  }

  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    userFeatures: ['ai_assistant.view'],
    isSuperAdmin: false,
    apiKeySecret: 'omk_test.secret',
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') {
          return defaultRbacService
        }
        throw new Error(`Unknown dependency: ${name}`)
      }),
    } as unknown as McpToolContext['container'],
    ...overrides,
  }
}

describe('CODE_MODE_REQUIRED_FEATURES', () => {
  it('requires ai_assistant.view for Code Mode tools', () => {
    expect(CODE_MODE_REQUIRED_FEATURES).toEqual(['ai_assistant.view'])
  })
})

describe('matchApiEndpointPath', () => {
  it('matches OpenAPI path params against concrete request paths', () => {
    expect(
      matchApiEndpointPath('/api/customers/companies/{id}', '/api/customers/companies/company-1')
    ).toBe(true)
  })

  it('normalizes missing /api prefixes and query strings', () => {
    expect(
      matchApiEndpointPath('/api/customers/companies/{id}', 'customers/companies/company-1?expand=1')
    ).toBe(true)
  })

  it('rejects different resource paths', () => {
    expect(
      matchApiEndpointPath('/api/customers/companies/{id}', '/api/customers/people/person-1')
    ).toBe(false)
  })
})

describe('authorizeCodeModeApiRequest', () => {
  beforeEach(() => {
    mockedGetApiEndpoints.mockReset()
  })

  it('denies undocumented endpoints', async () => {
    mockedGetApiEndpoints.mockResolvedValue([])

    const result = await authorizeCodeModeApiRequest(
      createContext(),
      'DELETE',
      '/api/customers/companies'
    )

    expect(result).toEqual({
      allowed: false,
      statusCode: 403,
      error: 'Code Mode cannot call undocumented API endpoint DELETE /api/customers/companies',
    })
  })

  it('denies access when endpoint features are missing', async () => {
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'delete_companies',
        operationId: 'delete_companies',
        method: 'DELETE',
        path: '/api/customers/companies',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: ['customers.companies.delete'],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])

    const result = await authorizeCodeModeApiRequest(
      createContext({ userFeatures: ['ai_assistant.view'] }),
      'DELETE',
      '/api/customers/companies'
    )

    expect(result).toEqual({
      allowed: false,
      statusCode: 403,
      error: 'Insufficient permissions for DELETE /api/customers/companies',
      details: {
        requiredFeatures: ['customers.companies.delete'],
        operationId: 'delete_companies',
      },
    })
  })

  it('denies mutation endpoints that do not declare required features', async () => {
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'accept_quote',
        operationId: 'accept_quote',
        method: 'POST',
        path: '/api/sales/quotes/accept',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: [],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])

    const result = await authorizeCodeModeApiRequest(
      createContext(),
      'POST',
      '/api/sales/quotes/accept'
    )

    expect(result).toEqual({
      allowed: false,
      statusCode: 403,
      error: 'Code Mode cannot call mutation endpoint without declared required features: POST /api/sales/quotes/accept',
      details: {
        operationId: 'accept_quote',
      },
    })
  })

  it('allows documented reads without endpoint features', async () => {
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'list_companies',
        operationId: 'list_companies',
        method: 'GET',
        path: '/api/customers/companies',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: [],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])

    const result = await authorizeCodeModeApiRequest(
      createContext(),
      'GET',
      '/api/customers/companies'
    )

    expect(result).toEqual({
      allowed: true,
      endpoint: {
        id: 'list_companies',
        operationId: 'list_companies',
        method: 'GET',
        path: '/api/customers/companies',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: [],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    })
  })

  it('allows endpoint calls when user has the required feature', async () => {
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'delete_company',
        operationId: 'delete_company',
        method: 'DELETE',
        path: '/api/customers/companies/{id}',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: ['customers.companies.delete'],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])

    const result = await authorizeCodeModeApiRequest(
      createContext({ userFeatures: ['ai_assistant.view', 'customers.companies.delete'] }),
      'DELETE',
      '/api/customers/companies/company-1'
    )

    expect(result).toEqual({
      allowed: true,
      endpoint: {
        id: 'delete_company',
        operationId: 'delete_company',
        method: 'DELETE',
        path: '/api/customers/companies/{id}',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: ['customers.companies.delete'],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    })
  })
})

describe('path traversal hardening (issue #2667)', () => {
  describe('isUnsafeApiRequestPath', () => {
    it.each([
      '/api/foo/../admin',
      '/api/foo/..',
      '/api/foo/./admin',
      '/api/.',
      '/api/foo/%2e%2e/admin',
      '/api/foo/%2E%2E/admin',
      '/api/foo/%2e./admin',
      '/api/foo/.%2e/admin',
      '/api/foo/%2e/admin',
      '/api/foo\\admin',
      '/api/foo%2fadmin',
      '/api/foo%2Fadmin',
      '/api/foo%5cadmin',
      'foo/../admin',
      '/api/foo/../admin?expand=1',
      // Raw ASCII tab/newline/CR are stripped by the WHATWG URL parser before
      // the fetch, so `.<ctrl>.` collapses to `..` on the wire.
      '/api/foo/.\t./admin',
      '/api/foo/.\n./admin',
      '/api/foo/.\r./admin',
      '/api/foo/\t../admin',
      // Fragment, query-string, percent-encoded fragment/query, and whitespace smuggling (AI-08)
      '/api/customers/companies/..#',
      '/api/customers/companies/target-sibling#/notes',
      '/api/customers/companies/#',
      '/api/customers/companies/%23',
      '/api/customers/companies?expand=1',
      '/api/customers/companies/123%3fa=1',
      '/api/customers/companies/a b',
    ])('flags %s as unsafe', (path) => {
      expect(isUnsafeApiRequestPath(path)).toBe(true)
    })

    it.each([
      '/api/customers/companies',
      '/api/customers/companies/company-1',
      '/api/catalog/products/1.2.3',
      '/api/customers/companies/00000000-0000-0000-0000-000000000000',
    ])('treats %s as safe', (path) => {
      expect(isUnsafeApiRequestPath(path)).toBe(false)
    })
  })

  it('blocks fragment smuggling and oversized responses in createApiRequestFn (AI-08, AI-19)', async () => {
    mockedGetApiEndpoints.mockReset()
    mockedFetchWithTimeout.mockReset()
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'get_company',
        operationId: 'get_company',
        method: 'GET',
        path: '/api/customers/companies/{id}',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: [],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
      {
        id: 'get_company_notes',
        operationId: 'get_company_notes',
        method: 'GET',
        path: '/api/customers/companies/{id}/notes',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: [],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])

    const apiRequest = createApiRequestFn(createContext(), () => {}, { maxResponseBytes: 64 })
    for (const smuggled of [
      '/api/customers/companies/..#',
      '/api/customers/companies/target-sibling#/notes',
      '/api/customers/companies/#',
    ]) {
      const blocked = (await apiRequest({ method: 'GET', path: smuggled })) as {
        success: boolean
        statusCode: number
      }
      expect(blocked.success).toBe(false)
      expect(blocked.statusCode).toBe(403)
    }
    expect(mockedFetchWithTimeout).not.toHaveBeenCalled()

    // Oversized response rejected before parsing
    mockedFetchWithTimeout.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: jest.fn().mockResolvedValue('x'.repeat(200)),
    } as unknown as Response)
    const oversized = (await apiRequest({
      method: 'GET',
      path: '/api/customers/companies/company-1',
    })) as { success: boolean; statusCode: number; error?: string }
    expect(oversized.success).toBe(false)
    expect(oversized.error).toMatch(/exceeded maximum size/i)
  })

  it('denies a traversal path even when a parameterized endpoint would match', async () => {
    mockedGetApiEndpoints.mockReset()
    // A documented read the user is authorized for. The un-normalized segment
    // matcher would have accepted '/api/foo/..' against '/api/foo/{id}', then
    // the wire fetch would collapse it to '/api/admin'. The guard blocks it.
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'get_foo',
        operationId: 'get_foo',
        method: 'GET',
        path: '/api/foo/{id}',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: [],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])

    const result = await authorizeCodeModeApiRequest(createContext(), 'GET', '/api/foo/..')

    expect(result).toEqual({
      allowed: false,
      statusCode: 403,
      error: 'Code Mode rejected unsafe API path: GET /api/foo/..',
    })
  })

  describe('URL fragment hardening (issue #13947)', () => {
    const notesEndpoint = {
      id: 'create_person_note',
      operationId: 'create_person_note',
      method: 'POST',
      path: '/api/customers/{id}/notes',
      summary: '',
      description: '',
      tags: [],
      requiredFeatures: ['customers.notes.create'],
      parameters: [],
      requestBodySchema: null,
      deprecated: false,
    }

    it.each([
      '/api/customers/people#/notes',
      '/api/customers/people#',
      '/api/customers/people?expand=1#/notes',
      'customers/people#/notes',
    ])('flags %s as unsafe', (path) => {
      expect(isUnsafeApiRequestPath(path)).toBe(true)
    })

    it('still matches the endpoint the fragment would have smuggled past the check', () => {
      expect(matchApiEndpointPath('/api/customers/{id}/notes', '/api/customers/people#/notes')).toBe(true)
    })

    it('denies a fragment path even when a parameterized endpoint would match', async () => {
      mockedGetApiEndpoints.mockReset()
      mockedGetApiEndpoints.mockResolvedValue([notesEndpoint])

      const result = await authorizeCodeModeApiRequest(
        createContext({ userFeatures: ['ai_assistant.view', 'customers.notes.create'] }),
        'POST',
        '/api/customers/people#/notes'
      )

      expect(result).toEqual({
        allowed: false,
        statusCode: 403,
        error: 'Code Mode rejected unsafe API path: POST /api/customers/people#/notes',
      })
    })

    it('never issues the wire request for a fragment path', async () => {
      mockedGetApiEndpoints.mockReset()
      mockedFetchWithTimeout.mockReset()
      mockedFetchWithTimeout.mockResolvedValue(okResponse())
      mockedGetApiEndpoints.mockResolvedValue([notesEndpoint])

      const apiRequest = createApiRequestFn(
        createContext({ userFeatures: ['ai_assistant.view', 'customers.notes.create'] }),
        () => {}
      )

      const result = (await apiRequest({
        method: 'POST',
        path: '/api/customers/people#/notes',
        body: {},
      })) as { success: boolean; statusCode: number }

      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(403)
      expect(mockedFetchWithTimeout).not.toHaveBeenCalled()
    })

    it('still sends the same path without the fragment', async () => {
      mockedGetApiEndpoints.mockReset()
      mockedFetchWithTimeout.mockReset()
      mockedFetchWithTimeout.mockResolvedValue(okResponse())
      mockedGetApiEndpoints.mockResolvedValue([notesEndpoint])

      const apiRequest = createApiRequestFn(
        createContext({ userFeatures: ['ai_assistant.view', 'customers.notes.create'] }),
        () => {}
      )

      const result = (await apiRequest({
        method: 'POST',
        path: '/api/customers/person-1/notes',
        body: {},
      })) as { success: boolean }

      expect(result.success).toBe(true)
      expect(mockedFetchWithTimeout).toHaveBeenCalledTimes(1)
      const [sentUrl] = mockedFetchWithTimeout.mock.calls[0] as [string]
      expect(new URL(sentUrl).pathname).toBe('/api/customers/person-1/notes')
    })
  })

  it('never issues the wire request for a traversal path', async () => {
    mockedGetApiEndpoints.mockReset()
    mockedFetchWithTimeout.mockReset()
    mockedFetchWithTimeout.mockResolvedValue(okResponse())
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'create_company',
        operationId: 'create_company',
        method: 'POST',
        path: '/api/customers/companies',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: ['customers.companies.create'],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])

    const apiRequest = createApiRequestFn(
      createContext({ userFeatures: ['ai_assistant.view', 'customers.companies.create'] }),
      () => {}
    )

    const result = (await apiRequest({
      method: 'POST',
      path: '/api/customers/companies/../admin',
      body: {},
    })) as { success: boolean; statusCode: number }

    expect(result.success).toBe(false)
    expect(result.statusCode).toBe(403)
    expect(mockedFetchWithTimeout).not.toHaveBeenCalled()
  })
})

describe('mutation call cap (issue #2724)', () => {
  beforeEach(() => {
    mockedGetApiEndpoints.mockReset()
    mockedFetchWithTimeout.mockReset()
    mockedFetchWithTimeout.mockResolvedValue(okResponse())
    // Documented, feature-authorized POST endpoint so RBAC always allows the call.
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'create_company',
        operationId: 'create_company',
        method: 'POST',
        path: '/api/customers/companies',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: ['customers.companies.create'],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])
  })

  function authorizedContext(): McpToolContext {
    return createContext({
      userFeatures: ['ai_assistant.view', 'customers.companies.create'],
    })
  }

  it('counts a dynamically-built POST method against the mutation cap', async () => {
    const { onCall, counts } = createCountingOnCall()
    const apiRequest = createApiRequestFn(authorizedContext(), onCall)

    // The method string is built at runtime — the old static regex never saw it.
    const dynamicMethod = 'PO' + 'ST'
    await apiRequest({ method: dynamicMethod, path: '/api/customers/companies', body: {} })

    expect(counts()).toEqual({ apiCallCount: 1, mutationCallCount: 1 })
  })

  it('refuses once the dynamically-built mutation cap is exceeded', async () => {
    const { onCall } = createCountingOnCall()
    const apiRequest = createApiRequestFn(authorizedContext(), onCall)

    const dynamicMethod = ['P', 'O', 'S', 'T'].join('')
    for (let index = 0; index < CODE_MODE_MAX_MUTATION_CALLS; index++) {
      await apiRequest({ method: dynamicMethod, path: '/api/customers/companies', body: {} })
    }

    await expect(
      apiRequest({ method: dynamicMethod, path: '/api/customers/companies', body: {} })
    ).rejects.toThrow(`Mutation API call limit exceeded (max ${CODE_MODE_MAX_MUTATION_CALLS})`)

    // Authorized mutations actually hit fetch up to the cap; the cap throws before fetch on the overflow call.
    expect(mockedFetchWithTimeout).toHaveBeenCalledTimes(CODE_MODE_MAX_MUTATION_CALLS)
  })

  it('does not charge GET reads against the mutation cap', async () => {
    mockedGetApiEndpoints.mockResolvedValue([
      {
        id: 'list_companies',
        operationId: 'list_companies',
        method: 'GET',
        path: '/api/customers/companies',
        summary: '',
        description: '',
        tags: [],
        requiredFeatures: [],
        parameters: [],
        requestBodySchema: null,
        deprecated: false,
      },
    ])
    const { onCall, counts } = createCountingOnCall()
    const apiRequest = createApiRequestFn(createContext(), onCall)

    for (let index = 0; index < CODE_MODE_MAX_MUTATION_CALLS + 5; index++) {
      await apiRequest({ method: 'get', path: '/api/customers/companies' })
    }

    expect(counts()).toEqual({ apiCallCount: CODE_MODE_MAX_MUTATION_CALLS + 5, mutationCallCount: 0 })
  })
})

describe('scope enforcement (issue #2658)', () => {
  const listCompaniesEndpoint = {
    id: 'list_companies',
    operationId: 'list_companies',
    method: 'GET',
    path: '/api/customers/companies',
    summary: '',
    description: '',
    tags: [],
    requiredFeatures: [],
    parameters: [],
    requestBodySchema: null,
    deprecated: false,
  }
  const createCompanyEndpoint = {
    id: 'create_company',
    operationId: 'create_company',
    method: 'POST',
    path: '/api/customers/companies',
    summary: '',
    description: '',
    tags: [],
    requiredFeatures: ['customers.companies.create'],
    parameters: [],
    requestBodySchema: null,
    deprecated: false,
  }

  beforeEach(() => {
    mockedGetApiEndpoints.mockReset()
    mockedFetchWithTimeout.mockReset()
    mockedFetchWithTimeout.mockResolvedValue(okResponse())
  })

  function fetchedUrl(): URL {
    const [url] = mockedFetchWithTimeout.mock.calls[0]
    return new URL(url as string)
  }
  function fetchedBody(): Record<string, unknown> {
    const [, init] = mockedFetchWithTimeout.mock.calls[0]
    return JSON.parse((init as { body: string }).body)
  }
  function creatorContext(scope: Partial<McpToolContext> = {}): McpToolContext {
    return createContext({
      userFeatures: ['ai_assistant.view', 'customers.companies.create'],
      ...scope,
    })
  }

  it('drops AI-supplied query scope when ctx scope is null (fail closed)', async () => {
    mockedGetApiEndpoints.mockResolvedValue([listCompaniesEndpoint])
    const apiRequest = createApiRequestFn(
      createContext({ tenantId: null, organizationId: null }),
      () => {}
    )

    await apiRequest({
      method: 'GET',
      path: '/api/customers/companies',
      query: { tenantId: 'evil', organizationId: 'evil-org', city: 'NYC' },
    })

    const params = fetchedUrl().searchParams
    expect(params.get('tenantId')).toBeNull()
    expect(params.get('organizationId')).toBeNull()
    expect(params.get('city')).toBe('NYC')
  })

  it('overrides AI-supplied query scope with ctx scope', async () => {
    mockedGetApiEndpoints.mockResolvedValue([listCompaniesEndpoint])
    const apiRequest = createApiRequestFn(createContext(), () => {})

    await apiRequest({
      method: 'GET',
      path: '/api/customers/companies',
      query: { tenantId: 'evil' },
    })

    expect(fetchedUrl().searchParams.get('tenantId')).toBe('tenant-1')
  })

  it('strips AI-supplied body scope when ctx scope is null', async () => {
    mockedGetApiEndpoints.mockResolvedValue([createCompanyEndpoint])
    const apiRequest = createApiRequestFn(
      creatorContext({ tenantId: null, organizationId: null }),
      () => {}
    )

    await apiRequest({
      method: 'POST',
      path: '/api/customers/companies',
      body: { name: 'Acme', tenantId: 'evil', organizationId: 'evil-org' },
    })

    const body = fetchedBody()
    expect(body.name).toBe('Acme')
    expect('tenantId' in body).toBe(false)
    expect('organizationId' in body).toBe(false)
  })

  it('overrides AI-supplied body scope with ctx scope', async () => {
    mockedGetApiEndpoints.mockResolvedValue([createCompanyEndpoint])
    const apiRequest = createApiRequestFn(creatorContext(), () => {})

    await apiRequest({
      method: 'POST',
      path: '/api/customers/companies',
      body: { name: 'Acme', tenantId: 'evil' },
    })

    const body = fetchedBody()
    expect(body.tenantId).toBe('tenant-1')
    expect(body.organizationId).toBe('org-1')
  })

  it('enforces query scope on non-GET methods too (not only GET)', async () => {
    mockedGetApiEndpoints.mockResolvedValue([createCompanyEndpoint])
    const apiRequest = createApiRequestFn(creatorContext(), () => {})

    await apiRequest({
      method: 'POST',
      path: '/api/customers/companies',
      query: { tenantId: 'evil' },
      body: {},
    })

    expect(fetchedUrl().searchParams.get('tenantId')).toBe('tenant-1')
  })

  it('drops dangerous prototype-pollution keys from the body', async () => {
    mockedGetApiEndpoints.mockResolvedValue([createCompanyEndpoint])
    const apiRequest = createApiRequestFn(creatorContext(), () => {})

    await apiRequest({
      method: 'POST',
      path: '/api/customers/companies',
      body: { name: 'Acme', ['__proto__']: { polluted: true } } as Record<string, unknown>,
    })

    const body = fetchedBody()
    expect(body.name).toBe('Acme')
    expect(Object.prototype.hasOwnProperty.call(body, '__proto__')).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('Code Mode concurrency slot limiter (issue #13896)', () => {
  describe('resolveCodeModeSlotKeys', () => {
    it('shares one per-user bucket across session and user-bound API keys for the same owner', () => {
      const sessionKeys = resolveCodeModeSlotKeys({
        tenantId: 'tenant-1',
        userId: 'user-1',
      })
      const boundKeyKeys = resolveCodeModeSlotKeys({
        tenantId: 'tenant-1',
        userId: 'api_key:key-1',
        apiKeyUserId: 'user-1',
        principalApiKeyId: 'key-1',
      })
      const requesterBoundKeys = resolveCodeModeSlotKeys({
        tenantId: 'tenant-1',
        userId: 'api_key:key-2',
        requesterUserId: 'user-1',
        apiKeyId: 'key-2',
      })

      expect(sessionKeys).toEqual({ tenantKey: 'tenant-1', userKey: 'tenant-1:user:user-1' })
      expect(boundKeyKeys).toEqual(sessionKeys)
      expect(requesterBoundKeys).toEqual(sessionKeys)
    })

    it('isolates unbound machine keys and scopes identical user IDs per tenant', () => {
      const machineKey = resolveCodeModeSlotKeys({
        tenantId: 'tenant-1',
        userId: null,
        apiKeyId: 'key-machine',
      })
      const tenantA = resolveCodeModeSlotKeys({ tenantId: 'tenant-a', userId: 'u1' })
      const tenantB = resolveCodeModeSlotKeys({ tenantId: 'tenant-b', userId: 'u1' })
      const anon = resolveCodeModeSlotKeys({ tenantId: null, userId: null })

      expect(machineKey).toEqual({ tenantKey: 'tenant-1', userKey: 'tenant-1:key:key-machine' })
      expect(tenantA.userKey).not.toBe(tenantB.userKey)
      expect(anon).toEqual({ tenantKey: 'no-tenant', userKey: 'no-tenant:user:anonymous' })
    })
  })

  describe('createCodeModeConcurrencyLimiter', () => {
    it('enforces per-user, per-tenant, reserved headroom, and global caps independently', () => {
      const limiter = createCodeModeConcurrencyLimiter()
      expect(CODE_MODE_MAX_CONCURRENT_GLOBAL).toBe(8)
      expect(CODE_MODE_MAX_CONCURRENT_PER_TENANT).toBe(4)
      expect(CODE_MODE_MAX_CONCURRENT_PER_USER).toBe(2)
      expect(CODE_MODE_RESERVED_IDLE_TENANT_SLOTS).toBe(2)
      expect(CODE_MODE_SLOT_WAIT_TIMEOUT_MS).toBeGreaterThan(0)
      expect(CODE_MODE_MAX_WAIT_QUEUE).toBeGreaterThan(0)
      expect(CODE_MODE_MAX_WAITERS_PER_TENANT).toBeGreaterThan(0)

      const releases: Array<() => void> = []

      // User 1 in Tenant 1 acquires 2 slots; 3rd fails with reason 'user'
      for (let index = 0; index < CODE_MODE_MAX_CONCURRENT_PER_USER; index++) {
        const slot = limiter.acquire({ tenantId: 't1', userId: 'u1' })
        expect(slot.acquired).toBe(true)
        releases.push(slot.release)
      }
      expect(limiter.acquire({ tenantId: 't1', userId: 'u1' })).toMatchObject({
        acquired: false,
        reason: 'user',
      })

      // User 2 in Tenant 1 still acquires 2 slots, reaching tenant cap (4)
      for (let index = 0; index < CODE_MODE_MAX_CONCURRENT_PER_USER; index++) {
        const slot = limiter.acquire({ tenantId: 't1', userId: 'u2' })
        expect(slot.acquired).toBe(true)
        releases.push(slot.release)
      }
      expect(limiter.acquire({ tenantId: 't1', userId: 'u3' })).toMatchObject({
        acquired: false,
        reason: 'tenant',
      })

      // Tenant 2 acquires 2 slots (reaching burst ceiling = 6); further burst slots are held back
      // as reserved headroom for idle tenants rather than letting 2 tenants exhaust all 8 slots.
      for (let index = 0; index < CODE_MODE_MAX_CONCURRENT_PER_USER; index++) {
        const slot = limiter.acquire({ tenantId: 't2', userId: 'u1' })
        expect(slot.acquired).toBe(true)
        releases.push(slot.release)
      }
      expect(limiter.acquire({ tenantId: 't2', userId: 'u2' })).toMatchObject({
        acquired: false,
        reason: 'reserved',
      })

      // Idle Tenants 3 and 4 can each acquire one of the reserved global slots
      const t3Slot = limiter.acquire({ tenantId: 't3', userId: 'u1' })
      expect(t3Slot.acquired).toBe(true)
      releases.push(t3Slot.release)
      expect(limiter.acquire({ tenantId: 't3', userId: 'u2' })).toMatchObject({
        acquired: false,
        reason: 'reserved',
      })

      const t4Slot = limiter.acquire({ tenantId: 't4', userId: 'u1' })
      expect(t4Slot.acquired).toBe(true)
      releases.push(t4Slot.release)

      // All 8 global slots are now occupied across 4 distinct tenants; Tenant 5 hits 'global'
      expect(limiter.acquire({ tenantId: 't5', userId: 'u1' })).toMatchObject({
        acquired: false,
        reason: 'global',
      })

      // Releasing slots is idempotent and clears map entries cleanly
      for (const release of releases) {
        release()
        release()
      }
      expect(limiter.getSnapshot()).toEqual({ global: 0, tenants: {}, users: {} })

      const afterRelease = limiter.acquire({ tenantId: 't5', userId: 'u1' })
      expect(afterRelease.acquired).toBe(true)
      afterRelease.release()
    })

    it('prevents two tenants from exhausting all global slots in sequential or interleaved acquisition (issue #14967)', () => {
      const limiter = createCodeModeConcurrencyLimiter()
      const releases: Array<() => void> = []

      // Interleaved acquisition by two tenants: each gets 3 slots (= 6 total), 4th is rejected as 'reserved'
      for (let round = 0; round < 4; round++) {
        const userId = round < 2 ? 'u1' : 'u2'
        const slot1 = limiter.acquire({ tenantId: 't1', userId })
        const slot2 = limiter.acquire({ tenantId: 't2', userId })
        if (slot1.acquired) releases.push(slot1.release)
        if (slot2.acquired) releases.push(slot2.release)
      }

      expect(limiter.getSnapshot().global).toBe(
        CODE_MODE_MAX_CONCURRENT_GLOBAL - CODE_MODE_RESERVED_IDLE_TENANT_SLOTS,
      )
      expect(limiter.getSnapshot().tenants).toEqual({ t1: 3, t2: 3 })

      // A 3rd tenant asking for a slot MUST succeed instead of failing with reason 'global'
      const t3Slot = limiter.acquire({ tenantId: 't3', userId: 'u1' })
      expect(t3Slot.acquired).toBe(true)

      // Even after t3 releases its slot, busy tenants t1/t2 still cannot consume the reserved headroom
      t3Slot.release()
      expect(limiter.acquire({ tenantId: 't1', userId: 'u2' })).toMatchObject({
        acquired: false,
        reason: 'reserved',
      })
      expect(limiter.acquire({ tenantId: 't2', userId: 'u2' })).toMatchObject({
        acquired: false,
        reason: 'reserved',
      })

      // Another idle tenant still succeeds immediately
      const t4Slot = limiter.acquire({ tenantId: 't4', userId: 'u1' })
      expect(t4Slot.acquired).toBe(true)
      t4Slot.release()

      for (const release of releases) release()
      expect(limiter.getSnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })

    it('queues idle tenants in strict per-tenant round-robin order when all global slots are full', async () => {
      const limiter = createCodeModeConcurrencyLimiter({
        global: 4,
        perTenant: 2,
        perUser: 2,
        reservedForIdleTenants: 2,
        waitTimeoutMs: 500,
      })

      // Fill all 4 global slots across 3 tenants (t1=2, t2=1, t3=1)
      const s1a = limiter.acquire({ tenantId: 't1', userId: 'u1' })
      const s1b = limiter.acquire({ tenantId: 't1', userId: 'u1' })
      const s2 = limiter.acquire({ tenantId: 't2', userId: 'u1' })
      const s3 = limiter.acquire({ tenantId: 't3', userId: 'u1' })
      expect(s1a.acquired && s1b.acquired && s2.acquired && s3.acquired).toBe(true)

      // Busy tenant fails fast without waiting in the queue
      const busyStart = Date.now()
      const busyRes = await limiter.acquireOrWait({ tenantId: 't2', userId: 'u2' }, { timeoutMs: 300 })
      expect(busyRes).toMatchObject({ acquired: false, reason: 'global' })
      expect(Date.now() - busyStart).toBeLessThan(100)

      // Two idle tenants queue: t4 submits two requests before t5 submits one
      const grantedOrder: string[] = []
      const t4Req1 = limiter.acquireOrWait({ tenantId: 't4', userId: 'u1' }).then((res) => {
        if (res.acquired) grantedOrder.push('t4:u1')
        return res
      })
      const t4Req2 = limiter.acquireOrWait({ tenantId: 't4', userId: 'u2' }).then((res) => {
        if (res.acquired) grantedOrder.push('t4:u2')
        return res
      })
      const t5Req1 = limiter.acquireOrWait({ tenantId: 't5', userId: 'u1' }).then((res) => {
        if (res.acquired) grantedOrder.push('t5:u1')
        return res
      })

      // Free 1 slot -> t4:u1 wins first
      s1a.release()
      const resT4First = await t4Req1
      expect(resT4First.acquired).toBe(true)

      // Free 2nd slot -> t5:u1 wins next (round-robin ahead of t4:u2)
      s1b.release()
      const resT5First = await t5Req1
      expect(resT5First.acquired).toBe(true)
      expect(grantedOrder).toEqual(['t4:u1', 't5:u1'])

      // Freeing t4:u1 makes t4 idle again -> t4:u2 immediately gets the slot
      resT4First.release()
      const resT4Second = await t4Req2
      expect(resT4Second.acquired).toBe(true)
      expect(grantedOrder).toEqual(['t4:u1', 't5:u1', 't4:u2'])

      resT5First.release()
      resT4Second.release()
      s2.release()
      s3.release()
      expect(limiter.getSnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })

    it('handles wait timeouts, abort signals, queue bounds, and reset cleanly', async () => {
      const limiter = createCodeModeConcurrencyLimiter({
        global: 2,
        perTenant: 2,
        perUser: 2,
        reservedForIdleTenants: 1,
        waitTimeoutMs: 50,
        maxWaitQueue: 2,
        maxWaitersPerTenant: 1,
      })

      const s1 = limiter.acquire({ tenantId: 't1', userId: 'u1' })
      const s2 = limiter.acquire({ tenantId: 't2', userId: 'u1' })
      expect(s1.acquired && s2.acquired).toBe(true)

      // Pre-aborted signal fails immediately
      const preAborted = new AbortController()
      preAborted.abort()
      const preAbortedRes = await limiter.acquireOrWait(
        { tenantId: 't3', userId: 'u1' },
        { signal: preAborted.signal, timeoutMs: 200 },
      )
      expect(preAbortedRes).toMatchObject({ acquired: false, reason: 'global' })

      // Mid-wait abort releases queue entry cleanly
      const abortController = new AbortController()
      const abortedPromise = limiter.acquireOrWait(
        { tenantId: 't3', userId: 'u1' },
        { signal: abortController.signal, timeoutMs: 500 },
      )
      // Second waiter for same tenant exceeds maxWaitersPerTenant=1 -> immediate rejection
      const overTenantQueue = await limiter.acquireOrWait(
        { tenantId: 't3', userId: 'u2' },
        { timeoutMs: 500 },
      )
      expect(overTenantQueue).toMatchObject({ acquired: false, reason: 'global' })

      abortController.abort()
      expect(await abortedPromise).toMatchObject({ acquired: false, reason: 'global' })

      // Global queue cap (maxWaitQueue=2): 3rd idle tenant fails fast while first 2 time out
      const w1 = limiter.acquireOrWait({ tenantId: 't4', userId: 'u1' }, { timeoutMs: 40 })
      const w2 = limiter.acquireOrWait({ tenantId: 't5', userId: 'u1' }, { timeoutMs: 40 })
      const w3 = await limiter.acquireOrWait({ tenantId: 't6', userId: 'u1' }, { timeoutMs: 40 })
      expect(w3).toMatchObject({ acquired: false, reason: 'global' })
      expect(await w1).toMatchObject({ acquired: false, reason: 'global' })
      expect(await w2).toMatchObject({ acquired: false, reason: 'global' })

      // Reset cancels pending waiters and ignores stale release calls from before reset
      const pendingBeforeReset = limiter.acquireOrWait({ tenantId: 't7', userId: 'u1' }, { timeoutMs: 500 })
      limiter.reset()
      expect(await pendingBeforeReset).toMatchObject({ acquired: false, reason: 'global' })

      const fresh = limiter.acquire({ tenantId: 't8', userId: 'u1' })
      expect(fresh.acquired).toBe(true)
      // Calling stale releases from before reset must not decrement the fresh slot
      s1.release()
      s2.release()
      expect(limiter.getSnapshot()).toEqual({
        global: 1,
        tenants: { t8: 1 },
        users: { 't8:user:u1': 1 },
      })
      fresh.release()
      expect(limiter.getSnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })

    it('supports disabling idle reservation and clamps reserved slots on small global caps', () => {
      const noReserve = createCodeModeConcurrencyLimiter({
        global: 4,
        perTenant: 2,
        perUser: 2,
        reservedForIdleTenants: 0,
      })
      const r1 = noReserve.acquire({ tenantId: 't1', userId: 'u1' })
      const r2 = noReserve.acquire({ tenantId: 't1', userId: 'u1' })
      const r3 = noReserve.acquire({ tenantId: 't2', userId: 'u1' })
      const r4 = noReserve.acquire({ tenantId: 't2', userId: 'u1' })
      expect(r1.acquired && r2.acquired && r3.acquired && r4.acquired).toBe(true)
      expect(noReserve.acquire({ tenantId: 't3', userId: 'u1' })).toMatchObject({
        acquired: false,
        reason: 'global',
      })
      r1.release()
      r2.release()
      r3.release()
      r4.release()

      const singleSlot = createCodeModeConcurrencyLimiter({
        global: 1,
        perTenant: 1,
        perUser: 1,
        reservedForIdleTenants: 2,
      })
      const only = singleSlot.acquire({ tenantId: 't1', userId: 'u1' })
      expect(only.acquired).toBe(true)
      expect(singleSlot.acquire({ tenantId: 't2', userId: 'u1' })).toMatchObject({
        acquired: false,
        reason: 'global',
      })
      only.release()
    })

    it('keeps a tenant second waiter from stealing reserved headroom, fails fast on reserved via acquireOrWait, prevents re-acquire starvation, and handles partial bucket aborts', async () => {
      const limiter = createCodeModeConcurrencyLimiter({
        global: 4,
        perTenant: 2,
        perUser: 2,
        reservedForIdleTenants: 2,
        waitTimeoutMs: 500,
        maxWaitersPerTenant: 2,
      })

      // Fill burst ceiling (2) with t1, leaving 2 reserved slots (global=2 < 4)
      const t1Slot1 = limiter.acquire({ tenantId: 't1', userId: 'u1' })
      const t1Slot2 = limiter.acquire({ tenantId: 't1', userId: 'u1' })
      expect(t1Slot1.acquired && t1Slot2.acquired).toBe(true)

      // Busy tenant calling acquireOrWait when global is in reserved range fails fast with 'reserved'
      const reservedStart = Date.now()
      const reservedResult = await limiter.acquireOrWait(
        { tenantId: 't1', userId: 'u2' },
        { timeoutMs: 300 },
      )
      expect(reservedResult).toMatchObject({ acquired: false, reason: 'tenant' })
      expect(Date.now() - reservedStart).toBeLessThan(100)

      // Idle t2 acquires slot 3; t2's 2nd slot via acquireOrWait hits 'reserved' and fails fast
      const t2Slot1 = limiter.acquire({ tenantId: 't2', userId: 'u1' })
      expect(t2Slot1.acquired).toBe(true)
      const t2ReservedStart = Date.now()
      const t2Reserved = await limiter.acquireOrWait(
        { tenantId: 't2', userId: 'u2' },
        { timeoutMs: 300 },
      )
      expect(t2Reserved).toMatchObject({ acquired: false, reason: 'reserved' })
      expect(Date.now() - t2ReservedStart).toBeLessThan(100)

      // Idle t3 fills slot 4 (global=4)
      const t3Slot1 = limiter.acquire({ tenantId: 't3', userId: 'u1' })
      expect(t3Slot1.acquired).toBe(true)

      // Idle t4 queues two waiters; t1 releases and immediately tries to re-acquire synchronously
      const t4Req1 = limiter.acquireOrWait({ tenantId: 't4', userId: 'u1' })
      const t4Req2 = limiter.acquireOrWait({ tenantId: 't4', userId: 'u2' })
      t1Slot1.release()
      const t1Reacquire = limiter.acquire({ tenantId: 't1', userId: 'u1' })
      expect(t1Reacquire).toMatchObject({ acquired: false, reason: 'global' })

      const resT4First = await t4Req1
      expect(resT4First.acquired).toBe(true)

      // Releasing t1Slot2 drops global to 3 (>= burstCeiling 2); t4 is already active so t4Req2
      // must NOT steal the reserved slot, leaving it immediately available for idle t5
      t1Slot2.release()
      expect(limiter.getSnapshot().global).toBe(3)
      expect(limiter.getSnapshot().tenants.t4).toBe(1)

      const t5Slot = limiter.acquire({ tenantId: 't5', userId: 'u1' })
      expect(t5Slot.acquired).toBe(true)

      // Partial bucket abort: t6 queues 2 waiters, aborts the first, second still survives and wins
      const abortFirst = new AbortController()
      const t6Aborted = limiter.acquireOrWait(
        { tenantId: 't6', userId: 'u1' },
        { signal: abortFirst.signal, timeoutMs: 500 },
      )
      const t6Surviving = limiter.acquireOrWait(
        { tenantId: 't6', userId: 'u2' },
        { timeoutMs: 500 },
      )
      abortFirst.abort()
      expect(await t6Aborted).toMatchObject({ acquired: false, reason: 'global' })

      // Freeing t5 hands the slot to t6Surviving (not t4Req2, because t4 is still active)
      t5Slot.release()
      const resT6Surviving = await t6Surviving
      expect(resT6Surviving.acquired).toBe(true)

      // Freeing t4's first slot lets t4Req2 acquire now that t4 is idle
      resT4First.release()
      const resT4Second = await t4Req2
      expect(resT4Second.acquired).toBe(true)

      resT4Second.release()
      resT6Surviving.release()
      t2Slot1.release()
      t3Slot1.release()
      expect(limiter.getSnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })
  })

  describe('Code Mode search & execute end-to-end integration', () => {
    function createDeferred<T = void>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }

    beforeEach(async () => {
      resetCodeModeConcurrencySlots()
      mockedGetApiEndpoints.mockReset()
      mockedGetRawOpenApiSpec.mockReset()
      mockedFetchWithTimeout.mockReset()

      mockedGetRawOpenApiSpec.mockResolvedValue({
        openapi: '3.0.0',
        info: { title: 'Test', version: '1.0.0' },
        paths: {
          '/api/customers/companies': {
            get: { summary: 'List companies' },
          },
        },
      })
      mockedGetApiEndpoints.mockResolvedValue([
        {
          id: 'list_companies',
          operationId: 'list_companies',
          method: 'GET',
          path: '/api/customers/companies',
          summary: 'List companies',
          description: '',
          tags: [],
          requiredFeatures: [],
          parameters: [],
          requestBodySchema: null,
          deprecated: false,
        },
      ])
      mockedFetchWithTimeout.mockResolvedValue(okResponse())
      await loadCodeModeTools()
    })

    afterEach(() => {
      resetCodeModeConcurrencySlots()
    })

    it('prevents one user from exhausting all 8 search slots for other users and tenants', async () => {
      const searchTool = getToolRegistry().getTool('search')!
      expect(searchTool).toBeDefined()

      // Keep 2 search calls for attacker user-1 busy inside the isolate using a controlled CPU loop
      const busyCode = 'async () => { const end = Date.now() + 250; while (Date.now() < end) {} return "done" }'
      const attackerCtx = createContext({ tenantId: 'tenant-1', userId: 'attacker' })
      const sameTenantOtherUserCtx = createContext({ tenantId: 'tenant-1', userId: 'colleague' })
      const otherTenantUserCtx = createContext({ tenantId: 'tenant-2', userId: 'other-tenant-user' })

      const attackerCalls = Array.from({ length: 8 }, () =>
        searchTool.handler({ code: busyCode }, attackerCtx) as Promise<{ success: boolean; error?: string; result?: string }>
      )

      // Immediately run concurrent searches for another user in the same tenant and in another tenant
      const [colleagueRes, otherTenantRes] = await Promise.all([
        searchTool.handler(
          { code: 'async () => Object.keys(spec.paths)' },
          sameTenantOtherUserCtx
        ) as Promise<{ success: boolean; result?: string; error?: string }>,
        searchTool.handler(
          { code: 'async () => Object.keys(spec.paths)' },
          otherTenantUserCtx
        ) as Promise<{ success: boolean; result?: string; error?: string }>,
      ])

      expect(colleagueRes.success).toBe(true)
      expect(colleagueRes.result).toContain('/api/customers/companies')
      expect(otherTenantRes.success).toBe(true)
      expect(otherTenantRes.result).toContain('/api/customers/companies')

      const attackerResults = await Promise.all(attackerCalls)
      const succeeded = attackerResults.filter((r) => r.success)
      const busy = attackerResults.filter((r) => !r.success && r.error === 'Search is busy. Retry shortly.')

      expect(succeeded).toHaveLength(CODE_MODE_MAX_CONCURRENT_PER_USER)
      expect(busy).toHaveLength(8 - CODE_MODE_MAX_CONCURRENT_PER_USER)
      expect(getCodeModeConcurrencySnapshot()).toEqual({ global: 0, tenants: {}, users: {} })

      // Control: after the busy calls end, the user can search normally again
      const afterControl = (await searchTool.handler(
        { code: 'async () => Object.keys(spec.paths)' },
        attackerCtx
      )) as { success: boolean; result?: string }
      expect(afterControl.success).toBe(true)
      expect(afterControl.result).toContain('/api/customers/companies')
    })

    it('shares per-user and per-tenant concurrency limits across execute and search tools', async () => {
      const searchTool = getToolRegistry().getTool('search')!
      const executeToolDef = getToolRegistry().getTool('execute')!
      expect(executeToolDef).toBeDefined()

      const gate = createDeferred<Response>()
      let inFlightFetchCount = 0
      const twoFetchesStarted = createDeferred<void>()

      mockedFetchWithTimeout.mockImplementation(async () => {
        inFlightFetchCount += 1
        if (inFlightFetchCount === 2) {
          twoFetchesStarted.resolve()
        }
        return gate.promise
      })

      const user1Ctx = createContext({ tenantId: 'tenant-1', userId: 'user-1' })
      const user2SameTenantCtx = createContext({ tenantId: 'tenant-1', userId: 'user-2' })
      const otherTenantCtx = createContext({ tenantId: 'tenant-2', userId: 'user-3' })

      const execCallCode = 'async () => api.request({ method: "GET", path: "/api/customers/companies" })'

      // Start 2 execute calls for user-1 that wait on the fetch gate
      const exec1 = executeToolDef.handler({ code: execCallCode }, user1Ctx) as Promise<{ success: boolean; error?: string }>
      const exec2 = executeToolDef.handler({ code: execCallCode }, user1Ctx) as Promise<{ success: boolean; error?: string }>

      await twoFetchesStarted.promise

      // User-1's 3rd execute AND concurrent search are both blocked by the shared per-user cap
      const exec3 = (await executeToolDef.handler({ code: execCallCode }, user1Ctx)) as { success: boolean; error?: string }
      const searchWhileBusy = (await searchTool.handler(
        { code: 'async () => Object.keys(spec.paths)' },
        user1Ctx
      )) as { success: boolean; error?: string }

      expect(exec3).toEqual({ success: false, error: 'Execute is busy. Retry shortly.' })
      expect(searchWhileBusy).toEqual({ success: false, error: 'Search is busy. Retry shortly.' })

      // Other user in same tenant and user in another tenant still succeed on search and execute
      const [otherUserSearch, otherTenantSearch, otherTenantExec] = await Promise.all([
        searchTool.handler(
          { code: 'async () => Object.keys(spec.paths)' },
          user2SameTenantCtx
        ) as Promise<{ success: boolean; result?: string }>,
        searchTool.handler(
          { code: 'async () => Object.keys(spec.paths)' },
          otherTenantCtx
        ) as Promise<{ success: boolean; result?: string }>,
        executeToolDef.handler(
          { code: 'async () => ({ tenant: context.tenantId })' },
          otherTenantCtx
        ) as Promise<{ success: boolean; result?: string }>,
      ])

      expect(otherUserSearch.success).toBe(true)
      expect(otherTenantSearch.success).toBe(true)
      expect(otherTenantExec.success).toBe(true)
      expect(otherTenantExec.result).toContain('tenant-2')

      // Release the held execute calls and verify slots return to 0 and user-1 works again
      gate.resolve(okResponse())
      const [res1, res2] = await Promise.all([exec1, exec2])
      expect(res1.success).toBe(true)
      expect(res2.success).toBe(true)
      expect(getCodeModeConcurrencySnapshot()).toEqual({ global: 0, tenants: {}, users: {} })

      const afterControl = (await executeToolDef.handler(
        { code: 'async () => ({ recovered: true })' },
        user1Ctx
      )) as { success: boolean; result?: string }
      expect(afterControl.success).toBe(true)
      expect(afterControl.result).toContain('recovered')
    })

    it('rejects aliased 48x1MB output inside sandbox on both search and execute tools', async () => {
      const searchTool = getToolRegistry().getTool('search')!
      const executeToolDef = getToolRegistry().getTool('execute')!
      const ctx = createContext({ tenantId: 'tenant-1', userId: 'user-1' })

      const aliasedPayloadCode = `
        async () => {
          const s = 'x'.repeat(1024 * 1024) + Math.random()
          const a = []
          for (let k = 0; k < 48; k++) a.push(s)
          return a
        }
      `

      const searchRes = (await searchTool.handler({ code: aliasedPayloadCode }, ctx)) as {
        success: boolean
        error?: string
      }
      expect(searchRes.success).toBe(false)
      expect(searchRes.error).toMatch(/exceeded maximum size/i)

      const executeRes = (await executeToolDef.handler({ code: aliasedPayloadCode }, ctx)) as {
        success: boolean
        error?: string
      }
      expect(executeRes.success).toBe(false)
      expect(executeRes.error).toMatch(/exceeded maximum size/i)

      expect(getCodeModeConcurrencySnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })

    it('enforces the per-tenant concurrency cap across users without blocking another tenant', async () => {
      const executeToolDef = getToolRegistry().getTool('execute')!
      const searchTool = getToolRegistry().getTool('search')!

      const gate = createDeferred<Response>()
      let inFlightFetchCount = 0
      const fourFetchesStarted = createDeferred<void>()

      mockedFetchWithTimeout.mockImplementation(async () => {
        inFlightFetchCount += 1
        if (inFlightFetchCount === CODE_MODE_MAX_CONCURRENT_PER_TENANT) {
          fourFetchesStarted.resolve()
        }
        return gate.promise
      })

      const t1User1 = createContext({ tenantId: 'tenant-1', userId: 'u1' })
      const t1User2 = createContext({ tenantId: 'tenant-1', userId: 'u2' })
      const t1User3 = createContext({ tenantId: 'tenant-1', userId: 'u3' })
      const t2User1 = createContext({ tenantId: 'tenant-2', userId: 'u1' })

      const execCode = 'async () => api.request({ method: "GET", path: "/api/customers/companies" })'

      // 2 users in tenant-1 hold 2 slots each = 4 slots (the per-tenant ceiling)
      const heldCalls = [
        executeToolDef.handler({ code: execCode }, t1User1),
        executeToolDef.handler({ code: execCode }, t1User1),
        executeToolDef.handler({ code: execCode }, t1User2),
        executeToolDef.handler({ code: execCode }, t1User2),
      ] as Array<Promise<{ success: boolean }>>

      await fourFetchesStarted.promise

      // 3rd user in tenant-1 is rejected by tenant cap, while tenant-2 still succeeds
      const blockedSameTenant = (await searchTool.handler(
        { code: 'async () => Object.keys(spec.paths)' },
        t1User3
      )) as { success: boolean; error?: string }
      const allowedOtherTenant = (await searchTool.handler(
        { code: 'async () => Object.keys(spec.paths)' },
        t2User1
      )) as { success: boolean; result?: string }

      expect(blockedSameTenant).toEqual({ success: false, error: 'Search is busy. Retry shortly.' })
      expect(allowedOtherTenant.success).toBe(true)
      expect(allowedOtherTenant.result).toContain('/api/customers/companies')

      gate.resolve(okResponse())
      const results = await Promise.all(heldCalls)
      expect(results.every((r) => r.success)).toBe(true)
      expect(getCodeModeConcurrencySnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })

    it('caps aliased console logs inside the sandbox on search tool calls', async () => {
      const searchTool = getToolRegistry().getTool('search')!
      const ctx = createContext({ tenantId: 'tenant-1', userId: 'user-1' })

      const res = (await searchTool.handler(
        {
          code: `
            async () => {
              const s = 'x'.repeat(1024 * 1024) + Math.random()
              const a = []
              for (let k = 0; k < 48; k++) a.push(s)
              for (let i = 0; i < 120; i++) console.log(a)
              return Object.keys(spec.paths)
            }
          `,
        },
        ctx
      )) as { success: boolean; result?: string; logs?: string[] }

      expect(res.success).toBe(true)
      expect(res.result).toContain('/api/customers/companies')
      expect(res.logs).toBeDefined()
      expect(res.logs!.length).toBeLessThanOrEqual(100)
      const totalLogBytes = res.logs!.reduce((sum, entry) => sum + Buffer.byteLength(entry, 'utf8'), 0)
      expect(totalLogBytes).toBeLessThanOrEqual(128 * 1024)
    })

    it('prevents two tenants with two users each from starving a third tenant on search (issue #14967)', async () => {
      const executeToolDef = getToolRegistry().getTool('execute')!
      const searchTool = getToolRegistry().getTool('search')!

      const gate = createDeferred<Response>()
      const expectedBurstCalls =
        CODE_MODE_MAX_CONCURRENT_GLOBAL - CODE_MODE_RESERVED_IDLE_TENANT_SLOTS
      let inFlightFetchCount = 0
      const burstFetchesStarted = createDeferred<void>()

      mockedFetchWithTimeout.mockImplementation(async () => {
        inFlightFetchCount += 1
        if (inFlightFetchCount === expectedBurstCalls) {
          burstFetchesStarted.resolve()
        }
        return gate.promise
      })

      const t1User1 = createContext({ tenantId: 'tenant-1', userId: 'u1' })
      const t1User2 = createContext({ tenantId: 'tenant-1', userId: 'u2' })
      const t2User1 = createContext({ tenantId: 'tenant-2', userId: 'u1' })
      const t2User2 = createContext({ tenantId: 'tenant-2', userId: 'u2' })
      const t3User1 = createContext({ tenantId: 'tenant-3', userId: 'u1' })

      const execCode = 'async () => api.request({ method: "GET", path: "/api/customers/companies" })'

      // Two tenants with two users each try to hold 8 slots total (4 per tenant)
      const heldCalls = [
        executeToolDef.handler({ code: execCode }, t1User1),
        executeToolDef.handler({ code: execCode }, t1User1),
        executeToolDef.handler({ code: execCode }, t1User2),
        executeToolDef.handler({ code: execCode }, t1User2),
        executeToolDef.handler({ code: execCode }, t2User1),
        executeToolDef.handler({ code: execCode }, t2User1),
        executeToolDef.handler({ code: execCode }, t2User2),
        executeToolDef.handler({ code: execCode }, t2User2),
      ] as Array<Promise<{ success: boolean; error?: string }>>

      await burstFetchesStarted.promise

      // Tenant 3 MUST still succeed on search instead of being refused with "Search is busy."
      const tenant3Search = (await searchTool.handler(
        { code: 'async () => Object.keys(spec.paths)' },
        t3User1,
      )) as { success: boolean; result?: string; error?: string }

      expect(tenant3Search.success).toBe(true)
      expect(tenant3Search.result).toContain('/api/customers/companies')

      gate.resolve(okResponse())
      const results = await Promise.all(heldCalls)
      const succeeded = results.filter((entry) => entry.success)
      const rejected = results.filter((entry) => !entry.success)

      expect(succeeded).toHaveLength(expectedBurstCalls)
      expect(rejected).toHaveLength(8 - expectedBurstCalls)
      expect(rejected.every((entry) => entry.error === 'Execute is busy. Retry shortly.')).toBe(true)
      expect(getCodeModeConcurrencySnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })

    it('queues an idle fifth tenant when four tenants saturate all 8 global slots and serves it as soon as one frees', async () => {
      const executeToolDef = getToolRegistry().getTool('execute')!
      const searchTool = getToolRegistry().getTool('search')!

      const gate = createDeferred<Response>()
      let inFlightFetchCount = 0
      const allGlobalStarted = createDeferred<void>()

      mockedFetchWithTimeout.mockImplementation(async () => {
        inFlightFetchCount += 1
        if (inFlightFetchCount === CODE_MODE_MAX_CONCURRENT_GLOBAL) {
          allGlobalStarted.resolve()
        }
        return gate.promise
      })

      const execCode = 'async () => api.request({ method: "GET", path: "/api/customers/companies" })'
      const heldCalls = [
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u2' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u2' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-2', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-2', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-3', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-4', userId: 'u1' })),
      ] as Array<Promise<{ success: boolean }>>

      await allGlobalStarted.promise
      expect(getCodeModeConcurrencySnapshot().global).toBe(CODE_MODE_MAX_CONCURRENT_GLOBAL)

      // Tenant 5 arrives while all 8 global slots are busy, waits briefly, then succeeds on release
      const tenant5SearchPromise = searchTool.handler(
        { code: 'async () => Object.keys(spec.paths)' },
        createContext({ tenantId: 'tenant-5', userId: 'u1' }),
      ) as Promise<{ success: boolean; result?: string; error?: string }>

      setTimeout(() => gate.resolve(okResponse()), 30)

      const [tenant5Search, heldResults] = await Promise.all([
        tenant5SearchPromise,
        Promise.all(heldCalls),
      ])

      expect(heldResults.every((entry) => entry.success)).toBe(true)
      expect(tenant5Search.success).toBe(true)
      expect(tenant5Search.result).toContain('/api/customers/companies')
      expect(getCodeModeConcurrencySnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })

    it('cancels a queued idle tenant search cleanly when ctx.abortSignal fires before a slot opens', async () => {
      const executeToolDef = getToolRegistry().getTool('execute')!
      const searchTool = getToolRegistry().getTool('search')!

      const gate = createDeferred<Response>()
      let inFlightFetchCount = 0
      const allGlobalStarted = createDeferred<void>()

      mockedFetchWithTimeout.mockImplementation(async () => {
        inFlightFetchCount += 1
        if (inFlightFetchCount === CODE_MODE_MAX_CONCURRENT_GLOBAL) {
          allGlobalStarted.resolve()
        }
        return gate.promise
      })

      const execCode = 'async () => api.request({ method: "GET", path: "/api/customers/companies" })'
      const heldCalls = [
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u2' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-1', userId: 'u2' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-2', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-2', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-3', userId: 'u1' })),
        executeToolDef.handler({ code: execCode }, createContext({ tenantId: 'tenant-4', userId: 'u1' })),
      ] as Array<Promise<{ success: boolean }>>

      await allGlobalStarted.promise

      const abortController = new AbortController()
      const queuedSearchPromise = searchTool.handler(
        { code: 'async () => Object.keys(spec.paths)' },
        createContext({ tenantId: 'tenant-5', userId: 'u1', abortSignal: abortController.signal }),
      ) as Promise<{ success: boolean; error?: string }>

      abortController.abort()
      const abortedSearch = await queuedSearchPromise
      expect(abortedSearch).toEqual({ success: false, error: 'Search is busy. Retry shortly.' })

      gate.resolve(okResponse())
      const heldResults = await Promise.all(heldCalls)
      expect(heldResults.every((entry) => entry.success)).toBe(true)
      expect(getCodeModeConcurrencySnapshot()).toEqual({ global: 0, tenants: {}, users: {} })
    })
  })
})
