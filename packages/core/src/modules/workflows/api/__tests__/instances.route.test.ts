/**
 * Workflow Instances API Tests
 *
 * Tests all operations for workflow instances API
 */

import { NextRequest } from 'next/server'
import { asFunction, asValue, createContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { bindRequestScopeContainer, runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { GET as listInstances, POST as startInstance } from '../instances/route'
import { GET as getInstance } from '../instances/[id]/route'
import { POST as cancelInstance } from '../instances/[id]/cancel/route'
import { POST as retryInstance } from '../instances/[id]/retry/route'
import { GET as getInstanceEvents } from '../instances/[id]/events/route'
import { WorkflowInstance, WorkflowDefinition, WorkflowEvent } from '../../data/entities'
import * as workflowExecutor from '../../lib/workflow-executor'
import { interpolateVariables } from '../../lib/activity-executor'
import { resolveTaskAssignment } from '../../lib/task-resolution'
import {
  expectListHandlerOmitsOrganizationForWildcardScope,
  expectListHandlerScopesToFilterIds,
} from './helpers/orgScopeAssertions'

function flushBackgroundWorkflowExecution(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

// Mock dependencies
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => {
  const { createFallbackTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
  const loadModuleDictionary = (locale: string) => jest.requireActual(`../../i18n/${locale}.json`)
  const resolveFor = (locale: string) => {
    const dict = loadModuleDictionary(locale)
    return { locale, dict, t: createFallbackTranslator(dict), translate: createFallbackTranslator(dict) }
  }
  return {
    resolveTranslations: jest.fn(async () => resolveFor('en')),
    __resolveFor: resolveFor,
  }
})

jest.mock('../../lib/workflow-executor', () => {
  const startWorkflow = jest.fn()
  return {
  startWorkflow,
  startOrReuseWorkflow: jest.fn(async (...args: unknown[]) => ({ instance: await startWorkflow(...args), created: true })),
  executeWorkflow: jest.fn(),
  completeWorkflow: jest.fn(),
  WorkflowExecutionError: class WorkflowExecutionError extends Error {
    constructor(message: string, public code: string, public details?: any) {
      super(message)
      this.name = 'WorkflowExecutionError'
    }
  },
  }
})

describe('Workflow Instances API', () => {
  let mockContainer: any
  let mockEm: any
  let mockAuthContext: any
  let mockRbacService: any

  const testTenantId = 'test-tenant-id'
  const testOrgId = 'test-org-id'
  const testUserId = 'test-user-id'
  const testInstanceId = '12222222-2222-4222-8222-222222222220'
  const testDefinitionId = 'test-definition-id'

  beforeEach(() => {
    // Setup mocks
    mockAuthContext = {
      tenantId: testTenantId,
      organizationId: testOrgId,
      userId: testUserId,
    }

    mockRbacService = {
      userHasAllFeatures: jest.fn().mockResolvedValue(true),
    }

    mockEm = {
      findOne: jest.fn(),
      find: jest.fn(),
      findAndCount: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      nativeUpdate: jest.fn().mockResolvedValue(1),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn(),
      refresh: jest.fn(),
      transactional: jest.fn(async (work: (trx: unknown) => Promise<unknown>) => work(mockEm)),
    }

    mockContainer = {
      dispose: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn((name: string) => {
        if (name === 'workflowExecutor') return workflowExecutor
        if (name === 'em') return mockEm
        if (name === 'authContext') return mockAuthContext
        if (name === 'rbacService') return mockRbacService
        return null
      }),
    }

    const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
    createRequestContainer.mockResolvedValue(mockContainer)

    const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
    getAuthFromRequest.mockResolvedValue({
      sub: testUserId,
      tenantId: testTenantId,
      orgId: testOrgId,
    })

    const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
    resolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: testOrgId,
    })

    jest.clearAllMocks()
  })

  afterEach(async () => {
    await flushBackgroundWorkflowExecution()
  })

  // ============================================================================
  // GET /api/workflows/instances - List Instances
  // ============================================================================

  describe('GET /api/workflows/instances', () => {
    test('should list workflow instances with default pagination', async () => {
      const mockInstances = [
        {
          id: testInstanceId,
          workflowId: 'checkout',
          version: 1,
          status: 'RUNNING',
          currentStepId: 'payment',
          context: { cartId: '123' },
          tenantId: testTenantId,
          organizationId: testOrgId,
        },
      ]

      mockEm.findAndCount.mockResolvedValue([mockInstances, 1])

      const request = new NextRequest('http://localhost/api/workflows/instances')
      const response = await listInstances(request)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.data).toEqual(mockInstances)
      expect(data.pagination).toEqual({
        total: 1,
        limit: 50,
        offset: 0,
        hasMore: false,
      })
      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }),
        expect.any(Object)
      )
    })

    test('should filter instances by workflowId', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?workflowId=checkout')
      await listInstances(request)

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          workflowId: 'checkout',
        }),
        expect.any(Object)
      )
    })

    test('orders by createdAt with an id tiebreak so tied rows page deterministically', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      await listInstances(new NextRequest('http://localhost/api/workflows/instances?limit=2&offset=2'))

      expect(mockEm.findAndCount.mock.calls[0][2]).toEqual({
        orderBy: { createdAt: 'DESC', id: 'DESC' },
        limit: 2,
        offset: 2,
      })
    })

    // Dry-run isolation (spec section 8.2): simulations are excluded from the
    // run list — and from anything counting off it — unless asked for by name.
    test('excludes dry runs from the list by default', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      await listInstances(new NextRequest('http://localhost/api/workflows/instances'))

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({ isDryRun: false }),
        expect.any(Object)
      )
    })

    test('returns dry runs only when dryRun=true is asked for explicitly', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      await listInstances(new NextRequest('http://localhost/api/workflows/instances?dryRun=true'))

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({ isDryRun: true }),
        expect.any(Object)
      )
    })

    test('filters by a started-at date range, widening the calendar day to cover it', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest(
        'http://localhost/api/workflows/instances?startedFrom=2026-07-01&startedTo=2026-07-29'
      )
      await listInstances(request)

      const where = mockEm.findAndCount.mock.calls[0][1]
      expect(where.startedAt.$gte.toISOString()).toBe('2026-07-01T00:00:00.000Z')
      expect(where.startedAt.$lte.toISOString()).toBe('2026-07-29T23:59:59.999Z')
    })

    test('rejects an unparseable date bound with a 400 instead of querying on an Invalid Date', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?startedFrom=garbage')
      const response = await listInstances(request)

      expect(response.status).toBe(400)
      expect(mockEm.findAndCount).not.toHaveBeenCalled()
    })

    test('rejects an inverted date range', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest(
        'http://localhost/api/workflows/instances?startedFrom=2026-07-29&startedTo=2026-07-01'
      )
      const response = await listInstances(request)

      expect(response.status).toBe(400)
      expect(mockEm.findAndCount).not.toHaveBeenCalled()
    })

    test('adds no startedAt predicate when no date bound is given', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      await listInstances(new NextRequest('http://localhost/api/workflows/instances'))

      expect(mockEm.findAndCount.mock.calls[0][1].startedAt).toBeUndefined()
    })

    test('should filter instances by status', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?status=RUNNING')
      await listInstances(request)

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          status: 'RUNNING',
        }),
        expect.any(Object)
      )
    })

    test('filters by the run VERDICT, independently of status', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?outcome=partial_failure')
      await listInstances(request)

      const where = mockEm.findAndCount.mock.calls[0][1]
      expect(where.outcome).toBe('partial_failure')
      // The two answer different questions; narrowing one must not narrow the other.
      expect(where.status).toBeUndefined()
    })

    test('accepts several outcomes, comma-separated', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest(
        'http://localhost/api/workflows/instances?outcome=partial_failure,failure'
      )
      await listInstances(request)

      expect(mockEm.findAndCount.mock.calls[0][1].outcome).toEqual({
        $in: ['partial_failure', 'failure'],
      })
    })

    test('rejects an unknown outcome with a 400 instead of a predicate that matches everything', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?outcome=COMPLETED')
      const response = await listInstances(request)

      expect(response.status).toBe(400)
      expect(mockEm.findAndCount).not.toHaveBeenCalled()
    })

    test('should filter instances by correlationKey', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?correlationKey=order-123')
      await listInstances(request)

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          correlationKey: 'order-123',
        }),
        expect.any(Object)
      )
    })

    test('should filter instances by entityType and entityId', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?entityType=order&entityId=order-123')
      await listInstances(request)

      // One JSONB containment predicate for the whole subject, so the
      // metadata GIN (jsonb_path_ops) index answers it in a single probe.
      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          $and: expect.arrayContaining([
            { metadata: { $contains: { entityType: 'order', entityId: 'order-123' } } },
          ]),
        }),
        expect.any(Object)
      )
    })

    test('filters by entityId alone with a containment predicate', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      await listInstances(new NextRequest('http://localhost/api/workflows/instances?entityId=order-123'))

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          $and: expect.arrayContaining([{ metadata: { $contains: { entityId: 'order-123' } } }]),
        }),
        expect.any(Object)
      )
    })

    test('filters instances by businessKey', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      await listInstances(new NextRequest('http://localhost/api/workflows/instances?businessKey=order%3A42'))

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({ businessKey: 'order:42' }),
        expect.any(Object)
      )
    })

    test('should filter direct children by parentInstanceId', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?parentInstanceId=parent-1')
      await listInstances(request)

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          $and: expect.arrayContaining([
            { metadata: { $contains: { labels: { parentInstanceId: 'parent-1' } } } },
          ]),
        }),
        expect.any(Object)
      )
    })

    test('should filter top-level instances when hasParent=false', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?hasParent=false')
      await listInstances(request)

      const [, where] = mockEm.findAndCount.mock.calls[0]
      expect(Array.isArray(where.$and)).toBe(true)
      // The top-level predicate is a JSON-path IS NULL on
      // metadata.labels.parentInstanceId, expressed via a MikroORM raw()
      // fragment. raw() stores the condition under a Symbol key whose value is
      // null (→ IS NULL), so reflect over own symbols, not string keys.
      const jsonPathCondition = where.$and.find((cond: Record<string | symbol, unknown>) => {
        const symbols = Object.getOwnPropertySymbols(cond)
        return symbols.some(
          (sym) => String(sym).includes('parentInstanceId') && cond[sym] === null
        )
      })
      expect(jsonPathCondition).toBeDefined()
    })

    test('parentInstanceId takes precedence over hasParent', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest('http://localhost/api/workflows/instances?parentInstanceId=parent-1&hasParent=false')
      await listInstances(request)

      const [, where] = mockEm.findAndCount.mock.calls[0]
      expect(where.$and).toEqual(
        expect.arrayContaining([
          { metadata: { $contains: { labels: { parentInstanceId: 'parent-1' } } } },
        ])
      )
      // No raw JSON-path null condition should be added when parentInstanceId wins.
      const nullCondition = where.$and.find((cond: Record<string | symbol, unknown>) =>
        Object.getOwnPropertySymbols(cond).some((sym) => String(sym).includes('parentInstanceId'))
      )
      expect(nullCondition).toBeUndefined()
    })

    test('should support custom pagination', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 100])

      const request = new NextRequest('http://localhost/api/workflows/instances?limit=10&offset=20')
      const response = await listInstances(request)
      const data = await response.json()

      expect(data.pagination).toEqual({
        total: 100,
        limit: 10,
        offset: 20,
        hasMore: true,
      })
    })

    test('should return 401 when not authenticated', async () => {
      const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
      getAuthFromRequest.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/instances')
      const response = await listInstances(request)

      expect(response.status).toBe(401)
    })

    test('should handle database errors', async () => {
      mockEm.findAndCount.mockRejectedValue(new Error('Database error'))

      const request = new NextRequest('http://localhost/api/workflows/instances')
      const response = await listInstances(request)

      expect(response.status).toBe(500)
    })

    test('should scope across all permitted orgs when filterIds has multiple entries', async () => {
      const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
      await expectListHandlerScopesToFilterIds({
        Entity: WorkflowInstance,
        findAndCount: mockEm.findAndCount,
        resolveScope: resolveOrganizationScopeForRequest,
        runHandler: () => listInstances(new NextRequest('http://localhost/api/workflows/instances')),
        tenantId: testTenantId,
      })
    })

    test('should omit organization filter when scope resolves to wildcard (filterIds null)', async () => {
      const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
      await expectListHandlerOmitsOrganizationForWildcardScope({
        Entity: WorkflowInstance,
        findAndCount: mockEm.findAndCount,
        resolveScope: resolveOrganizationScopeForRequest,
        runHandler: () => listInstances(new NextRequest('http://localhost/api/workflows/instances')),
        tenantId: testTenantId,
      })
    })
  })

  // ============================================================================
  // POST /api/workflows/instances - Start Instance
  // ============================================================================

  describe('POST /api/workflows/instances', () => {
    const mockInstance = {
      id: testInstanceId,
      workflowId: 'checkout',
      version: 1,
      status: 'RUNNING',
      currentStepId: 'start',
      context: { cartId: '123' },
      tenantId: testTenantId,
      organizationId: testOrgId,
    }

    const mockExecutionResult = {
      status: 'RUNNING',
      currentStep: 'payment',
      context: { cartId: '123' },
      events: [],
      executionTime: 100,
    }

    test.each(['success', 'error'])('keeps background scope alive after HTTP completion until workflow %s', async (outcome) => {
      const requestDisposed = jest.fn()
      const backgroundDisposed = jest.fn()
      const backgroundEm = { ...mockEm }
      let releaseExecution!: () => void
      const executionGate = new Promise<void>((resolve) => { releaseExecution = resolve })
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => { markStarted = resolve })
      const callers = [mockEm, backgroundEm].map((em, index) => {
        const caller = createContainer()
        caller.register({
          em: asValue(em),
          workflowExecutor: asValue(workflowExecutor),
          rbacService: asValue(mockRbacService),
          resource: asFunction(() => ({})).scoped().disposer(index === 0 ? requestDisposed : backgroundDisposed),
        })
        caller.resolve('resource')
        return caller
      })
      let nextCaller = 0
      jest.mocked(createRequestContainer).mockImplementation(async () => {
        const caller = callers[nextCaller++]
        bindRequestScopeContainer(caller)
        return caller
      })
      jest.mocked(workflowExecutor.startWorkflow).mockResolvedValue(mockInstance as never)
      jest.mocked(workflowExecutor.executeWorkflow).mockImplementation(async (em, caller) => {
        expect(em).toBe(backgroundEm)
        expect(caller).toBe(callers[1])
        markStarted()
        await executionGate
        expect(backgroundDisposed).not.toHaveBeenCalled()
        if (outcome === 'error') throw new Error('[internal] Background workflow test failure')
        return mockExecutionResult as never
      })
      try {
        const response = await runInOwnedRequestScope(() => startInstance(new NextRequest('http://localhost/api/workflows/instances', {
          method: 'POST',
          body: JSON.stringify({ workflowId: 'checkout' }),
        })))
        expect(response.status).toBe(201)
        await response.text()
        await started
        await flushBackgroundWorkflowExecution()
        expect(requestDisposed).toHaveBeenCalledTimes(1)
        expect(backgroundDisposed).not.toHaveBeenCalled()
        releaseExecution()
        await flushBackgroundWorkflowExecution()
        expect(backgroundDisposed).toHaveBeenCalledTimes(1)
        expect(requestDisposed).toHaveBeenCalledTimes(1)
      } finally {
        releaseExecution()
        await flushBackgroundWorkflowExecution()
        await Promise.all(callers.map((caller) => caller.dispose()))
      }
    })

    test('should start workflow successfully', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
          initialContext: { cartId: '123' },
        }),
      })

      const response = await startInstance(request)
      const data = await response.json()

      expect(response.status).toBe(201)
      expect(data.data.instance).toEqual(mockInstance)
      expect(data.data.execution).toEqual({
        status: mockInstance.status,
        currentStep: mockInstance.currentStepId,
        message: 'Workflow execution started',
      })
      expect(data.message).toBe('Workflow started successfully')
      expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          workflowId: 'checkout',
          initialContext: { cartId: '123' },
          tenantId: testTenantId,
          organizationId: testOrgId,
        }),
        mockContainer,
      )
    })

    test('passes businessKey and reusePolicy through and reports created: true on a new instance', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout', businessKey: ' order:42 ', reusePolicy: 'allow_duplicate' }),
      }))
      const data = await response.json()

      expect(response.status).toBe(201)
      expect(data.data.created).toBe(true)
      expect(workflowExecutor.startOrReuseWorkflow).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ businessKey: 'order:42', reusePolicy: 'allow_duplicate' }),
        mockContainer,
      )
      await flushBackgroundWorkflowExecution()
      expect(workflowExecutor.executeWorkflow).toHaveBeenCalledTimes(1)
    })

    test('returns the instance already holding the business key with 200 and never executes it again', async () => {
      (workflowExecutor.startOrReuseWorkflow as jest.Mock).mockResolvedValueOnce({ instance: mockInstance, created: false })

      const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout', businessKey: 'order:42' }),
      }))
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.data.created).toBe(false)
      expect(data.data.instance).toEqual(mockInstance)
      await flushBackgroundWorkflowExecution()
      expect(workflowExecutor.executeWorkflow).not.toHaveBeenCalled()
    })

    test('rejects an invalid reusePolicy and an over-long businessKey with 400', async () => {
      const badPolicy = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout', businessKey: 'order:42', reusePolicy: 'sometimes' }),
      }))
      const tooLong = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout', businessKey: 'x'.repeat(256) }),
      }))

      expect(badPolicy.status).toBe(400)
      expect(tooLong.status).toBe(400)
      expect(workflowExecutor.startOrReuseWorkflow).not.toHaveBeenCalled()
    })

    test('maps an engine-rejected business key (dry run) to 400', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockRejectedValue(
        new workflowExecutor.WorkflowExecutionError('A dry run cannot carry a business key', 'INVALID_BUSINESS_KEY', { reason: 'dryRun' })
      )

      const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout', businessKey: 'order:42', dryRun: true }),
      }))

      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe('A dry run cannot carry a business key')
    })

    describe('business-key messages follow the request locale', () => {
      const i18nServer = jest.requireMock('@open-mercato/shared/lib/i18n/server') as {
        resolveTranslations: jest.Mock
        __resolveFor: (locale: string) => unknown
      }
      const plDictionary = jest.requireActual('../../i18n/pl.json') as Record<string, string>

      beforeEach(() => {
        i18nServer.resolveTranslations.mockImplementation(async () => i18nServer.__resolveFor('pl'))
      })

      afterEach(() => {
        i18nServer.resolveTranslations.mockImplementation(async () => i18nServer.__resolveFor('en'))
      })

      test('a reused instance reports its status in Polish', async () => {
        (workflowExecutor.startOrReuseWorkflow as jest.Mock).mockResolvedValueOnce({ instance: mockInstance, created: false })

        const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
          method: 'POST',
          body: JSON.stringify({ workflowId: 'checkout', businessKey: 'order:42' }),
        }))
        const data = await response.json()

        expect(response.status).toBe(200)
        expect(data.message).toBe(plDictionary['workflows.instances.businessKey.reused.message'])
        expect(data.data.execution.message).toBe(plDictionary['workflows.instances.businessKey.reused.execution'])
        expect(data.message).not.toBe('Workflow instance already exists for this business key')
      })

      test.each(['dryRun', 'empty', 'tooLong'] as const)(
        'an engine rejection (%s) is answered in Polish',
        async (reason) => {
          (workflowExecutor.startWorkflow as jest.Mock).mockRejectedValue(
            new workflowExecutor.WorkflowExecutionError('english engine text', 'INVALID_BUSINESS_KEY', { reason })
          )

          const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
            method: 'POST',
            body: JSON.stringify({ workflowId: 'checkout', businessKey: 'order:42', dryRun: true }),
          }))

          expect(response.status).toBe(400)
          expect((await response.json()).error).toBe(plDictionary[`workflows.instances.businessKey.errors.${reason}`])
        },
      )
    })

    test('a plain start is never a dry run — the flag is opt-in only', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout' }),
      }))

      expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ isDryRun: false }),
        mockContainer,
      )
    })

    test('starts a dry run when the caller holds the test-run feature', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout', dryRun: true }),
      }))

      expect(response.status).toBe(201)
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        'test-user-id',
        ['workflows.definitions.test_run'],
        expect.any(Object)
      )
      expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ isDryRun: true }),
        mockContainer,
      )
    })

    test('refuses a dry run without the test-run feature, and starts nothing', async () => {
      mockRbacService.userHasAllFeatures.mockImplementation(async (_user: string, features: string[]) =>
        !features.includes('workflows.definitions.test_run')
      )

      const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout', dryRun: true }),
      }))

      expect(response.status).toBe(403)
      expect(workflowExecutor.startWorkflow).not.toHaveBeenCalled()
    })

    test('should inject initiatedBy from auth context', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
          initialContext: {},
        }),
      })

      await startInstance(request)

      expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          metadata: expect.objectContaining({
            initiatedBy: testUserId,
          }),
        }),
        mockContainer,
      )
      const startedOptions = (workflowExecutor.startWorkflow as jest.Mock).mock.calls[0][1]
      const instance = { ...mockInstance, metadata: startedOptions.metadata }
      const assignment = resolveTaskAssignment({
        assignedTo: '{{workflow.initiatedBy}}', assignedToRoles: ['reviewers'],
      }, (value) => interpolateVariables(value, { initiatedBy: 'spoofed-user' }, instance))
      expect(assignment).toMatchObject({ assignedTo: testUserId, assignedToRoles: ['reviewers'], fellBackToRoles: false })
    })

    test('should ignore client-supplied initiatedBy metadata', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
          initialContext: {},
          metadata: {
            entityType: 'order',
            entityId: 'order-123',
            initiatedBy: 'admin-user-id',
          },
        }),
      })

      await startInstance(request)
      await flushBackgroundWorkflowExecution()

      expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          metadata: expect.objectContaining({
            entityType: 'order',
            entityId: 'order-123',
            initiatedBy: testUserId,
          }),
        }),
        mockContainer,
      )
      expect(workflowExecutor.executeWorkflow).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        testInstanceId,
        { userId: testUserId }
      )
    })

    test('should strip reserved sub-workflow parent labels from client metadata while keeping custom labels (#13906)', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
          initialContext: { approved: true },
          metadata: {
            entityType: 'order',
            labels: {
              parentInstanceId: '00000000-0000-4000-8000-000000000010',
              parentStepId: 'approval',
              parentStepInstanceId: '00000000-0000-4000-8000-000000000011',
              customTag: 'keep-me',
            },
          },
        }),
      })

      const response = await startInstance(request)
      expect(response.status).toBe(201)

      const startedOptions = (workflowExecutor.startWorkflow as jest.Mock).mock.calls[0][1]
      expect(startedOptions.metadata).toEqual({
        entityType: 'order',
        labels: { customTag: 'keep-me' },
        initiatedBy: testUserId,
      })
    })

    test('should omit metadata.labels when client only sends reserved sub-workflow parent labels (#13906)', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
          initialContext: { approved: true },
          metadata: {
            labels: {
              parentInstanceId: '00000000-0000-4000-8000-000000000010',
              parentStepId: 'approval',
              parentStepInstanceId: '00000000-0000-4000-8000-000000000011',
            },
          },
        }),
      })

      const response = await startInstance(request)
      expect(response.status).toBe(201)

      const startedOptions = (workflowExecutor.startWorkflow as jest.Mock).mock.calls[0][1]
      expect(startedOptions.metadata).toEqual({
        initiatedBy: testUserId,
      })
      expect(startedOptions.metadata).not.toHaveProperty('labels')
    })

    test('should require create permission', async () => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(false)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
        }),
      })

      const response = await startInstance(request)

      expect(response.status).toBe(403)
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        testUserId,
        ['workflows.instances.create'],
        expect.any(Object)
      )
    })

    test('should validate input', async () => {
      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          // Missing workflowId
          initialContext: {},
        }),
      })

      const response = await startInstance(request)
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toBe('Validation failed')
      expect(data.details).toBeDefined()
    })

    test('uses the injected executor error type for a refused start', async () => {
      // The app container and route can be bundled separately.
      class InjectedExecutionError extends Error {
        readonly code = 'START_PRE_CONDITIONS_FAILED'
        readonly details = {
          workflowId: 'checkout',
          errors: [{ ruleId: 'check-stock', code: 'RULE_NOT_FOUND', message: 'Rule missing' }],
          validatedRules: [],
          internal: 'not public',
        }
      }
      const error = new InjectedExecutionError('Cannot start workflow')
      mockContainer.resolve.mockReturnValueOnce({
        WorkflowExecutionError: InjectedExecutionError,
        startOrReuseWorkflow: jest.fn().mockRejectedValue(error),
      })

      const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout' }),
      }))

      expect(response.status).toBe(422)
      expect(await response.json()).toEqual({
        error: 'Cannot start workflow',
        code: 'START_PRE_CONDITIONS_FAILED',
        details: { workflowId: 'checkout', errors: error.details.errors, validatedRules: [] },
      })
    })

    test('does not expose errors merely sharing an executor error name and code', async () => {
      const error = Object.assign(new Error('Internal failure'), {
        name: 'WorkflowExecutionError',
        code: 'DEFINITION_NOT_FOUND',
      })
      jest.mocked(workflowExecutor.startOrReuseWorkflow).mockRejectedValueOnce(error)

      const response = await startInstance(new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({ workflowId: 'checkout' }),
      }))

      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'Failed to start workflow' })
    })

    test('should handle workflow definition not found', async () => {
      const error = new workflowExecutor.WorkflowExecutionError(
        'Workflow definition not found',
        'DEFINITION_NOT_FOUND'
      );
      (workflowExecutor.startWorkflow as jest.Mock).mockRejectedValue(error)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'nonexistent',
        }),
      })

      const response = await startInstance(request)

      expect(response.status).toBe(404)
    })

    test('should handle disabled workflow definition', async () => {
      const error = new workflowExecutor.WorkflowExecutionError(
        'Workflow definition is disabled',
        'DEFINITION_DISABLED'
      );
      (workflowExecutor.startWorkflow as jest.Mock).mockRejectedValue(error)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
        }),
      })

      const response = await startInstance(request)

      expect(response.status).toBe(400)
    })

    test('should handle invalid workflow definition', async () => {
      const error = new workflowExecutor.WorkflowExecutionError(
        'Workflow definition must have at least START and END steps',
        'INVALID_DEFINITION'
      );
      (workflowExecutor.startWorkflow as jest.Mock).mockRejectedValue(error)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
        }),
      })

      const response = await startInstance(request)

      expect(response.status).toBe(400)
    })

    test('should return 401 when not authenticated', async () => {
      const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
      getAuthFromRequest.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
        }),
      })

      const response = await startInstance(request)

      expect(response.status).toBe(401)
    })

    test('should handle generic errors', async () => {
      (workflowExecutor.startWorkflow as jest.Mock).mockRejectedValue(new Error('Database error'))

      const request = new NextRequest('http://localhost/api/workflows/instances', {
        method: 'POST',
        body: JSON.stringify({
          workflowId: 'checkout',
        }),
      })

      const response = await startInstance(request)

      expect(response.status).toBe(500)
    })
  })

  // ============================================================================
  // GET /api/workflows/instances/[id] - Get Instance
  // ============================================================================

  describe('GET /api/workflows/instances/[id]', () => {
    test('should get instance by id', async () => {
      const mockInstance = {
        id: testInstanceId,
        workflowId: 'checkout',
        status: 'RUNNING',
        tenantId: testTenantId,
        organizationId: testOrgId,
      }

      mockEm.findOne.mockResolvedValue(mockInstance)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}`)
      const response = await getInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.data).toEqual(mockInstance)
      expect(mockEm.findOne).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          id: testInstanceId,
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }), undefined
      )
    })

    test('should return 404 when instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}`)
      const response = await getInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(404)
    })

    test('should enforce tenant isolation', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}`)
      await getInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(mockEm.findOne).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }), undefined
      )
    })

    test('should return 401 when not authenticated', async () => {
      const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
      getAuthFromRequest.mockResolvedValue(null)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}`)
      const response = await getInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(401)
    })
  })

  // ============================================================================
  // POST /api/workflows/instances/[id]/cancel - Cancel Instance
  // ============================================================================

  describe('POST /api/workflows/instances/[id]/cancel', () => {
    test('should cancel running instance', async () => {
      const mockInstance = {
        id: testInstanceId,
        workflowId: 'checkout',
        status: 'RUNNING',
        tenantId: testTenantId,
        organizationId: testOrgId,
      }

      mockEm.findOne.mockResolvedValue(mockInstance);
      (workflowExecutor.completeWorkflow as jest.Mock).mockResolvedValue(undefined)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/cancel`, {
        method: 'POST',
      })
      const response = await cancelInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.message).toBe('Workflow cancelled successfully')
      expect(workflowExecutor.completeWorkflow).toHaveBeenCalledWith(mockEm, expect.any(Object), testInstanceId, 'CANCELLED')
      expect(mockEm.refresh).toHaveBeenCalledWith(mockInstance)
    })

    test('should cancel paused instance', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'PAUSED',
        tenantId: testTenantId,
        organizationId: testOrgId,
      }

      mockEm.findOne.mockResolvedValue(mockInstance);
      (workflowExecutor.completeWorkflow as jest.Mock).mockResolvedValue(undefined)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/cancel`, {
        method: 'POST',
      })
      const response = await cancelInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(200)
    })

    test('should require cancel permission', async () => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(false)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/cancel`, {
        method: 'POST',
      })
      const response = await cancelInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(403)
    })

    test('should return 404 when instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/cancel`, {
        method: 'POST',
      })
      const response = await cancelInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(404)
    })

    test('should reject cancelling completed workflow', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'COMPLETED',
        tenantId: testTenantId,
        organizationId: testOrgId,
      }

      mockEm.findOne.mockResolvedValue(mockInstance)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/cancel`, {
        method: 'POST',
      })
      const response = await cancelInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toContain('Cannot cancel workflow in COMPLETED status')
    })

    test('should return the current status when completion wins the cancellation race', async () => {
      mockEm.findOne.mockResolvedValue({
        id: testInstanceId,
        status: 'RUNNING',
        tenantId: testTenantId,
        organizationId: testOrgId,
      })
      jest.mocked(workflowExecutor.completeWorkflow).mockRejectedValueOnce(
        new workflowExecutor.WorkflowExecutionError(
          '[internal] Workflow is no longer cancellable',
          'INVALID_INSTANCE_STATUS',
          { instanceId: testInstanceId, status: 'COMPLETED' },
        ),
      )

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/cancel`, {
        method: 'POST',
      })
      const response = await cancelInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: 'Cannot cancel workflow in COMPLETED status. Only RUNNING, PAUSED, WAITING_FOR_ACTIVITIES or FORKED workflows can be cancelled.',
      })
      expect(mockEm.refresh).not.toHaveBeenCalled()
    })

    test('should reject cancelling failed workflow', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'FAILED',
        tenantId: testTenantId,
        organizationId: testOrgId,
      }

      mockEm.findOne.mockResolvedValue(mockInstance)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/cancel`, {
        method: 'POST',
      })
      const response = await cancelInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(400)
    })
  })

  // ============================================================================
  // POST /api/workflows/instances/[id]/retry - Retry Instance
  // ============================================================================

  describe('POST /api/workflows/instances/[id]/retry', () => {
    test('should retry failed instance', async () => {
      const mockInstance = {
        id: testInstanceId,
        workflowId: 'checkout',
        status: 'FAILED',
        retryCount: 0,
        tenantId: testTenantId,
        organizationId: testOrgId,
        errorMessage: 'Test error',
        definitionId: 'def-1',
        version: 1,
        currentStepId: 'payment',
        context: {},
        startedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }

      const mockExecutionResult = {
        status: 'RUNNING',
        currentStep: 'payment',
        context: {},
        events: [],
        executionTime: 100,
      }

      mockEm.findOne.mockResolvedValue(mockInstance);
      (workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue(mockExecutionResult)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.message).toBe('Workflow retry initiated successfully')
      expect(mockInstance.status).toBe('RUNNING')
      expect(mockInstance.retryCount).toBe(1)
      expect(mockInstance.errorMessage).toBeNull()
      expect(mockEm.flush).toHaveBeenCalled()
      expect(workflowExecutor.executeWorkflow).toHaveBeenCalledWith(mockEm, mockContainer, testInstanceId, { userId: testUserId })
    })

    test('should require retry permission', async () => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(false)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(403)
    })

    test('should return 404 when instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(404)
    })

    test('should reject retrying non-failed workflow', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'RUNNING',
        tenantId: testTenantId,
        organizationId: testOrgId,
      }

      mockEm.findOne.mockResolvedValue(mockInstance)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toContain('Cannot retry workflow in RUNNING status')
    })

    test('refuses to retry a partial_failure as a whole run, naming rerun-from-step', async () => {
      // It reached END, so replaying the graph would re-run every part that
      // already succeeded (maintainer decision, 2026-07-30).
      mockEm.findOne.mockResolvedValue({
        id: testInstanceId,
        status: 'COMPLETED',
        outcome: 'partial_failure',
        tenantId: testTenantId,
        organizationId: testOrgId,
      })

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.code).toBe('WORKFLOW_RUN_OUTCOME_NOT_RETRYABLE')
      expect(data.error).toContain('Rerun the specific failed step')
      expect(workflowExecutor.executeWorkflow).not.toHaveBeenCalled()
    })

    test('a FAILED run whose verdict is failure is still retryable', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'FAILED',
        outcome: 'failure',
        retryCount: 0,
        tenantId: testTenantId,
        organizationId: testOrgId,
      }
      mockEm.findOne.mockResolvedValue(mockInstance)
      ;(workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue({
        status: 'COMPLETED',
        currentStep: 'end',
        context: {},
        events: [],
        executionTime: 1,
      })

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(200)
      expect(mockInstance.retryCount).toBe(1)
    })

    test('should handle execution errors during retry', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'FAILED',
        retryCount: 0,
        tenantId: testTenantId,
        organizationId: testOrgId,
        errorMessage: 'Original error',
        errorDetails: { step: 'payment' },
        updatedAt: new Date(),
      }

      mockEm.findOne.mockResolvedValue(mockInstance)
      const error = new workflowExecutor.WorkflowExecutionError('Execution failed', 'EXECUTION_ERROR');
      (workflowExecutor.executeWorkflow as jest.Mock).mockRejectedValue(error)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(400)
    })

    test('should revert to FAILED status when execution throws (fix: #1415)', async () => {
      const originalError = 'Payment gateway timeout'
      const originalDetails = { step: 'payment', code: 'TIMEOUT' }
      const mockInstance = {
        id: testInstanceId,
        status: 'FAILED',
        retryCount: 1,
        tenantId: testTenantId,
        organizationId: testOrgId,
        errorMessage: originalError,
        errorDetails: originalDetails,
        updatedAt: new Date(),
      }

      mockEm.findOne.mockResolvedValue(mockInstance)
      mockEm.nativeUpdate.mockImplementation(async (_entity: unknown, where: { status: string }, update: object) => {
        if (where.status !== mockInstance.status) return 0
        Object.assign(mockInstance, update)
        return 1
      });
      (workflowExecutor.executeWorkflow as jest.Mock).mockRejectedValue(
        new workflowExecutor.WorkflowExecutionError('Retry execution failed', 'EXECUTION_ERROR'),
      )

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(mockInstance.status).toBe('FAILED')
      expect(mockInstance.errorMessage).toBe(originalError)
      expect(mockInstance.errorDetails).toBe(originalDetails)
      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(2)
      expect(mockEm.flush).toHaveBeenCalledTimes(1)
      expect(mockEm.nativeUpdate).toHaveBeenLastCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          id: testInstanceId,
          tenantId: testTenantId,
          organizationId: testOrgId,
          status: 'RUNNING',
          deletedAt: null,
          retryCount: 2,
        }),
        expect.objectContaining({
          status: 'FAILED',
          errorMessage: originalError,
          errorDetails: originalDetails,
        }),
      )
    })

    test('surfaces original executionError even if the fallback revert write fails (#13993)', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'FAILED',
        retryCount: 0,
        waitVersion: 1,
        deletedAt: null,
        tenantId: testTenantId,
        organizationId: testOrgId,
        errorMessage: 'Original error',
        errorDetails: { step: 'payment' },
        updatedAt: new Date(),
      }
      mockEm.findOne.mockResolvedValue(mockInstance)
      mockEm.nativeUpdate.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('db connection dropped'))
      ;(workflowExecutor.executeWorkflow as jest.Mock).mockRejectedValue(
        new workflowExecutor.WorkflowExecutionError('Definition disabled', 'DEFINITION_DISABLED'),
      )

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toBe('Definition disabled')
    })

    test('does not resurrect a concurrently CANCELLED run when execution throws (#13993)', async () => {
      const mockInstance = {
        id: testInstanceId,
        status: 'FAILED',
        retryCount: 0,
        waitVersion: 1,
        deletedAt: null,
        tenantId: testTenantId,
        organizationId: testOrgId,
        errorMessage: 'Original error',
        errorDetails: { step: 'payment' },
        updatedAt: new Date(),
      }
      mockEm.findOne.mockResolvedValue(mockInstance)
      // 1st nativeUpdate claims FAILED -> RUNNING; 2nd (revert) matches 0 rows because run was CANCELLED.
      mockEm.nativeUpdate.mockResolvedValueOnce(1).mockResolvedValueOnce(0)
      ;(workflowExecutor.executeWorkflow as jest.Mock).mockRejectedValue(
        new workflowExecutor.WorkflowExecutionError('Cannot execute cancelled workflow', 'WORKFLOW_CANCELLED'),
      )

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(400)
      expect(mockInstance.status).toBe('RUNNING')
      expect(mockEm.flush).toHaveBeenCalledTimes(1)
      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(2)
    })

    test('a refreshed instance cannot redirect a failed retry rollback to a later attempt', async () => {
      const instance = {
        id: testInstanceId, tenantId: testTenantId, organizationId: testOrgId,
        status: 'FAILED', retryCount: 0, waitVersion: 1, deletedAt: null,
      }
      mockEm.findOne.mockResolvedValue(instance)
      mockEm.nativeUpdate.mockResolvedValueOnce(1).mockResolvedValueOnce(0)
      ;(workflowExecutor.executeWorkflow as jest.Mock).mockImplementationOnce(async () => {
        // The execution manager has observed the next caller's new invocation.
        instance.retryCount = 2
        throw new workflowExecutor.WorkflowExecutionError('First attempt failed', 'EXECUTION_ERROR')
      })

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, { method: 'POST' })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(400)
      expect(mockEm.nativeUpdate).toHaveBeenLastCalledWith(
        WorkflowInstance,
        expect.objectContaining({ status: 'RUNNING', retryCount: 1 }),
        expect.objectContaining({ status: 'FAILED' }),
      )
      expect(instance.status).toBe('RUNNING')
      expect(instance.retryCount).toBe(2)
    })

    test('409s with the holder while a newer run holds the business key open', async () => {
      const holderId = '660e8400-e29b-41d4-a716-446655440099'
      const mockInstance = {
        id: testInstanceId,
        status: 'FAILED',
        businessKey: 'order:42',
        workflowId: 'wf-1',
        retryCount: 1,
        tenantId: testTenantId,
        organizationId: testOrgId,
      }
      mockEm.findOne.mockResolvedValueOnce(mockInstance).mockResolvedValueOnce({ id: holderId })

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, {
        method: 'POST',
      })
      const response = await retryInstance(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(409)
      expect(data.code).toBe('WORKFLOW_BUSINESS_KEY_HELD')
      expect(data.holderInstanceId).toBe(holderId)
      expect(mockInstance.status).toBe('FAILED')
      expect(mockInstance.retryCount).toBe(1)
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(workflowExecutor.executeWorkflow).not.toHaveBeenCalled()
    })

    test('returns 409 WORKFLOW_INSTANCE_STATUS_CHANGED when a parallel retry already claimed the FAILED run (#13993)', async () => {
      const row = {
        id: testInstanceId,
        status: 'FAILED',
        retryCount: 0,
        waitVersion: 1,
        deletedAt: null,
        tenantId: testTenantId,
        organizationId: testOrgId,
        errorMessage: 'Transient error',
        errorDetails: null,
        updatedAt: new Date(),
      }
      mockEm.findOne.mockImplementation(async () => ({ ...row }))
      mockEm.nativeUpdate.mockImplementation(
        async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
          const matches = Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value)
          if (!matches) return 0
          row.status = String(data.status)
          row.waitVersion += 1
          return 1
        },
      )
      ;(workflowExecutor.executeWorkflow as jest.Mock).mockResolvedValue({
        status: 'COMPLETED',
        currentStep: 'end',
        context: {},
        events: [],
        executionTime: 1,
      })

      const responses = await Promise.all([
        retryInstance(
          new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, { method: 'POST' }),
          { params: Promise.resolve({ id: testInstanceId }) },
        ),
        retryInstance(
          new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, { method: 'POST' }),
          { params: Promise.resolve({ id: testInstanceId }) },
        ),
        retryInstance(
          new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/retry`, { method: 'POST' }),
          { params: Promise.resolve({ id: testInstanceId }) },
        ),
      ])

      const statuses = responses.map((res) => res.status).sort()
      expect(statuses).toEqual([200, 409, 409])
      expect(workflowExecutor.executeWorkflow).toHaveBeenCalledTimes(1)

      const rejected = responses.filter((res) => res.status === 409)
      for (const res of rejected) {
        const body = await res.json()
        expect(body.code).toBe('WORKFLOW_INSTANCE_STATUS_CHANGED')
        expect(body.error).toBeTruthy()
      }
    })
  })

  // ============================================================================
  // GET /api/workflows/instances/[id]/events - Get Instance Events
  // ============================================================================

  describe('GET /api/workflows/instances/[id]/events', () => {
    const mockInstance = {
      id: testInstanceId,
      tenantId: testTenantId,
      organizationId: testOrgId,
    }

    test('should get events for instance', async () => {
      const testDate = new Date('2025-01-01T00:00:00Z')
      const mockEvents = [
        {
          id: 'event-1',
          workflowInstanceId: testInstanceId,
          eventType: 'WORKFLOW_STARTED',
          eventData: {},
          occurredAt: testDate,
          tenantId: testTenantId,
          organizationId: testOrgId,
        },
        {
          id: 'event-2',
          workflowInstanceId: testInstanceId,
          eventType: 'TRANSITION_EXECUTED',
          eventData: {},
          occurredAt: testDate,
          tenantId: testTenantId,
          organizationId: testOrgId,
        },
      ]

      mockEm.findOne.mockResolvedValue(mockInstance)
      mockEm.findAndCount.mockResolvedValue([mockEvents, 2])

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/events`)
      const response = await getInstanceEvents(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.data).toHaveLength(2)
      expect(data.data[0].eventType).toBe('WORKFLOW_STARTED')
      expect(data.data[1].eventType).toBe('TRANSITION_EXECUTED')
      expect(data.pagination.total).toBe(2)
      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowEvent,
        expect.objectContaining({
          workflowInstanceId: testInstanceId,
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }),
        expect.objectContaining({
          orderBy: { occurredAt: 'DESC', id: 'DESC' },
        })
      )
    })

    test('should filter events by eventType', async () => {
      mockEm.findOne.mockResolvedValue(mockInstance)
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/events?eventType=TRANSITION_EXECUTED`)
      await getInstanceEvents(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowEvent,
        expect.objectContaining({
          eventType: 'TRANSITION_EXECUTED',
        }),
        expect.any(Object)
      )
    })

    test('should support pagination', async () => {
      mockEm.findOne.mockResolvedValue(mockInstance)
      mockEm.findAndCount.mockResolvedValue([[], 200])

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/events?limit=20&offset=40`)
      const response = await getInstanceEvents(request, { params: Promise.resolve({ id: testInstanceId }) })
      const data = await response.json()

      expect(data.pagination).toEqual({
        total: 200,
        limit: 20,
        offset: 40,
        hasMore: true,
      })
    })

    test('should return 404 when instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/events`)
      const response = await getInstanceEvents(request, { params: Promise.resolve({ id: testInstanceId }) })

      expect(response.status).toBe(404)
    })

    test('should enforce tenant isolation', async () => {
      mockEm.findOne.mockResolvedValue(mockInstance)
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/events`)
      await getInstanceEvents(request, { params: Promise.resolve({ id: testInstanceId }) })

      // Verify instance lookup uses tenant context
      expect(mockEm.findOne).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }), undefined
      )

      // Verify events query uses tenant context
      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        WorkflowEvent,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }),
        expect.any(Object)
      )
    })
  })
})
