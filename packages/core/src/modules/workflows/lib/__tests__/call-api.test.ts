import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { ApiKeyOneTimeIssuer } from '@open-mercato/shared/lib/auth/principal-service'
import { executeActivity, executeCallApi } from '../activity-executor'
import type { WorkflowInstance } from '../../data/entities'
import { createTransactionalEntityManagerDouble } from '../../../../test-utils/transactionalEntityManagerDouble'
import { createApiKeyOneTimeIssuer } from '../../../api_keys/services/oneTimeIssuerService'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { invalidateDictionaryCache } from '@open-mercato/shared/lib/i18n/server'
import workflowsPl from '../../i18n/pl.json'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: any, Entity: any, query: any) => em.findOne(Entity, query)),
  findWithDecryption: jest.fn(async (em: any, Entity: any, query: any, opts: any) => em.find(Entity, query, opts)),
}))

jest.setTimeout(20000)

// Mock fetch globally
const originalFetch = global.fetch
const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>

beforeEach(() => {
  global.fetch = mockFetch as any
  mockFetch.mockClear()
})

afterEach(() => {
  global.fetch = originalFetch
})

describe('executeCallApi', () => {
  let mockEm: EntityManager
  let mockContainer: AwilixContainer
  let mockContext: any
  let createdApiKeys: any[] = []

  beforeEach(() => {
    createdApiKeys = []

    const roleByUser = new Map([
      ['author-user-789', 'role-author-uuid'],
      ['initiator-user-123', 'role-initiator-uuid'],
    ])

    // Mock EntityManager
    const entityManagerDouble = createTransactionalEntityManagerDouble({
      create: jest.fn((Entity: any, data: any) => {
        const record = { ...data, id: `key-${createdApiKeys.length}` }
        createdApiKeys.push(record)
        return record
      }),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn(),
      remove: jest.fn(function remove(this: any) { return this }),
      findOne: jest.fn((Entity: any, query: any) => {
        const entityName = Entity?.name ?? ''
        if (entityName === 'WorkflowDefinition') {
          return Promise.resolve({
            id: 'def-123',
            tenantId: query.tenantId || 'tenant-456',
            createdBy: 'author-user-789',
          })
        }
        if (entityName === 'User') {
          return Promise.resolve({
            id: query.id,
            tenantId: query.tenantId || 'tenant-456',
            deletedAt: null,
          })
        }
        if (entityName === 'ApiKey') {
          return Promise.resolve(createdApiKeys.find((record) => record.id === query.id) ?? null)
        }
        return Promise.resolve(null)
      }),
      find: jest.fn((Entity: any, query: any) => {
        const entityName = Entity?.name ?? ''
        if (entityName === 'UserRole') {
          const roleId = roleByUser.get(query.user)
          return Promise.resolve(roleId ? [{ id: 'ur-1', user: query.user, role: { id: roleId } }] : [])
        }
        if (entityName === 'Role') {
          return Promise.resolve([...roleByUser.values()]
            .filter(id => query.id.$in.includes(id))
            .map(id => ({ id, tenantId: query.tenantId || 'tenant-456' })))
        }
        if (entityName === 'ApiKey' && Array.isArray(query?.id?.$in)) {
          return Promise.resolve(createdApiKeys.filter((record) => query.id.$in.includes(record.id)))
        }
        return Promise.resolve([])
      }),
    })
    const createIsolatedFork = entityManagerDouble.fork
    entityManagerDouble.fork = jest.fn(() => createIsolatedFork())
    mockEm = entityManagerDouble as any

    // Mock Container with the API Keys-owned one-time issuer registered
    const apiKeyOneTimeIssuer = createApiKeyOneTimeIssuer(mockEm)
    mockContainer = {
      hasRegistration: jest.fn((key: string) => key === 'em' || key === 'apiKeyOneTimeIssuer'),
      resolve: jest.fn((key: string) => {
        if (key === 'em') return mockEm
        if (key === 'apiKeyOneTimeIssuer') return apiKeyOneTimeIssuer
        return null
      }),
    } as any

    // Mock workflow context
    const workflowInstance: Partial<WorkflowInstance> = {
      id: 'wf-instance-123',
      definitionId: 'def-123',
      workflowId: 'checkout-demo',
      tenantId: 'tenant-456',
      organizationId: 'org-789',
      currentStepId: 'step-1',
      version: 1,
      metadata: { initiatedBy: 'author-user-789' },
    }

    mockContext = {
      workflowInstance: workflowInstance as WorkflowInstance,
      workflowContext: {
        customer: { id: 'cust-123', name: 'John Doe' },
        cart: {
          id: 'cart-456',
          total: 120.50,
          currency: 'USD',
        },
      },
    }
  })

  it('should create one-time API key, make request, and delete key', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ id: 'order-123', status: 'created' }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'POST',
      body: { customerEntityId: '{{context.customer.id}}' },
    }

    // Act
    const result = await executeCallApi(mockEm, config, mockContext, mockContainer)

    // Assert
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ id: 'order-123', status: 'created' })

    // Verify API key was created with actingUserId separate from sessionUserId
    expect(createdApiKeys.length).toBe(1)
    expect(createdApiKeys[0].name).toContain('__workflow_wf-instance-123__')
    expect(createdApiKeys[0].tenantId).toBe('tenant-456')
    expect(createdApiKeys[0].organizationId).toBe('org-789')
    expect(createdApiKeys[0].actingUserId).toBe('author-user-789')
    expect(createdApiKeys[0].sessionUserId).toBeNull()

    // Verify API key was soft-deleted
    expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('passes metadata.initiatedBy as actingUserId on the one-time API key without setting sessionUserId', async () => {
    mockContext.workflowInstance.metadata = { initiatedBy: 'initiator-user-123' }
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ ok: true }),
    } as any)

    await executeCallApi(mockEm, { endpoint: '/api/workflows/definitions', method: 'GET' }, mockContext, mockContainer)

    expect(createdApiKeys).toHaveLength(1)
    expect(createdApiKeys[0].rolesJson).toEqual(['role-initiator-uuid'])
    expect(createdApiKeys[0].actingUserId).toBe('initiator-user-123')
    expect(createdApiKeys[0].sessionUserId).toBeNull()
  })

  it('retries only pre-handler capacity rejection with the same temporary key and cleans it up', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, {
      status: 429, headers: { 'retry-after': '1', 'x-om-api-key-verification-throttled': '1' },
    })).mockResolvedValueOnce(new Response('{"id":"order-retried"}', { status: 200, headers: { 'content-type': 'application/json' } }))
    const result = await executeCallApi(mockEm, {
      endpoint: '/api/sales/orders', method: 'POST', body: { value: 1 },
    }, mockContext, mockContainer)
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ id: 'order-retried' })
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockFetch.mock.calls[0]).toEqual(mockFetch.mock.calls[1])
    expect(createdApiKeys).toHaveLength(1)
    expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
  })

  it('creates the one-time API key on a context-detached EM so it commits outside the workflow transaction (issue #4202)', async () => {
    // CALL_API runs inside workflowExecutor.executeWorkflow()'s em.transactional(...).
    // If the key is written on the transaction-bound EM it stays invisible until
    // the transaction commits, so the outbound self-authenticated fetch (separate
    // DB connection) gets a 401. The key must be created on an EM forked with
    // useContext:false, which auto-commits on its own pooled connection.
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ id: 'order-123', status: 'created' }),
    } as any)

    await executeCallApi(
      mockEm,
      { endpoint: '/api/sales/orders', method: 'POST' },
      mockContext,
      mockContainer,
    )

    const forkMock = mockEm.fork as unknown as jest.Mock
    expect(forkMock).toHaveBeenCalled()
    const forkOptions = forkMock.mock.calls[0]?.[0]
    expect(forkOptions).toMatchObject({ useContext: false })
  })

  it('should interpolate workflow variables in request body', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ success: true }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'POST',
      body: {
        workflowInstanceId: '{{workflow.instanceId}}',
        tenantId: '{{workflow.tenantId}}',
        customerId: '{{context.customer.id}}',
      },
    }

    // Act
    await executeCallApi(mockEm, config, mockContext, mockContainer)

    // Assert
    const [url, options] = mockFetch.mock.calls[0] as any
    const sentBody = JSON.parse(options.body)

    expect(sentBody.workflowInstanceId).toBe('wf-instance-123')
    expect(sentBody.tenantId).toBe('tenant-456')
    expect(sentBody.customerId).toBe('cust-123')
  })

  it('should inject authentication and context headers', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ success: true }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'GET',
    }

    // Act
    await executeCallApi(mockEm, config, mockContext, mockContainer)

    // Assert
    const [url, options] = mockFetch.mock.calls[0] as any
    const headers = options.headers

    expect(headers['Authorization']).toMatch(/^apikey omk_/)
    expect(headers['X-Tenant-Id']).toBe('tenant-456')
    expect(headers['X-Organization-Id']).toBe('org-789')
    expect(headers['X-Workflow-Instance-Id']).toBe('wf-instance-123')
    expect(headers['Content-Type']).toBe('application/json')
  })

  it('should build full URL from relative path', async () => {
    // Arrange
    process.env.APP_URL = 'http://localhost:3000'

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ success: true }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'GET',
    }

    // Act
    await executeCallApi(mockEm, config, mockContext, mockContainer)

    // Assert
    const [url] = mockFetch.mock.calls[0] as any
    expect(url).toBe('http://localhost:3000/api/sales/orders')
  })

  it('should throw error for 401 Unauthorized (non-retriable)', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ error: 'Unauthorized' }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'POST',
    }

    // Act & Assert
    await expect(executeCallApi(mockEm, config, mockContext, mockContainer))
      .rejects.toThrow(/401/)
  })

  it('should throw error for 400 Bad Request (non-retriable)', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ error: 'Invalid payload' }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'POST',
      body: { invalid: 'data' },
    }

    // Act & Assert
    await expect(executeCallApi(mockEm, config, mockContext, mockContainer))
      .rejects.toThrow(/400/)
  })

  it('should throw error for 500 Internal Server Error (retriable)', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ error: 'Server error' }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'POST',
    }

    // Act & Assert
    await expect(executeCallApi(mockEm, config, mockContext, mockContainer))
      .rejects.toThrow(/500/)
  })

  it('should delete API key even if request fails', async () => {
    // Arrange
    mockFetch.mockRejectedValue(new Error('Network error'))

    const config = {
      endpoint: '/api/sales/orders',
      method: 'GET',
    }

    // Act & Assert
    await expect(executeCallApi(mockEm, config, mockContext, mockContainer))
      .rejects.toThrow('Network error')

    expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
    expect(mockEm.persist).toHaveBeenLastCalledWith(createdApiKeys[0])
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('cleans up the one-time API key when the request is aborted via AbortSignal and keeps the secret out of results', async () => {
    const abortController = new AbortController()
    const abortError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    mockFetch.mockImplementation((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(abortError)
        return
      }
      init?.signal?.addEventListener('abort', () => reject(abortError), { once: true })
      queueMicrotask(() => abortController.abort())
    }) as any)

    const pending = executeCallApi(
      mockEm,
      { endpoint: '/api/sales/orders', method: 'GET' },
      mockContext,
      mockContainer,
      abortController.signal,
    )

    await expect(pending).rejects.toThrow('The operation was aborted')
    expect(createdApiKeys).toHaveLength(1)
    expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('returns the canonical CALL_API result envelope without leaking the one-time API key secret', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 201,
      statusText: 'Created',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ id: 'order-999' }),
    } as any)

    const result = await executeCallApi(
      mockEm,
      { endpoint: '/api/sales/orders', method: 'POST', body: { note: 'pin' } },
      mockContext,
      mockContainer,
    )

    expect(result).toEqual({
      status: 201,
      statusText: 'Created',
      headers: { 'content-type': 'application/json' },
      body: { id: 'order-999' },
      authenticated: true,
      tenantId: 'tenant-456',
      organizationId: 'org-789',
    })
    expect(JSON.stringify(result)).not.toContain('omk_')
  })

  it('should parse non-JSON response as text', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'text/plain']]),
      text: async () => 'Success',
      json: async () => {
        throw new Error('Not JSON')
      },
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'GET',
    }

    // Act
    const result = await executeCallApi(mockEm, config, mockContext, mockContainer)

    // Assert
    expect(result.body).toBe('Success')
  })

  it('should support custom headers', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ success: true }),
    } as any)

    const config = {
      endpoint: '/api/sales/orders',
      method: 'POST',
      headers: {
        'X-Custom-Header': 'custom-value',
        'X-Request-Id': 'req-123',
        'X-tenant-id': 'ignored',
        Cookie: 'ignored',
      },
    }

    // Act
    await executeCallApi(mockEm, config, mockContext, mockContainer)

    // Assert
    const [url, options] = mockFetch.mock.calls[0] as any
    const headers = options.headers

    expect(headers['X-Custom-Header']).toBe('custom-value')
    expect(headers['X-Request-Id']).toBe('req-123')
    expect(headers['X-tenant-id']).toBeUndefined()
    expect(headers.Cookie).toBeUndefined()
    // Standard headers should still be present
    expect(headers['Authorization']).toMatch(/^apikey omk_/)
    expect(headers['X-Tenant-Id']).toBe('tenant-456')
  })

  describe('apiKeyOneTimeIssuer DI boundary (#10476 / #9217)', () => {
    it('does not directly import api_keys in activity-executor.ts', () => {
      const executorSource = fs.readFileSync(path.resolve(__dirname, '../activity-executor.ts'), 'utf8')
      expect(executorSource).not.toContain('api_keys/services/apiKeyService')
      expect(executorSource).not.toContain('withOnetimeApiKey')
    })

    it('refuses with the translated unavailable error (non-retriable) when apiKeyOneTimeIssuer is not registered', async () => {
      const containerWithoutIssuer = {
        hasRegistration: jest.fn((key: string) => key === 'em'),
        resolve: jest.fn((key: string) => {
          if (key === 'em') return mockEm
          throw Object.assign(new Error(`Could not resolve '${key}'`), { name: 'AwilixResolutionError' })
        }),
      } as unknown as AwilixContainer

      const result = await executeActivity(mockEm, containerWithoutIssuer, {
        activityId: 'call-api-no-issuer',
        activityType: 'CALL_API',
        config: { endpoint: '/api/sales/orders', method: 'POST', body: {} },
        retryPolicy: { maxAttempts: 3, initialIntervalMs: 1, backoffCoefficient: 1, maxIntervalMs: 1 },
      }, mockContext)

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(result.error).toContain('CALL_API needs the api_keys module to authenticate internal calls')
      expect(createdApiKeys).toHaveLength(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('also refuses cleanly when apiKeyOneTimeIssuer resolves to undefined (DI unregister override)', async () => {
      const containerUnregistered = {
        hasRegistration: jest.fn(() => true),
        resolve: jest.fn((key: string) => (key === 'em' ? mockEm : undefined)),
      } as unknown as AwilixContainer

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, containerUnregistered),
      ).rejects.toThrow('CALL_API needs the api_keys module to authenticate internal calls')
      expect(createdApiKeys).toHaveLength(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('routes through a DI override of apiKeyOneTimeIssuer and propagates present-issuer failures with normal retry classification', async () => {
      const customIssuer: ApiKeyOneTimeIssuer = {
        withOneTimeApiKey: jest.fn(async (_input, callback) => callback('omk_override.secretvalue')),
      }
      const overriddenContainer = {
        hasRegistration: jest.fn(() => true),
        resolve: jest.fn((key: string) => {
          if (key === 'em') return mockEm
          if (key === 'apiKeyOneTimeIssuer') return customIssuer
          return null
        }),
      } as unknown as AwilixContainer

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ ok: true }),
      } as any)

      const okResult = await executeCallApi(
        mockEm,
        { endpoint: '/api/sales/orders' },
        mockContext,
        overriddenContainer,
      )
      expect(okResult.status).toBe(200)
      expect(customIssuer.withOneTimeApiKey).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-456',
          organizationId: 'org-789',
          roles: ['role-author-uuid'],
          actingUserId: 'author-user-789',
        }),
        expect.any(Function),
      )
      const [, fetchInit] = mockFetch.mock.calls[0] as any
      expect(fetchInit.headers.Authorization).toBe('apikey omk_override.secretvalue')

      // Present issuer failing transiently retries under the normal retry policy
      let attempts = 0
      const flakyIssuer: ApiKeyOneTimeIssuer = {
        withOneTimeApiKey: jest.fn(async (_input, callback) => {
          attempts += 1
          if (attempts === 1) throw new Error('temporary database timeout')
          return callback('omk_retry.secretvalue')
        }),
      }
      const flakyContainer = {
        hasRegistration: jest.fn(() => true),
        resolve: jest.fn((key: string) => {
          if (key === 'em') return mockEm
          if (key === 'apiKeyOneTimeIssuer') return flakyIssuer
          return null
        }),
      } as unknown as AwilixContainer

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ recovered: true }),
      } as any)

      const retryResult = await executeActivity(mockEm, flakyContainer, {
        activityId: 'call-api-flaky-issuer',
        activityType: 'CALL_API',
        config: { endpoint: '/api/sales/orders' },
        retryPolicy: { maxAttempts: 2, initialIntervalMs: 1, backoffCoefficient: 1, maxIntervalMs: 1 },
      }, mockContext)

      expect(retryResult.success).toBe(true)
      expect(retryResult.retryCount).toBe(1)
      expect(flakyIssuer.withOneTimeApiKey).toHaveBeenCalledTimes(2)
    })
  })

  it('should throw error if endpoint is missing', async () => {
    // Arrange
    const config = {
      method: 'GET',
    }

    // Act & Assert
    await expect(executeCallApi(mockEm, config, mockContext, mockContainer))
      .rejects.toThrow('CALL_API requires "endpoint" field')
  })

  it('should support all HTTP methods', async () => {
    // Arrange
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

    for (const method of methods) {
      mockFetch.mockClear()
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ success: true }),
      } as any)

      const config = {
        endpoint: '/api/sales/orders',
        method,
      }

      // Act
      await executeCallApi(mockEm, config, mockContext, mockContainer)

      // Assert
      const [url, options] = mockFetch.mock.calls[0] as any
      expect(options.method).toBe(method)
    }
  }, 30000)

  it('should preserve array type when interpolating request body', async () => {
    // Arrange
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ id: 'order-123', status: 'created' }),
    } as any)

    // Add orderLines to the workflow context
    mockContext.workflowContext.orderLines = [
      { quantity: 2, currencyCode: 'USD', lineDescription: 'Product A', unitPriceGross: 29.99 },
      { quantity: 1, currencyCode: 'USD', lineDescription: 'Product B', unitPriceGross: 49.99 },
    ]

    const config = {
      endpoint: '/api/sales/orders',
      method: 'POST',
      body: {
        customerEntityId: '{{context.customer.id}}',
        currencyCode: '{{context.cart.currency}}',
        lines: '{{context.orderLines}}', // Should preserve array type
      },
    }

    // Act
    await executeCallApi(mockEm, config, mockContext, mockContainer)

    // Assert
    const [url, options] = mockFetch.mock.calls[0] as any
    const sentBody = JSON.parse(options.body)

    // Verify lines is an actual array with proper structure
    expect(Array.isArray(sentBody.lines)).toBe(true)
    expect(sentBody.lines).toHaveLength(2)
    expect(sentBody.lines[0].quantity).toBe(2)
    expect(sentBody.lines[0].currencyCode).toBe('USD')
    expect(sentBody.lines[0].lineDescription).toBe('Product A')
    expect(sentBody.lines[1].quantity).toBe(1)

    // Verify other fields are still strings (single variable interpolations)
    expect(typeof sentBody.customerEntityId).toBe('string')
    expect(typeof sentBody.currencyCode).toBe('string')
  })

  describe('privilege escalation regression (no auto-admin)', () => {
    it('uses the initiator roles, not an admin-by-name lookup', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({}),
      } as any)

      await executeCallApi(
        mockEm,
        { endpoint: '/api/sales/orders', method: 'GET' },
        mockContext,
        mockContainer,
      )

      expect(createdApiKeys.length).toBe(1)
      expect(createdApiKeys[0].rolesJson).toEqual(['role-author-uuid'])

      const findOneMock = mockEm.findOne as unknown as jest.Mock
      const roleLookups = findOneMock.mock.calls.filter(([Entity, query]: any[]) => {
        const name = (Entity as { name?: string } | undefined)?.name
        if (name !== 'Role') return false
        return typeof query === 'object' && query !== null && 'name' in (query as Record<string, unknown>)
      })
      expect(roleLookups).toHaveLength(0)
    })

    it('refuses to run when the workflow instance has no initiator', async () => {
      mockContext.workflowInstance.metadata = {}

      await expect(
        executeCallApi(
          mockEm,
          { endpoint: '/api/sales/orders', method: 'GET' },
          mockContext,
          mockContainer,
        ),
      ).rejects.toThrow(/Refusing to execute CALL_API/)

      expect(createdApiKeys.length).toBe(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses to run when the initiator user has no active roles', async () => {
      ;(mockEm.find as unknown as jest.Mock).mockImplementation((Entity: any) => {
        const entityName = Entity?.name ?? ''
        if (entityName === 'UserRole') return Promise.resolve([])
        if (entityName === 'Role') return Promise.resolve([])
        return Promise.resolve([])
      })

      await expect(
        executeCallApi(
          mockEm,
          { endpoint: '/api/sales/orders', method: 'GET' },
          mockContext,
          mockContainer,
        ),
      ).rejects.toThrow(/Refusing to execute CALL_API/)

      expect(createdApiKeys.length).toBe(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses to run when the workflow instance has no definitionId', async () => {
      mockContext.workflowInstance.definitionId = undefined

      await expect(
        executeCallApi(
          mockEm,
          { endpoint: '/api/sales/orders', method: 'GET' },
          mockContext,
          mockContainer,
        ),
      ).rejects.toThrow(/Refusing to execute CALL_API/)

      expect(createdApiKeys.length).toBe(0)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('endpoint origin and redirect guard (issue #7235)', () => {
    const originalAppUrl = process.env.APP_URL

    const okJson = (body: unknown = { ok: true }) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => body,
    }) as any

    const redirectTo = (status: number, location: string | null) => ({
      ok: false,
      status,
      statusText: 'Redirect',
      headers: new Map(location === null ? [] : [['location', location]]),
      text: async () => '',
    }) as any

    beforeEach(() => {
      mockFetch.mockReset()
      process.env.APP_URL = 'https://shop.example.com'
    })

    afterEach(() => {
      if (originalAppUrl === undefined) delete process.env.APP_URL
      else process.env.APP_URL = originalAppUrl
    })

    const executeWithRetries = (endpoint: string) => executeActivity(mockEm, mockContainer, {
      activityId: 'call-api-refusal-retry',
      activityType: 'CALL_API',
      config: { endpoint },
      retryPolicy: {
        maxAttempts: 3,
        initialIntervalMs: 1,
        backoffCoefficient: 1,
        maxIntervalMs: 1,
      },
    }, mockContext)

    it.each([
      'https://untrusted.example/api/sales/orders',
      'https://user:password@shop.example.com/api/sales/orders',
      '/backend/login',
      'invalid endpoint',
    ])('does not retry the refused endpoint %s or mint a key', async (endpoint) => {
      const result = await executeWithRetries(endpoint)

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it.each([
      'https://untrusted.example/api/sales/orders',
      '/backend/login',
      null,
    ])('does not retry the refused redirect %s and cleans up its only key', async (location) => {
      mockFetch.mockResolvedValue(redirectTo(302, location))

      const result = await executeWithRetries('/api/sales/orders')

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(createdApiKeys).toHaveLength(1)
      expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
    })

    it('does not restart a refused redirect chain after reaching its limit', async () => {
      mockFetch.mockResolvedValue(redirectTo(308, '/api/sales/orders'))

      const result = await executeWithRetries('/api/sales/orders')

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(mockFetch).toHaveBeenCalledTimes(4)
      expect(createdApiKeys).toHaveLength(1)
      expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
    })

    it('does not retry when no traceable user roles can be resolved', async () => {
      ;(mockEm.find as unknown as jest.Mock).mockImplementation(() => Promise.resolve([]))

      const result = await executeWithRetries('/api/sales/orders')

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/no traceable user roles/)
      expect(result.retryCount).toBe(1)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('does not resend a request whose response belongs to another tenant', async () => {
      mockFetch.mockResolvedValue(okJson({ tenantId: 'tenant-other' }))

      const result = await executeWithRetries('/api/sales/orders')

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/Tenant ID mismatch/)
      expect(result.retryCount).toBe(1)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(createdApiKeys).toHaveLength(1)
      expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
    })

    it.each(['network', 'server'])('still retries a transient %s failure and cleans up both keys', async (failure) => {
      if (failure === 'network') {
        mockFetch.mockRejectedValueOnce(new Error('[internal] connection reset'))
      } else {
        mockFetch.mockResolvedValueOnce({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({ error: 'temporarily unavailable' }),
        } as Response)
      }
      mockFetch.mockResolvedValueOnce(okJson())

      const result = await executeWithRetries('/api/sales/orders')

      expect(result.success).toBe(true)
      expect(result.retryCount).toBe(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(createdApiKeys).toHaveLength(2)
      expect(createdApiKeys.every((record) => record.deletedAt instanceof Date)).toBe(true)
    })

    it('rejects a same-host http:// endpoint when APP_URL is https, before minting a key or sending', async () => {
      mockFetch.mockResolvedValue(okJson())

      await expect(
        executeCallApi(mockEm, { endpoint: 'http://shop.example.com/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/origin/i)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('rejects a same-host endpoint on the explicit default port of the other scheme', async () => {
      mockFetch.mockResolvedValue(okJson())

      await expect(
        executeCallApi(mockEm, { endpoint: 'http://shop.example.com:80/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/origin/i)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('rejects a same-origin absolute endpoint outside /api/', async () => {
      mockFetch.mockResolvedValue(okJson())

      await expect(
        executeCallApi(mockEm, { endpoint: 'https://shop.example.com/backend/settings' }, mockContext, mockContainer),
      ).rejects.toThrow(/only supports \/api\/\*/)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('rejects a relative endpoint that escapes /api/ through dot segments', async () => {
      mockFetch.mockResolvedValue(okJson())

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/../backend/settings' }, mockContext, mockContainer),
      ).rejects.toThrow(/only supports \/api\/\*/)

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/%2e%2e/backend/settings' }, mockContext, mockContainer),
      ).rejects.toThrow(/only supports \/api\/\*/)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('accepts a same-origin https /api/ endpoint and sends it unchanged', async () => {
      mockFetch.mockResolvedValue(okJson())

      await executeCallApi(mockEm, { endpoint: 'https://shop.example.com/api/sales/orders' }, mockContext, mockContainer)

      const [url] = mockFetch.mock.calls[0] as any
      expect(url).toBe('https://shop.example.com/api/sales/orders')
    })

    it('accepts an explicit default port that matches the APP_URL scheme', async () => {
      mockFetch.mockResolvedValue(okJson())

      await executeCallApi(mockEm, { endpoint: 'https://shop.example.com:443/api/sales/orders' }, mockContext, mockContainer)

      const [url] = mockFetch.mock.calls[0] as any
      expect(url).toBe('https://shop.example.com/api/sales/orders')
    })

    it('keeps the APP_URL base path and ignores a trailing slash on APP_URL', async () => {
      process.env.APP_URL = 'https://shop.example.com/store/'
      mockFetch.mockResolvedValue(okJson())

      await executeCallApi(mockEm, { endpoint: '/api/sales/orders?limit=5' }, mockContext, mockContainer)

      const [url] = mockFetch.mock.calls[0] as any
      expect(url).toBe('https://shop.example.com/store/api/sales/orders?limit=5')

      await expect(
        executeCallApi(mockEm, { endpoint: 'https://shop.example.com/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/only supports \/api\/\*/)
    })

    it('accepts an {{env.APP_URL}}/api/ endpoint when APP_URL ends with a slash', async () => {
      process.env.APP_URL = 'https://shop.example.com/'
      mockFetch.mockResolvedValue(okJson())

      await executeCallApi(mockEm, { endpoint: '{{env.APP_URL}}/api/sales/orders' }, mockContext, mockContainer)

      const [url] = mockFetch.mock.calls[0] as any
      expect(url).toBe('https://shop.example.com/api/sales/orders')
    })

    it('does not let fetch follow redirects on its own', async () => {
      mockFetch.mockResolvedValue(okJson())

      await executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer)

      const [, options] = mockFetch.mock.calls[0] as any
      expect(options.redirect).toBe('manual')
    })

    it('refuses a redirect that leaves the APP_URL origin and still deletes the key', async () => {
      mockFetch.mockResolvedValueOnce(redirectTo(302, 'http://shop.example.com/api/sales/orders'))

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/refused to follow redirect 302/)

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
    })

    it('refuses a same-origin redirect outside /api/ and a redirect without Location', async () => {
      mockFetch.mockResolvedValueOnce(redirectTo(307, '/backend/login'))

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/refused to follow redirect 307/)

      mockFetch.mockResolvedValueOnce(redirectTo(301, null))

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/refused to follow redirect 301/)

      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('follows a same-origin /api/ redirect with the same method, body and credentials', async () => {
      mockFetch
        .mockResolvedValueOnce(redirectTo(308, '/api/sales/orders'))
        .mockResolvedValueOnce(okJson({ id: 'order-1' }))

      const result = await executeCallApi(
        mockEm,
        { endpoint: '/api/sales/orders/', method: 'POST', body: { note: 'x' } },
        mockContext,
        mockContainer,
      )

      expect(result.body).toEqual({ id: 'order-1' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      const [firstUrl, firstOptions] = mockFetch.mock.calls[0] as any
      const [secondUrl, secondOptions] = mockFetch.mock.calls[1] as any
      expect(firstUrl).toBe('https://shop.example.com/api/sales/orders/')
      expect(secondUrl).toBe('https://shop.example.com/api/sales/orders')
      expect(secondOptions.method).toBe('POST')
      expect(secondOptions.body).toBe(JSON.stringify({ note: 'x' }))
      expect(secondOptions.redirect).toBe('manual')
      expect(secondOptions.headers.Authorization).toBe(firstOptions.headers.Authorization)
    })

    it('switches to GET without a body when a POST is answered with 303', async () => {
      mockFetch
        .mockResolvedValueOnce(redirectTo(303, 'https://shop.example.com/api/sales/orders/order-1'))
        .mockResolvedValueOnce(okJson({ id: 'order-1' }))

      await executeCallApi(
        mockEm,
        { endpoint: '/api/sales/orders', method: 'POST', body: { note: 'x' } },
        mockContext,
        mockContainer,
      )

      const [, secondOptions] = mockFetch.mock.calls[1] as any
      expect(secondOptions.method).toBe('GET')
      expect(secondOptions.body).toBeUndefined()
    })

    it('switches a POST answered with 302 to GET and drops the body content type', async () => {
      mockFetch
        .mockResolvedValueOnce(redirectTo(302, '/api/sales/orders/order-1'))
        .mockResolvedValueOnce(okJson({ id: 'order-1' }))

      await executeCallApi(
        mockEm,
        { endpoint: '/api/sales/orders', method: 'POST', body: { note: 'x' } },
        mockContext,
        mockContainer,
      )

      const [, secondOptions] = mockFetch.mock.calls[1] as any
      expect(secondOptions.method).toBe('GET')
      expect(secondOptions.body).toBeUndefined()
      expect(secondOptions.headers['Content-Type']).toBeUndefined()
      expect(secondOptions.headers.Authorization).toMatch(/^apikey omk_/)
    })

    it('refuses oversized responses and closes the body of a refused redirect', async () => {
      const cancel = jest.fn(async () => undefined)
      mockFetch.mockResolvedValueOnce({ ...redirectTo(307, null), body: { cancel } })
      await expect(executeCallApi(mockEm, { endpoint: '/api/orders' }, mockContext, mockContainer)).rejects.toThrow()
      expect(cancel).toHaveBeenCalledTimes(1)
      mockFetch.mockResolvedValueOnce(new Response('large', { headers: { 'content-length': '1048577' } }))
      await expect(executeCallApi(mockEm, { endpoint: '/api/orders' }, mockContext, mockContainer)).rejects.toThrow(/exceeds/)
    })

    it('does not retry a deterministic client refusal', async () => {
      mockFetch.mockResolvedValue(new Response('invalid', { status: 400 }))
      const result = await executeWithRetries('/api/orders')
      expect(result.success).toBe(false)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('cancels the body of a followed redirect response', async () => {
      const cancel = jest.fn(async () => undefined)
      mockFetch
        .mockResolvedValueOnce({ ...redirectTo(308, '/api/sales/orders'), body: { cancel } })
        .mockResolvedValueOnce(okJson())

      await executeCallApi(mockEm, { endpoint: '/api/sales/orders/' }, mockContext, mockContainer)

      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('treats a 304 as a response, not a redirect', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 304,
        statusText: 'Not Modified',
        headers: new Map(),
        text: async () => '',
      } as any)

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/CALL_API request failed with status 304/)

      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('rejects protocol-relative and credential-bearing endpoints before minting a key', async () => {
      mockFetch.mockResolvedValue(okJson())

      await expect(
        executeCallApi(mockEm, { endpoint: '//evil.example.com/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/only supports \/api\/\*/)

      await expect(
        executeCallApi(mockEm, { endpoint: 'https://user:secret@shop.example.com/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/must not contain credentials/)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('rejects every endpoint when APP_URL has no http(s) scheme', async () => {
      process.env.APP_URL = 'localhost:3000'
      mockFetch.mockResolvedValue(okJson())

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/requires an http\(s\) APP_URL/)

      process.env.APP_URL = 'not a url'

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/requires an http\(s\) APP_URL, got: not a url/)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('matches an IPv6 APP_URL origin', async () => {
      process.env.APP_URL = 'http://[::1]:3000'
      mockFetch.mockResolvedValue(okJson())

      await executeCallApi(mockEm, { endpoint: 'http://[0:0:0:0:0:0:0:1]:3000/api/sales/orders' }, mockContext, mockContainer)

      const [url] = mockFetch.mock.calls[0] as any
      expect(url).toBe('http://[::1]:3000/api/sales/orders')

      await expect(
        executeCallApi(mockEm, { endpoint: 'http://[::1]:3001/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/origin/i)
    })

    it('refuses to follow more than three redirects', async () => {
      mockFetch.mockResolvedValue(redirectTo(308, '/api/sales/orders'))

      await expect(
        executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
      ).rejects.toThrow(/refused to follow redirect 308/)

      expect(mockFetch).toHaveBeenCalledTimes(4)
    })

    it('reports refusals in the resolved locale', async () => {
      const originalForcedLocale = process.env.OM_FORCE_LOCALE
      process.env.OM_FORCE_LOCALE = 'pl'
      registerModules([{ id: 'workflows', translations: { pl: workflowsPl } }] as any)
      invalidateDictionaryCache()
      try {
        await expect(
          executeCallApi(mockEm, { endpoint: 'http://shop.example.com/api/sales/orders' }, mockContext, mockContainer),
        ).rejects.toThrow(
          'Ochrona przed SSRF: origin endpointu CALL_API (http://shop.example.com) nie zgadza się z originem APP_URL (https://shop.example.com)',
        )

        mockFetch.mockResolvedValueOnce(redirectTo(301, null))

        await expect(
          executeCallApi(mockEm, { endpoint: '/api/sales/orders' }, mockContext, mockContainer),
        ).rejects.toThrow('CALL_API odmówił podążenia za przekierowaniem 301 do (brak nagłówka Location)')

        await expect(
          executeCallApi(
            mockEm,
            { endpoint: '/api/catalog/products/{{context.productId}}' },
            { ...mockContext, workflowContext: { productId: '../../auth/users?pageSize=2' } },
            mockContainer,
          ),
        ).rejects.toThrow(
          'CALL_API odrzucił wstawioną wartość endpointu, która mogłaby zmienić ścieżkę lub zapytanie żądania',
        )

        await expect(
          executeCallApi(
            mockEm,
            { endpoint: '{{context.endpoint}}' },
            { ...mockContext, workflowContext: { endpoint: '/api/auth/users' } },
            mockContainer,
          ),
        ).rejects.toThrow(
          'Endpoint CALL_API musi zaczynać się od stałego prefiksu trasy /api/* przed wstawianymi wartościami',
        )
      } finally {
        if (originalForcedLocale === undefined) delete process.env.OM_FORCE_LOCALE
        else process.env.OM_FORCE_LOCALE = originalForcedLocale
        registerModules([])
        invalidateDictionaryCache()
      }
    })
  })

  describe('endpoint interpolation encoding and traversal guard (issue #13908)', () => {
    const originalAppUrl = process.env.APP_URL

    const okJson = (body: unknown = { ok: true }) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map([['content-type', 'application/json']]),
      json: async () => body,
    }) as any

    const runCallApiActivity = (
      endpoint: string,
      workflowContext: Record<string, unknown>,
      interpolationMode?: 'strict' | 'lenient',
    ) => executeActivity(
      mockEm,
      mockContainer,
      {
        activityId: 'call-api-13908',
        activityType: 'CALL_API',
        config: { endpoint, method: 'GET' },
        retryPolicy: {
          maxAttempts: 3,
          initialIntervalMs: 1,
          backoffCoefficient: 1,
          maxIntervalMs: 1,
        },
      },
      {
        ...mockContext,
        workflowContext,
        ...(interpolationMode ? { interpolationMode } : {}),
      },
    )

    beforeEach(() => {
      mockFetch.mockReset()
      process.env.APP_URL = 'https://shop.example.com'
    })

    afterEach(() => {
      if (originalAppUrl === undefined) delete process.env.APP_URL
      else process.env.APP_URL = originalAppUrl
    })

    it('interpolates ordinary path parameters safely through executeActivity and executeCallApi', async () => {
      mockFetch.mockResolvedValue(okJson({ id: 'prod-123' }))

      const activityResult = await runCallApiActivity(
        '/api/catalog/products/{{context.productId}}',
        { productId: '550e8400-e29b-41d4-a716-446655440000' },
      )
      expect(activityResult.success).toBe(true)
      expect((mockFetch.mock.calls[0] as any)[0]).toBe(
        'https://shop.example.com/api/catalog/products/550e8400-e29b-41d4-a716-446655440000',
      )

      await executeCallApi(
        mockEm,
        { endpoint: '{{env.APP_URL}}/api/catalog/products/item-{{context.productId | upper}}/variants/{{context.variantId}}' },
        { ...mockContext, workflowContext: { productId: 'sku 1', variantId: 'code:v1.2' } },
        mockContainer,
      )
      expect((mockFetch.mock.calls[1] as any)[0]).toBe(
        'https://shop.example.com/api/catalog/products/item-SKU%201/variants/code%3Av1.2',
      )

      await executeCallApi(
        mockEm,
        { endpoint: 'https://shop.example.com/api/catalog/products/{{context.productId}}' },
        { ...mockContext, workflowContext: { productId: '100% cotton' } },
        mockContainer,
      )
      expect((mockFetch.mock.calls[2] as any)[0]).toBe(
        'https://shop.example.com/api/catalog/products/100%25%20cotton',
      )
    })

    it('encodes query and fragment placeholders so values cannot inject extra parameters or fragments', async () => {
      mockFetch.mockResolvedValue(okJson())

      const result = await runCallApiActivity(
        '/api/customers/people?search={{context.q}}&pageSize=1',
        { q: '../../auth/users?pageSize=99&admin=true#injected' },
      )

      expect(result.success).toBe(true)
      const [requestedUrl] = mockFetch.mock.calls[0] as any
      const parsed = new URL(requestedUrl)
      expect(parsed.pathname).toBe('/api/customers/people')
      expect(parsed.searchParams.get('search')).toBe('../../auth/users?pageSize=99&admin=true#injected')
      expect(parsed.searchParams.get('pageSize')).toBe('1')
      expect(parsed.searchParams.get('admin')).toBeNull()
      expect(parsed.hash).toBe('')
    })

    it('allows dot values and empty strings in query parameters while preserving APP_URL base path', async () => {
      process.env.APP_URL = 'https://shop.example.com/store/'
      mockFetch.mockResolvedValue(okJson())

      const result = await runCallApiActivity(
        '/api/catalog/products?search={{context.q}}&tag={{context.tag}}',
        { q: '..', tag: '' },
      )

      expect(result.success).toBe(true)
      const [requestedUrl] = mockFetch.mock.calls[0] as any
      expect(requestedUrl).toBe('https://shop.example.com/store/api/catalog/products?search=..&tag=')

      const relativePathResult = await runCallApiActivity(
        '/api/catalog/products/{{context.productId}}',
        { productId: 'prod-42' },
      )
      expect(relativePathResult.success).toBe(true)
      expect((mockFetch.mock.calls[1] as any)[0]).toBe('https://shop.example.com/store/api/catalog/products/prod-42')

      const absolutePathResult = await runCallApiActivity(
        'https://shop.example.com/store/api/catalog/products/{{context.productId}}',
        { productId: 'prod-43' },
      )
      expect(absolutePathResult.success).toBe(true)
      expect((mockFetch.mock.calls[2] as any)[0]).toBe('https://shop.example.com/store/api/catalog/products/prod-43')
    })

    it.each([
      ['raw traversal with query', '../../auth/users?pageSize=2'],
      ['relative parent traversal', '../orders'],
      ['single dot segment', '.'],
      ['double dot segment', '..'],
      ['percent-encoded double dot', '%2e%2e'],
      ['uppercase percent-encoded double dot', '%2E%2E'],
      ['mixed dot and percent-encoded dot', '.%2e'],
      ['percent-encoded dot then literal dot', '%2e.'],
      ['percent-encoded single dot', '%2e'],
      ['double percent-encoded double dot', '%252e%252e'],
      ['deeply nested percent-encoded double dot', '%25252525252e%25252525252e'],
      ['encoded traversal path', '%2e%2e%2f%2e%2e%2fauth%2fusers'],
      ['encoded slash injection', 'prod%2f..%2fauth'],
      ['backslash traversal', '..\\..\\auth\\users'],
      ['encoded backslash injection', 'prod%5cauth'],
      ['slash injection', 'prod/extra'],
      ['leading slash', '/api/auth/users'],
      ['query injection in path', 'prod-1?pageSize=2'],
      ['encoded query injection in path', 'prod-1%3fpageSize=2'],
      ['fragment injection in path', 'prod-1#section'],
      ['encoded fragment injection in path', 'prod-1%23section'],
      ['CRLF injection in path', 'prod-1\r\nX-Injected: 1'],
      ['null byte in path', 'prod-1\0evil'],
      ['malformed percent encoding hiding traversal', '%2e%2e%2f%ZZ'],
      ['unpaired UTF-16 surrogate in path', '\uD800'],
      ['empty path segment', ''],
    ])('refuses unsafe path placeholder (%s) without retries, API key minting, or fetch', async (_label, payload) => {
      const result = await runCallApiActivity(
        '/api/catalog/products/{{context.productId}}',
        { productId: payload },
      )

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(result.error).toContain('CALL_API refused an interpolated endpoint value')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it.each([
      ['split dot segments across two placeholders', '/api/catalog/products/{{context.a}}{{context.b}}', { a: '.', b: '.' }],
      ['literal dot plus interpolated dot', '/api/catalog/products/.{{context.a}}', { a: '.' }],
      ['literal double-dot plus empty placeholder', '/api/catalog/products/..{{context.a}}', { a: '' }],
      ['empty intermediate path segment', '/api/catalog/products/{{context.productId}}/variants', { productId: '' }],
    ])('refuses combined dot or empty path segments (%s)', async (_label, endpoint, workflowContext) => {
      const result = await runCallApiActivity(endpoint, workflowContext)

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(result.error).toContain('CALL_API refused an interpolated endpoint value')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it.each([
      ['single context placeholder', '{{context.endpoint}}', { endpoint: '/api/auth/users?pageSize=2' }],
      ['APP_URL followed directly by context placeholder', '{{env.APP_URL}}{{context.path}}', { path: '/api/auth/users' }],
      ['interpolated host', 'https://{{context.host}}/api/sales/orders', { host: 'shop.example.com' }],
      ['interpolated port', 'https://shop.example.com:{{context.port}}/api/sales/orders', { port: '443' }],
      ['dynamic top-level prefix before /api/', '/{{context.prefix}}/api/sales/orders', { prefix: 'store' }],
      ['incomplete /api prefix without slash', '/api{{context.rest}}', { rest: '/auth/users' }],
    ])('refuses endpoints without a static /api/* route prefix (%s)', async (_label, endpoint, workflowContext) => {
      const result = await runCallApiActivity(endpoint, workflowContext)

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(result.error).toContain('CALL_API endpoint must declare a static /api/* route prefix')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('does not double-interpolate context values when running through executeActivity', async () => {
      mockFetch.mockResolvedValue(okJson({ ok: true }))

      const result = await executeActivity(
        mockEm,
        mockContainer,
        {
          activityId: 'call-api-no-double-interp',
          activityType: 'CALL_API',
          config: {
            endpoint: '/api/catalog/products/{{context.productId}}',
            method: 'POST',
            body: { note: '{{context.note}}' },
          },
        },
        {
          ...mockContext,
          workflowContext: {
            productId: '{{context.secret}}',
            note: '{{context.secret}}',
            secret: '../../auth/users?pageSize=2',
          },
        },
      )

      expect(result.success).toBe(true)
      const [requestedUrl, init] = mockFetch.mock.calls[0] as any
      expect(requestedUrl).toBe('https://shop.example.com/api/catalog/products/%7B%7Bcontext.secret%7D%7D')
      expect(JSON.parse(init.body)).toEqual({ note: '{{context.secret}}' })
    })

    it('refuses unpaired UTF-16 surrogates in query placeholders without retrying', async () => {
      const result = await runCallApiActivity(
        '/api/customers/people?search={{context.q}}',
        { q: '\uD800' },
      )

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(result.error).toContain('CALL_API refused an interpolated endpoint value')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it.each([
      ['query before path slash', 'https://shop.example.com?x=/api/catalog/products/{{context.id}}'],
      ['fragment before path slash', 'https://shop.example.com#/api/catalog/products/{{context.id}}'],
      ['backslash before path slash', 'https://shop.example.com\\backend/api/catalog/products/{{context.id}}'],
    ])('refuses malformed absolute templates with delimiters before path (%s)', async (_label, endpoint) => {
      const result = await runCallApiActivity(endpoint, { id: 'prod-1' })

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(result.error).toContain('Invalid endpoint URL')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('preserves strict interpolation failures for unresolved endpoint placeholders', async () => {
      const result = await runCallApiActivity(
        '/api/catalog/products/{{context.missingProductId}}',
        {},
        'strict',
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('context path "missingProductId" is not defined')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it.each([
      ['encoded dot-slash traversal', '/api/customers/..%2fwebhooks'],
      ['double-encoded dot traversal', '/api/customers/%252e%252e/webhooks'],
      ['double-encoded slash traversal', '/api/customers/..%252fwebhooks'],
      ['encoded backslash traversal', '/api/customers/..%5cwebhooks'],
      ['mixed literal percent and traversal', '/api/customers/100%25%20cotton/..%2f..%2fwebhooks'],
      ['double-encoded sensitive route with literal percent', '/api/%2577ebhooks/100%25%20cotton'],
      ['null byte suffix', '/api/webhooks%00'],
      ['exact /api/auth root', '/api/auth'],
    ])('refuses restricted endpoint evasion (%s) under initiator permissions', async (_label, endpoint) => {
      await expect(
        executeCallApi(
          mockEm,
          { endpoint },
          mockContext,
          mockContainer,
        ),
      ).rejects.toThrow(/Refusing to invoke/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(createdApiKeys).toHaveLength(0)
    })

    it('refuses a 302 redirect to a restricted endpoint under initiator permissions', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 302,
        statusText: 'Found',
        headers: new Headers({ location: '/api/webhooks' }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      })

      await expect(
        executeCallApi(
          mockEm,
          { endpoint: '/api/catalog/products' },
          mockContext,
          mockContainer,
        ),
      ).rejects.toThrow(/Refusing to invoke sensitive endpoint "\/api\/webhooks"/)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })
})
