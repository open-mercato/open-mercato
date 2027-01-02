/** @jest-environment node */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { WorkflowInstance } from '../../data/entities'
import { createTransactionalEntityManagerDouble } from '../../../../test-utils/transactionalEntityManagerDouble'
import { createApiKeyOneTimeIssuer } from '../../../api_keys/services/oneTimeIssuerService'
import { executeActivity, executeCallApi, type ActivityContext, type ActivityDefinition } from '../activity-executor'
import { DRY_RUN_EVENT_TYPES } from '../dry-run'
import {
  WORKFLOW_API_MOCK_MAX_MATCH_WORK,
  WORKFLOW_API_MOCK_MAX_PATTERN_LENGTH,
  WORKFLOW_API_MOCK_MAX_RULES,
  WORKFLOW_API_MOCK_MAX_URL_LENGTH,
  WORKFLOW_API_MOCK_REDACTED_VALUE,
  WorkflowApiMockError,
  createWorkflowApiMockSession,
  getActiveWorkflowApiMockContext,
  getActiveWorkflowApiMockUsage,
  isWorkflowApiMockError,
  redactWorkflowApiHeaders,
  redactWorkflowApiUrl,
  requiredUnusedWorkflowApiMockIds,
  resolveActiveWorkflowApiMockCall,
  withWorkflowApiMockContext,
  workflowApiMockRuleSchema,
  workflowApiMocksInputSchema,
  type WorkflowApiRecordedFixture,
} from '../api-mock-context'

jest.mock('../../../auth/lib/activeStaffUser', () => ({
  resolveActiveStaffActorId: async (_em: unknown, actorId?: string | null) => actorId?.trim() || null,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: any, Entity: any, query: any) => em.findOne(Entity, query)),
  findWithDecryption: jest.fn(async (em: any, Entity: any, query: any, opts: any) => em.find(Entity, query, opts)),
}))

const originalFetch = global.fetch
const originalAppUrl = process.env.APP_URL
const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>

function makeForbiddenContainer(): AwilixContainer {
  return {
    hasRegistration: jest.fn(() => {
      throw new Error('Mocked/replayed CALL_API must not touch DI container')
    }),
    resolve: jest.fn((token: string) => {
      throw new Error(`Mocked/replayed CALL_API must not resolve DI service: ${token}`)
    }),
  } as unknown as AwilixContainer
}

function makeDryRunEm() {
  const logged: Array<{ eventType: string; eventData: Record<string, unknown> }> = []
  const em = {
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => {
      if (typeof payload.eventType === 'string') {
        logged.push({
          eventType: payload.eventType,
          eventData: (payload.eventData ?? {}) as Record<string, unknown>,
        })
      }
      return payload
    }),
    persist: jest.fn(function persist(this: unknown) {
      return this
    }),
    flush: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
  } as unknown as EntityManager
  return { em, logged }
}

function makeInstance(overrides: Partial<WorkflowInstance> = {}): WorkflowInstance {
  return {
    id: 'wf-instance-mock-1',
    definitionId: 'def-123',
    workflowId: 'order-flow',
    version: 1,
    status: 'RUNNING',
    currentStepId: 'step-fetch',
    context: {},
    startedAt: new Date(),
    retryCount: 0,
    isDryRun: false,
    tenantId: 'tenant-456',
    organizationId: 'org-789',
    metadata: { initiatedBy: 'author-user-789' },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as WorkflowInstance
}

function makeContext(
  instance: WorkflowInstance,
  workflowContext: Record<string, unknown> = { orderId: 'ord-42', customerId: 'cust-9' },
  stepId?: string,
): ActivityContext {
  return {
    workflowInstance: instance,
    workflowContext,
    stepInstanceId: 'step-instance-1',
    ...(stepId ? { stepContext: { stepId } } : {}),
  }
}

function makeLiveHarness() {
  const createdApiKeys: Array<Record<string, unknown>> = []
  const roleByUser = new Map([['author-user-789', 'role-author-uuid']])

  const entityManagerDouble = createTransactionalEntityManagerDouble({
    create: jest.fn((_Entity: any, data: any) => {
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
        return Promise.resolve(
          [...roleByUser.values()]
            .filter((id) => query.id.$in.includes(id))
            .map((id) => ({ id, tenantId: query.tenantId || 'tenant-456' })),
        )
      }
      if (entityName === 'ApiKey' && Array.isArray(query?.id?.$in)) {
        return Promise.resolve(createdApiKeys.filter((record) => query.id.$in.includes(record.id)))
      }
      return Promise.resolve([])
    }),
  })
  const createIsolatedFork = entityManagerDouble.fork
  entityManagerDouble.fork = jest.fn(() => createIsolatedFork())
  const mockEm = entityManagerDouble as unknown as EntityManager
  const apiKeyOneTimeIssuer = createApiKeyOneTimeIssuer(mockEm)

  const mockContainer = {
    hasRegistration: jest.fn((key: string) => key === 'em' || key === 'apiKeyOneTimeIssuer'),
    resolve: jest.fn((key: string) => {
      if (key === 'em') return mockEm
      if (key === 'apiKeyOneTimeIssuer') return apiKeyOneTimeIssuer
      return null
    }),
  } as unknown as AwilixContainer

  return { mockEm, mockContainer, createdApiKeys }
}

beforeEach(() => {
  global.fetch = mockFetch as unknown as typeof fetch
  mockFetch.mockReset()
  process.env.APP_URL = 'http://localhost:3000'
})

afterEach(() => {
  global.fetch = originalFetch
  if (originalAppUrl === undefined) {
    delete process.env.APP_URL
  } else {
    process.env.APP_URL = originalAppUrl
  }
})

describe('workflow API mock context — matching, usage, and errors', () => {
  it('returns null outside an active context', () => {
    expect(getActiveWorkflowApiMockContext()).toBeNull()
    expect(getActiveWorkflowApiMockUsage()).toBeNull()
  })

  it('matches exact URL, urlPrefix, glob urlPattern, RegExp urlPattern, method, stepId, and activityId without touching DI or fetch', async () => {
    const { em } = makeDryRunEm()
    const instance = makeInstance()

    const session = createWorkflowApiMockSession({
      mode: 'mock',
      mocks: [
        {
          id: 'exact-get',
          method: 'GET',
          url: '/api/sales/orders/ord-42',
          status: 200,
          headers: { 'x-mock-source': 'exact' },
          body: { id: 'ord-42', status: 'open' },
          required: true,
        },
        {
          id: 'prefix-post',
          method: 'post',
          urlPrefix: '/api/customers/',
          response: { status: 201, body: { created: true } },
          required: true,
        },
        {
          id: 'glob-pattern',
          method: 'PUT',
          urlPattern: '/api/catalog/*/items/**',
          stepId: 'step-sync',
          activityId: 'act-sync',
          status: 200,
          body: { synced: true },
        },
        {
          id: 'regex-pattern',
          method: '*',
          urlPattern: /^\/api\/inventory\/sku-[0-9]+\.json$/,
          status: 200,
          body: { stock: 7 },
        },
      ],
    })

    await session.run(async () => {
      expect(getActiveWorkflowApiMockContext()?.mode).toBe('mock')

      const exactResult = await executeCallApi(
        em,
        { endpoint: '/api/sales/orders/{{context.orderId}}', method: 'GET' },
        makeContext(instance),
        makeForbiddenContainer(),
      )
      expect(exactResult).toMatchObject({
        status: 200,
        statusText: 'OK',
        headers: { 'x-mock-source': 'exact' },
        body: { id: 'ord-42', status: 'open' },
        authenticated: true,
        tenantId: 'tenant-456',
        organizationId: 'org-789',
      })

      const prefixResult = await executeCallApi(
        em,
        { endpoint: '/api/customers/people', method: 'POST', body: { name: 'Ada' } },
        makeContext(instance),
        makeForbiddenContainer(),
      )
      expect(prefixResult.status).toBe(201)
      expect(prefixResult.body).toEqual({ created: true })

      const globResult = await executeCallApi(
        em,
        { endpoint: '/api/catalog/store-1/items/a/b', method: 'PUT' },
        makeContext(instance, {}, 'step-sync'),
        makeForbiddenContainer(),
        undefined,
        { activityId: 'act-sync' },
      )
      expect(globResult.body).toEqual({ synced: true })

      // Confirm regex metacharacter escaping works ('.' must NOT match 'X' in literal regex)
      const regexResult = await executeCallApi(
        em,
        { endpoint: '/api/inventory/sku-123.json', method: 'DELETE' },
        makeContext(instance),
        makeForbiddenContainer(),
      )
      expect(regexResult.body).toEqual({ stock: 7 })
    })

    expect(mockFetch).not.toHaveBeenCalled()
    expect(session.getRequiredUnusedMockIds()).toEqual([])
    const usage = session.getUsage()
    expect(usage.used.map((entry) => entry.id)).toEqual([
      'exact-get',
      'prefix-post',
      'glob-pattern',
      'regex-pattern',
    ])
    expect(usage.unused).toEqual([])
    expect(usage.unmatched).toEqual([])
  })

  it('escapes consecutive regex metacharacters in glob urlPattern safely (no /g state drift)', async () => {
    const { em } = makeDryRunEm()
    const instance = makeInstance()

    await withWorkflowApiMockContext(
      {
        mode: 'mock',
        mocks: [
          {
            method: 'GET',
            urlPattern: '/api/v1.0/items/*.json',
            status: 200,
            body: { ok: true },
          },
        ],
      },
      async () => {
        const matched = await executeCallApi(
          em,
          { endpoint: '/api/v1.0/items/abc.json', method: 'GET' },
          makeContext(instance),
          makeForbiddenContainer(),
        )
        expect(matched.body).toEqual({ ok: true })

        await expect(
          executeCallApi(
            em,
            { endpoint: '/api/v1X0/items/abcXjson', method: 'GET' },
            makeContext(instance),
            makeForbiddenContainer(),
          ),
        ).rejects.toThrow(/No CALL_API mock matched/)
      },
    )
  })

  it('tracks required unused mocks and unmatched calls, and supports strict/ordered/any precedence', async () => {
    const { em } = makeDryRunEm()
    const instance = makeInstance()
    const hits: string[] = []
    const misses: string[] = []

    const session = createWorkflowApiMockSession({
      mode: 'mock',
      mocks: [
        {
          id: 'first-strict',
          method: 'GET',
          url: '/api/sales/orders',
          match: 'strict',
          status: 200,
          body: { attempt: 1 },
          required: true,
        },
        {
          id: 'fallback-any',
          method: 'GET',
          url: '/api/sales/orders',
          match: 'any',
          status: 200,
          body: { attempt: 'fallback' },
        },
        {
          id: 'must-call-webhook-sync',
          method: 'POST',
          url: '/api/sales/finalize',
          status: 200,
          body: { finalized: true },
          required: true,
        },
      ],
      observeHit: (event) => hits.push(event.mockId),
      observeMiss: (event) => misses.push(`${event.method} ${event.pathname}`),
    })

    await session.run(async () => {
      const r1 = await executeCallApi(
        em,
        { endpoint: '/api/sales/orders', method: 'GET' },
        makeContext(instance),
        makeForbiddenContainer(),
      )
      const r2 = await executeCallApi(
        em,
        { endpoint: '/api/sales/orders', method: 'GET' },
        makeContext(instance),
        makeForbiddenContainer(),
      )
      const r3 = await executeCallApi(
        em,
        { endpoint: '/api/sales/orders', method: 'GET' },
        makeContext(instance),
        makeForbiddenContainer(),
      )

      expect(r1.body).toEqual({ attempt: 1 })
      expect(r2.body).toEqual({ attempt: 'fallback' })
      expect(r3.body).toEqual({ attempt: 'fallback' })

      await expect(
        executeCallApi(
          em,
          { endpoint: '/api/sales/unknown?token=top-secret-123', method: 'POST' },
          makeContext(instance),
          makeForbiddenContainer(),
        ),
      ).rejects.toSatisfy((error: unknown) => {
        if (!isWorkflowApiMockError(error)) return false
        return (
          error.code === 'workflow_api_mock_miss' &&
          error.activityRefused === true &&
          !error.message.includes('top-secret-123') &&
          error.url.includes(WORKFLOW_API_MOCK_REDACTED_VALUE)
        )
      })
    })

    expect(hits).toEqual(['first-strict', 'fallback-any', 'fallback-any'])
    expect(misses).toEqual([`POST /api/sales/unknown?token=${WORKFLOW_API_MOCK_REDACTED_VALUE}`])
    expect(session.getRequiredUnusedMockIds()).toEqual(['must-call-webhook-sync'])
    expect(requiredUnusedWorkflowApiMockIds(session.getUsage())).toEqual(['must-call-webhook-sync'])
    expect(session.getUsage().unmatched).toHaveLength(1)
    expect(session.getUsage().unmatched[0].url).not.toContain('top-secret-123')
  })

  it('respects retry behavior for retriable vs non-retriable mock errors and HTTP statuses', async () => {
    const { em } = makeDryRunEm()
    const instance = makeInstance()

    // Non-retriable miss fails fast on attempt 1 despite retryPolicy.maxAttempts = 3
    const missResult = await withWorkflowApiMockContext(
      { mode: 'mock', mocks: [] },
      () =>
        executeActivity(
          em,
          makeForbiddenContainer(),
          {
            activityId: 'a-miss',
            activityType: 'CALL_API',
            config: { endpoint: '/api/sales/orders', method: 'GET' },
            retryPolicy: { maxAttempts: 3, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 },
          },
          makeContext(instance),
        ),
    )
    expect(missResult.success).toBe(false)
    expect(missResult.retryCount).toBe(1)

    // Retriable 500 followed by 200 succeeds on attempt 2
    const retryResult = await withWorkflowApiMockContext(
      {
        mode: 'mock',
        mocks: [
          { method: 'GET', url: '/api/sales/orders', status: 500, body: { error: 'transient' } },
          { method: 'GET', url: '/api/sales/orders', status: 200, body: { recovered: true } },
        ],
      },
      () =>
        executeActivity(
          em,
          makeForbiddenContainer(),
          {
            activityId: 'a-retry',
            activityType: 'CALL_API',
            config: { endpoint: '/api/sales/orders', method: 'GET' },
            retryPolicy: { maxAttempts: 3, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 },
          },
          makeContext(instance),
        ),
    )
    expect(retryResult.success).toBe(true)
    expect(retryResult.retryCount).toBe(1)
    expect(retryResult.output.body).toEqual({ recovered: true })

    // Explicit retriable simulated error retries and succeeds on next mock
    const errorRetryResult = await withWorkflowApiMockContext(
      {
        mode: 'mock',
        mocks: [
          { method: 'POST', url: '/api/sales/orders', error: 'ECONNRESET', retriable: true },
          { method: 'POST', url: '/api/sales/orders', status: 200, body: { ok: true } },
        ],
      },
      () =>
        executeActivity(
          em,
          makeForbiddenContainer(),
          {
            activityId: 'a-err-retry',
            activityType: 'CALL_API',
            config: { endpoint: '/api/sales/orders', method: 'POST' },
            retryPolicy: { maxAttempts: 2, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 },
          },
          makeContext(instance),
        ),
    )
    expect(errorRetryResult.success).toBe(true)
    expect(errorRetryResult.retryCount).toBe(1)
    expect(errorRetryResult.output.body).toEqual({ ok: true })

    // Tenant mismatch guard still fires for mocked responses
    await expect(
      withWorkflowApiMockContext(
        {
          mode: 'mock',
          mocks: [
            {
              method: 'GET',
              url: '/api/sales/orders',
              status: 200,
              body: { id: 'o-1', tenantId: 'other-tenant' },
            },
          ],
        },
        () =>
          executeCallApi(
            em,
            { endpoint: '/api/sales/orders', method: 'GET', validateTenantMatch: true },
            makeContext(instance),
            makeForbiddenContainer(),
          ),
      ),
    ).rejects.toThrow(/Tenant ID mismatch/)
  })

  it('isolates concurrent AsyncLocalStorage contexts without leaking state', async () => {
    const { em } = makeDryRunEm()
    const instance = makeInstance()

    const [first, second] = await Promise.all([
      withWorkflowApiMockContext(
        {
          mode: 'mock',
          mocks: [{ method: 'GET', url: '/api/sales/orders', status: 200, body: { run: 'A' } }],
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 15))
          return executeCallApi(
            em,
            { endpoint: '/api/sales/orders', method: 'GET' },
            makeContext(instance),
            makeForbiddenContainer(),
          )
        },
      ),
      withWorkflowApiMockContext(
        {
          mode: 'mock',
          mocks: [{ method: 'GET', url: '/api/sales/orders', status: 200, body: { run: 'B' } }],
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return executeCallApi(
            em,
            { endpoint: '/api/sales/orders', method: 'GET' },
            makeContext(instance),
            makeForbiddenContainer(),
          )
        },
      ),
    ])

    expect(first.body).toEqual({ run: 'A' })
    expect(second.body).toEqual({ run: 'B' })
  })
})

describe('workflow API record & replay round-trip + secret redaction', () => {
  it('records sanitized fixtures during real execution and replays them deterministically without network calls', async () => {
    const { mockEm, mockContainer } = makeLiveHarness()
    const instance = makeInstance()

    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({
        'content-type': 'application/json',
        'set-cookie': 'session=super-secret-cookie',
        'x-api-key': 'raw-server-key',
        'x-trace-id': 'trace-123',
      }),
      text: async () => JSON.stringify({ id: 'order-99', total: 42 }),
    } as unknown as Response)

    const sinkFixtures: WorkflowApiRecordedFixture[] = []
    const arrayFixtures: WorkflowApiRecordedFixture[] = []

    const liveResult = await withWorkflowApiMockContext(
      {
        mode: 'record',
        sink: (fixture) => sinkFixtures.push(fixture),
        fixtures: arrayFixtures,
      },
      () =>
        executeCallApi(
          mockEm,
          {
            endpoint: '/api/sales/orders?api_key=query-secret&status=open',
            method: 'POST',
            headers: { 'X-Custom-Token': 'custom-token-value', 'X-Correlation-Id': 'corr-1' },
            body: { customerId: '{{context.customerId}}' },
          },
          makeContext(instance, { customerId: 'cust-9' }, 'step-create-order'),
          mockContainer,
          undefined,
          { activityId: 'act-create-order' },
        ),
    )

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(liveResult.status).toBe(200)
    expect(liveResult.body).toEqual({ id: 'order-99', total: 42 })

    // Verify fixture captured in both sink and array with all secrets redacted
    expect(sinkFixtures).toHaveLength(1)
    expect(arrayFixtures).toHaveLength(1)
    const recorded = sinkFixtures[0]
    const serialized = JSON.stringify(recorded)

    expect(serialized).not.toContain('super-secret-cookie')
    expect(serialized).not.toContain('raw-server-key')
    expect(serialized).not.toContain('query-secret')
    expect(serialized).not.toContain('custom-token-value')
    expect(serialized).not.toContain('apikey ')

    expect(recorded.method).toBe('POST')
    expect(recorded.url).toContain(`api_key=${WORKFLOW_API_MOCK_REDACTED_VALUE}`)
    expect(recorded.url).toContain('status=open')
    expect(recorded.requestSummary.headers.Authorization).toBe(WORKFLOW_API_MOCK_REDACTED_VALUE)
    expect(recorded.requestSummary.headers['X-Custom-Token']).toBe(WORKFLOW_API_MOCK_REDACTED_VALUE)
    expect(recorded.requestSummary.headers['X-Correlation-Id']).toBe('corr-1')
    expect(recorded.requestSummary.hasBody).toBe(true)
    expect(recorded.requestSummary.bodyKeys).toEqual(['customerId'])
    expect(recorded.headers?.['set-cookie']).toBe(WORKFLOW_API_MOCK_REDACTED_VALUE)
    expect(recorded.headers?.['x-api-key']).toBe(WORKFLOW_API_MOCK_REDACTED_VALUE)
    expect(recorded.headers?.['x-trace-id']).toBe('trace-123')
    expect(recorded.stepId).toBe('step-create-order')
    expect(recorded.activityId).toBe('act-create-order')

    // Replay against a different APP_URL origin without network or DI access
    mockFetch.mockClear()
    process.env.APP_URL = 'https://ci.example.test'

    const replaySession = createWorkflowApiMockSession({
      mode: 'replay',
      fixtures: sinkFixtures,
    })

    const replayedResult = await replaySession.run(() =>
      executeCallApi(
        mockEm,
        {
          endpoint: '/api/sales/orders?api_key=different-secret&status=open',
          method: 'POST',
          body: { customerId: '{{context.customerId}}' },
        },
        makeContext(instance, { customerId: 'cust-9' }, 'step-create-order'),
        makeForbiddenContainer(),
        undefined,
        { activityId: 'act-create-order' },
      ),
    )

    expect(mockFetch).not.toHaveBeenCalled()
    expect(replayedResult.status).toBe(200)
    expect(replayedResult.body).toEqual({ id: 'order-99', total: 42 })
    expect(replayedResult.headers['x-trace-id']).toBe('trace-123')
    expect(replaySession.getUsage().used).toHaveLength(1)
    expect(replaySession.getUsage().unused).toHaveLength(0)

    // Second call with no remaining fixture fails clearly with workflow_api_fixture_missing
    await expect(
      replaySession.run(() =>
        executeCallApi(
          mockEm,
          { endpoint: '/api/sales/orders?api_key=x&status=open', method: 'POST' },
          makeContext(instance, {}, 'step-create-order'),
          makeForbiddenContainer(),
          undefined,
          { activityId: 'act-create-order' },
        ),
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        isWorkflowApiMockError(error) && error.code === 'workflow_api_fixture_missing',
    )
  })

  it('records and replays HTTP error responses and network errors faithfully', async () => {
    const { mockEm, mockContainer } = makeLiveHarness()
    const instance = makeInstance()

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ error: 'Order missing' }),
    } as unknown as Response)

    mockFetch.mockRejectedValueOnce(new Error('socket hang up'))

    const recorded: WorkflowApiRecordedFixture[] = []

    await expect(
      withWorkflowApiMockContext(
        { mode: 'record', fixtures: recorded },
        () =>
          executeCallApi(
            mockEm,
            { endpoint: '/api/sales/orders/missing', method: 'GET' },
            makeContext(instance),
            mockContainer,
          ),
      ),
    ).rejects.toThrow(/404/)

    await expect(
      withWorkflowApiMockContext(
        { mode: 'record', fixtures: recorded },
        () =>
          executeCallApi(
            mockEm,
            { endpoint: '/api/sales/orders/boom', method: 'GET' },
            makeContext(instance),
            mockContainer,
          ),
      ),
    ).rejects.toThrow(/socket hang up/)

    expect(recorded).toHaveLength(2)
    expect(recorded[0].status).toBe(404)
    expect(recorded[1].status).toBeNull()
    expect(recorded[1].error?.message).toContain('socket hang up')

    mockFetch.mockClear()

    await withWorkflowApiMockContext(
      { mode: 'replay', match: 'ordered', fixtures: recorded },
      async () => {
        await expect(
          executeCallApi(
            mockEm,
            { endpoint: '/api/sales/orders/missing', method: 'GET' },
            makeContext(instance),
            makeForbiddenContainer(),
          ),
        ).rejects.toThrow(/404/)

        await expect(
          executeCallApi(
            mockEm,
            { endpoint: '/api/sales/orders/boom', method: 'GET' },
            makeContext(instance),
            makeForbiddenContainer(),
          ),
        ).rejects.toThrow(/socket hang up/)
      },
    )

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('allows onMiss: live to fall through to live execution on a non-dry-run instance', async () => {
    const { mockEm, mockContainer } = makeLiveHarness()
    const instance = makeInstance({ isDryRun: false })

    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ fromLive: true }),
    } as unknown as Response)

    const session = createWorkflowApiMockSession({
      mode: 'mock',
      onMiss: 'live',
      mocks: [{ method: 'POST', url: '/api/sales/other', status: 201, body: {} }],
    })

    const result = await session.run(() =>
      executeCallApi(
        mockEm,
        { endpoint: '/api/sales/orders', method: 'GET' },
        makeContext(instance),
        mockContainer,
      ),
    )

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(result.body).toEqual({ fromLive: true })
    expect(session.getUsage().unmatched).toEqual([
      expect.objectContaining({
        method: 'GET',
        pathname: '/api/sales/orders',
        resolution: 'live',
      }),
    ])
  })

  it('honors an aborted AbortSignal before resolving a mocked CALL_API call', async () => {
    const { em } = makeDryRunEm()
    const instance = makeInstance()
    const controller = new AbortController()
    controller.abort(new Error('Cancelled by caller'))

    await expect(
      withWorkflowApiMockContext(
        {
          mode: 'mock',
          mocks: [{ method: 'GET', url: '/api/sales/orders', status: 200, body: { ok: true } }],
        },
        () =>
          executeCallApi(
            em,
            { endpoint: '/api/sales/orders', method: 'GET' },
            makeContext(instance),
            makeForbiddenContainer(),
            controller.signal,
          ),
      ),
    ).rejects.toThrow(/Cancelled by caller/)
  })

  it('redacts sensitive query parameters inside recorded error messages', async () => {
    const { mockEm, mockContainer } = makeLiveHarness()
    const instance = makeInstance()
    const recorded: WorkflowApiRecordedFixture[] = []

    mockFetch.mockRejectedValueOnce(
      new Error('connect ECONNREFUSED https://localhost:3000/api/sales/orders?token=leak-me&page=1'),
    )

    await expect(
      withWorkflowApiMockContext(
        { mode: 'record', fixtures: recorded },
        () =>
          executeCallApi(
            mockEm,
            { endpoint: '/api/sales/orders?token=leak-me&page=1', method: 'GET' },
            makeContext(instance),
            mockContainer,
          ),
      ),
    ).rejects.toThrow(/ECONNREFUSED/)

    expect(recorded).toHaveLength(1)
    expect(recorded[0].error?.message).not.toContain('leak-me')
    expect(recorded[0].error?.message).toContain(WORKFLOW_API_MOCK_REDACTED_VALUE)
  })

  it('records the original request URL across guarded redirects so replay matches deterministically', async () => {
    const { mockEm, mockContainer } = makeLiveHarness()
    const instance = makeInstance()

    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 307,
        statusText: 'Temporary Redirect',
        headers: new Headers({ location: '/api/v2/sales/orders/ord-42' }),
        body: { cancel: jest.fn(async () => undefined) },
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ id: 'ord-42', redirected: true }),
      } as unknown as Response)

    const recorded: WorkflowApiRecordedFixture[] = []

    const liveResult = await withWorkflowApiMockContext(
      { mode: 'record', fixtures: recorded },
      () =>
        executeCallApi(
          mockEm,
          { endpoint: '/api/sales/orders/ord-42', method: 'GET' },
          makeContext(instance),
          mockContainer,
        ),
    )

    expect(liveResult.body).toEqual({ id: 'ord-42', redirected: true })
    expect(recorded).toHaveLength(1)
    expect(recorded[0].pathname).toBe('/api/sales/orders/ord-42')

    mockFetch.mockClear()

    const replayed = await withWorkflowApiMockContext(
      { mode: 'replay', fixtures: recorded },
      () =>
        executeCallApi(
          mockEm,
          { endpoint: '/api/sales/orders/ord-42', method: 'GET' },
          makeContext(instance),
          makeForbiddenContainer(),
        ),
    )

    expect(mockFetch).not.toHaveBeenCalled()
    expect(replayed.body).toEqual({ id: 'ord-42', redirected: true })
  })

  it('clones reused mock response bodies and strips sticky regex flags across repeated calls', async () => {
    const { em } = makeDryRunEm()
    const instance = makeInstance()

    await withWorkflowApiMockContext(
      {
        mode: 'mock',
        mocks: [
          {
            method: 'GET',
            urlPattern: /\/api\/sales\/orders\/[0-9]+/y,
            match: 'any',
            status: 200,
            body: { items: ['a'] },
          },
        ],
      },
      async () => {
        const first = await executeCallApi(
          em,
          { endpoint: '/api/sales/orders/1', method: 'GET' },
          makeContext(instance),
          makeForbiddenContainer(),
        )
        ;(first.body as { items: string[] }).items.push('mutated')

        const second = await executeCallApi(
          em,
          { endpoint: '/api/sales/orders/2', method: 'GET' },
          makeContext(instance),
          makeForbiddenContainer(),
        )
        expect(second.body).toEqual({ items: ['a'] })
      },
    )
  })

  it('preserves SSRF prevention during record mode', async () => {
    const { mockEm, mockContainer } = makeLiveHarness()
    const instance = makeInstance()
    const recorded: WorkflowApiRecordedFixture[] = []

    await expect(
      withWorkflowApiMockContext(
        { mode: 'record', fixtures: recorded },
        () =>
          executeCallApi(
            mockEm,
            { endpoint: 'https://evil.example/api/steal', method: 'GET' },
            makeContext(instance),
            mockContainer,
          ),
      ),
    ).rejects.toThrow(/SSRF Prevention/)

    expect(mockFetch).not.toHaveBeenCalled()
    expect(recorded).toHaveLength(0)
  })

  it('redacts sensitive headers and query parameters directly via helper functions', () => {
    const redactedHeaders = redactWorkflowApiHeaders({
      Authorization: 'Bearer secret-jwt',
      Cookie: 'sid=123',
      'X-Api-Key': 'key-abc',
      'X-Custom-Secret': 'shh',
      'Content-Type': 'application/json',
    })
    expect(redactedHeaders).toEqual({
      Authorization: WORKFLOW_API_MOCK_REDACTED_VALUE,
      Cookie: WORKFLOW_API_MOCK_REDACTED_VALUE,
      'X-Api-Key': WORKFLOW_API_MOCK_REDACTED_VALUE,
      'X-Custom-Secret': WORKFLOW_API_MOCK_REDACTED_VALUE,
      'Content-Type': 'application/json',
    })

    const redactedUrl = redactWorkflowApiUrl(
      'https://user:pass@app.example.com/api/orders?access_token=abc&page=2&sig=xyz',
    )
    expect(redactedUrl).toBe(
      `https://app.example.com/api/orders?access_token=${WORKFLOW_API_MOCK_REDACTED_VALUE}&page=2&sig=${WORKFLOW_API_MOCK_REDACTED_VALUE}`,
    )
  })
})

describe('default production and dry-run safety guarantees', () => {
  it('keeps dry-run refusal unchanged when no mock context is active', async () => {
    const { em, logged } = makeDryRunEm()
    const dryRunInstance = makeInstance({ isDryRun: true })
    const activity: ActivityDefinition = {
      activityId: 'a-call',
      activityType: 'CALL_API',
      config: { endpoint: '/api/sales/orders', method: 'GET' },
    }

    const result = await executeActivity(
      em,
      makeForbiddenContainer(),
      activity,
      makeContext(dryRunInstance),
    )

    expect(result.success).toBe(false)
    expect(result.dryRunRefused).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(logged.map((event) => event.eventType)).toContain(DRY_RUN_EVENT_TYPES.activityRefused)
  })

  it('refuses CALL_API in dry-run even if a record context is active (never makes live network calls)', async () => {
    const { em, logged } = makeDryRunEm()
    const dryRunInstance = makeInstance({ isDryRun: true })
    const recorded: WorkflowApiRecordedFixture[] = []

    const result = await withWorkflowApiMockContext(
      { mode: 'record', fixtures: recorded },
      () =>
        executeActivity(
          em,
          makeForbiddenContainer(),
          {
            activityId: 'a-call',
            activityType: 'CALL_API',
            config: { endpoint: '/api/sales/orders', method: 'GET' },
          },
          makeContext(dryRunInstance),
        ),
    )

    expect(result.success).toBe(false)
    expect(result.dryRunRefused).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(recorded).toHaveLength(0)
    expect(logged.map((event) => event.eventType)).toContain(DRY_RUN_EVENT_TYPES.activityRefused)
  })

  it('executes mocked CALL_API inside a dry run and never falls through to live on miss', async () => {
    const { em, logged } = makeDryRunEm()
    const dryRunInstance = makeInstance({ isDryRun: true })

    const mockedResult = await withWorkflowApiMockContext(
      {
        mode: 'mock',
        onMiss: 'live',
        mocks: [
          {
            method: 'GET',
            url: '/api/sales/orders/ord-42',
            status: 200,
            body: { id: 'ord-42', simulatedCheck: true },
          },
        ],
      },
      () =>
        executeActivity(
          em,
          makeForbiddenContainer(),
          {
            activityId: 'a-call',
            activityType: 'CALL_API',
            config: { endpoint: '/api/sales/orders/{{context.orderId}}', method: 'GET' },
          },
          makeContext(dryRunInstance),
        ),
    )

    expect(mockedResult.success).toBe(true)
    expect(mockedResult.output.body).toEqual({ id: 'ord-42', simulatedCheck: true })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(logged.map((event) => event.eventType)).toContain(DRY_RUN_EVENT_TYPES.activitySimulated)

    // Even with onMiss: 'live', dry-run MUST refuse live fallthrough and fail with mock miss
    const missResult = await withWorkflowApiMockContext(
      { mode: 'mock', onMiss: 'live', mocks: [] },
      () =>
        executeActivity(
          em,
          makeForbiddenContainer(),
          {
            activityId: 'a-call-miss',
            activityType: 'CALL_API',
            config: { endpoint: '/api/sales/orders', method: 'GET' },
          },
          makeContext(dryRunInstance),
        ),
    )

    expect(missResult.success).toBe(false)
    expect(missResult.error).toContain('No CALL_API mock matched')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('keeps normal live production execution unchanged when no mock context is active', async () => {
    const { mockEm, mockContainer } = makeLiveHarness()
    const instance = makeInstance({ isDryRun: false })

    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ live: true }),
    } as unknown as Response)

    const result = await executeCallApi(
      mockEm,
      { endpoint: '/api/sales/orders', method: 'GET' },
      makeContext(instance),
      mockContainer,
    )

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(result.body).toEqual({ live: true })
  })
})

describe('Zod schema validation & client bundle safety', () => {
  it('validates mock rule schemas strictly', () => {
    expect(
      workflowApiMockRuleSchema.safeParse({
        method: 'GET',
        url: '/api/sales/orders',
        status: 200,
        body: { items: [] },
      }).success,
    ).toBe(true)

    expect(
      workflowApiMockRuleSchema.safeParse({
        method: 'POST',
        urlPrefix: '/api/sales/',
        error: 'Simulated failure',
      }).success,
    ).toBe(true)

    // Missing URL matcher
    expect(
      workflowApiMockRuleSchema.safeParse({ method: 'GET', status: 200 }).success,
    ).toBe(false)

    // Missing response and error
    expect(
      workflowApiMockRuleSchema.safeParse({ method: 'GET', url: '/api/x' }).success,
    ).toBe(false)

    // Both response and error
    expect(
      workflowApiMockRuleSchema.safeParse({
        method: 'GET',
        url: '/api/x',
        status: 200,
        error: 'conflict',
      }).success,
    ).toBe(false)

    // Unknown fields rejected (.strict())
    expect(
      workflowApiMockRuleSchema.safeParse({
        method: 'GET',
        url: '/api/x',
        status: 200,
        unknownKey: 'rejected',
      }).success,
    ).toBe(false)

    // Too many wildcards in urlPattern
    expect(
      workflowApiMockRuleSchema.safeParse({
        method: 'GET',
        urlPattern: '/api/' + '*'.repeat(17),
        status: 200,
      }).success,
    ).toBe(false)

    // Array cap
    const tooMany = Array.from({ length: 51 }, (_, i) => ({
      url: `/api/items/${i}`,
      status: 200,
    }))
    expect(workflowApiMocksInputSchema.safeParse(tooMany).success).toBe(false)
  })

  it('handles literal, single-wildcard, **-only, and mixed */** glob patterns accurately', () => {
    const cases: Array<{ pattern: string; url: string; expected: boolean }> = [
      // Pure literal fast path (0 wildcards)
      { pattern: '/api/orders/42', url: '/api/orders/42', expected: true },
      { pattern: '/api/orders/42', url: '/api/orders/43', expected: false },
      { pattern: '/api/orders/42', url: '/api/orders/420', expected: false },
      // Single ** fast path
      { pattern: '**', url: '/api/anything/here', expected: true },
      { pattern: '/api/**', url: '/api/a/b/c', expected: true },
      { pattern: '/api/**/end', url: '/api/a/b/end', expected: true },
      { pattern: '/api/**/end', url: '/api//end', expected: true },
      { pattern: '/api/a/**/a', url: '/api/a/', expected: false },
      { pattern: '/api/a/**/a', url: '/api/a//a', expected: true },
      // Single * fast path (no slash crossing)
      { pattern: '/api/*/items', url: '/api/v1/items', expected: true },
      { pattern: '/api/*/items', url: '/api//items', expected: true },
      { pattern: '/api/*/items', url: '/api/v1/v2/items', expected: false },
      { pattern: '/api/*/items/list', url: '/api/v1/items/list', expected: true },
      { pattern: '/api/*/items/list', url: '/api/v1/v2/items/list', expected: false },
      // **-only multi-wildcard linear fast path
      { pattern: '/api/**/orders/**/items', url: '/api/v1/a/orders/b/c/items', expected: true },
      { pattern: '/api/**/orders/**/items', url: '/api/v1/items/orders/x', expected: false },
      // Mixed * and ** DP path
      { pattern: '/api/*/orders/*/items/**', url: '/api/v1/orders/42/items/99/details', expected: true },
      { pattern: '/api/*/orders/*/items/**', url: '/api/v1/v2/orders/42/items/99', expected: false },
      { pattern: '/api/**/items/*/end', url: '/api/a/items/b/items/c/end', expected: true },
      { pattern: '/api/**/items/*/end', url: '/api/a/items/b/c/end', expected: false },
      { pattern: '/api/*/*', url: '/api/a/', expected: true },
      { pattern: '/api/*/*', url: '/api//', expected: true },
      { pattern: '/api/*/*', url: '/api/a/b/c', expected: false },
      // Impossibility exit when middle literal is absent
      { pattern: '/api/*/missing/*/end', url: '/api/v1/other/v2/end', expected: false },
    ]

    for (const testCase of cases) {
      const outcome = withWorkflowApiMockContext(
        {
          mode: 'mock',
          onMiss: 'live',
          mocks: [{ method: 'GET', urlPattern: testCase.pattern, status: 200, body: { ok: true } }],
        },
        () =>
          resolveActiveWorkflowApiMockCall({
            method: 'GET',
            url: `http://localhost:3000${testCase.url}`,
          }),
      )
      expect(outcome.kind === 'mocked').toBe(testCase.expected)
    }
  })

  it('rejects oversized resolved URLs fail-closed before matching without leaking query or credentials', () => {
    const oversizedUrl = `http://user:supersecret@localhost:3000/api/items/${'a'.repeat(
      WORKFLOW_API_MOCK_MAX_URL_LENGTH + 500,
    )}?token=secret123`

    let caught: unknown
    try {
      withWorkflowApiMockContext(
        {
          mode: 'mock',
          onMiss: 'live',
          mocks: [{ method: 'GET', urlPattern: '/api/**', status: 200, body: { ok: true } }],
        },
        () =>
          resolveActiveWorkflowApiMockCall({
            method: 'GET',
            url: oversizedUrl,
          }),
      )
    } catch (error) {
      caught = error
    }

    expect(isWorkflowApiMockError(caught)).toBe(true)
    const err = caught as WorkflowApiMockError
    expect(err.code).toBe('workflow_api_mock_error')
    expect(err.activityRefused).toBe(true)
    expect(err.url).not.toContain('supersecret')
    expect(err.url).not.toContain('secret123')
    expect(err.url.length).toBeLessThanOrEqual(220)

    // Also catches URLs whose redacted form expands past the length cap.
    const expandedQuery = Array.from({ length: 450 }, () => 'token=a').join('&')
    const urlExpandingOnRedaction = `http://localhost:3000/api/items?${expandedQuery}`
    expect(urlExpandingOnRedaction.length).toBeLessThan(WORKFLOW_API_MOCK_MAX_URL_LENGTH)
    expect(() =>
      withWorkflowApiMockContext(
        {
          mode: 'mock',
          onMiss: 'live',
          mocks: [{ method: 'GET', urlPattern: '/api/**', status: 200, body: { ok: true } }],
        },
        () =>
          resolveActiveWorkflowApiMockCall({
            method: 'GET',
            url: urlExpandingOnRedaction,
          }),
      ),
    ).toThrow(WorkflowApiMockError)
  })

  it('rejects programmatic urlPattern values exceeding the maximum length', () => {
    expect(() =>
      createWorkflowApiMockSession({
        mode: 'mock',
        mocks: [
          {
            method: 'GET',
            urlPattern: '/api/' + 'a'.repeat(WORKFLOW_API_MOCK_MAX_PATTERN_LENGTH),
            status: 200,
          },
        ],
      }),
    ).toThrow(/at most/)
  })

  it('enforces an aggregate matching-work budget across adversarial wildcard rules without blocking', () => {
    // Craft 50 worst-case multi-wildcard rules whose prefix/suffix and literals all match
    // a near-cap URL, forcing repeated DP passes until the aggregate budget trips.
    const adversarialPattern = '/api/' + '*a'.repeat(15) + '*z'
    const adversarialUrl = `http://localhost:3000/api/${'a'.repeat(3500)}/z`
    const rules = Array.from({ length: WORKFLOW_API_MOCK_MAX_RULES }, (_, i) => ({
      id: `adv-${i}`,
      method: 'GET',
      urlPattern: adversarialPattern,
      status: 200,
      body: { idx: i },
    }))

    const startedAt = Date.now()
    let caught: unknown
    try {
      withWorkflowApiMockContext(
        { mode: 'mock', onMiss: 'live', mocks: rules },
        () =>
          resolveActiveWorkflowApiMockCall({
            method: 'GET',
            url: adversarialUrl,
          }),
      )
    } catch (error) {
      caught = error
    }
    const elapsedMs = Date.now() - startedAt

    expect(isWorkflowApiMockError(caught)).toBe(true)
    const err = caught as WorkflowApiMockError
    expect(err.code).toBe('workflow_api_mock_error')
    expect(err.activityRefused).toBe(true)
    expect(err.message).toContain(String(WORKFLOW_API_MOCK_MAX_MATCH_WORK))
    expect(elapsedMs).toBeLessThan(250)
  })

  it('exits quickly without hitting the budget when 50 distinct literal/prefix rules miss a long URL', () => {
    const longUrl = `http://localhost:3000/api/sales/orders/${'x'.repeat(3500)}`
    const rules = Array.from({ length: WORKFLOW_API_MOCK_MAX_RULES }, (_, i) => ({
      id: `miss-${i}`,
      method: 'GET',
      urlPattern: `/api/catalog/item-${i}/*/details`,
      status: 200,
    }))

    const decision = withWorkflowApiMockContext(
      { mode: 'mock', onMiss: 'live', mocks: rules },
      () =>
        resolveActiveWorkflowApiMockCall({
          method: 'GET',
          url: longUrl,
        }),
    )
    expect(decision.kind).toBe('live')
  })

  it('keeps browser-reachable modules free of node:async_hooks value imports', () => {
    const schemasSource = readFileSync(join(__dirname, '..', 'api-mock-schemas.ts'), 'utf8')
    const indexSource = readFileSync(join(__dirname, '..', '..', 'index.ts'), 'utf8')
    const importLines = (src: string) =>
      src.match(/^(?:import|export)\b[\s\S]*?from\s+['"][^'"]+['"]/gm) ?? []

    expect(importLines(schemasSource).some((stmt) => /node:async_hooks/.test(stmt))).toBe(false)
    expect(importLines(indexSource).some((stmt) => /node:async_hooks/.test(stmt))).toBe(false)
    expect(
      importLines(indexSource).some(
        (stmt) => /api-mock-context/.test(stmt) && !/^(?:import|export)\s+type\b/.test(stmt),
      ),
    ).toBe(false)
  })
})

expect.extend({
  toSatisfy(received: unknown, predicate: (value: unknown) => boolean) {
    const pass = predicate(received)
    return {
      pass,
      message: () =>
        `expected ${String(received)} ${pass ? 'not ' : ''}to satisfy predicate`,
    }
  },
})

declare module 'expect' {
  interface AsymmetricMatchers {
    toSatisfy(predicate: (value: unknown) => boolean): void
  }
  interface Matchers<R> {
    toSatisfy(predicate: (value: unknown) => boolean): R
  }
}
