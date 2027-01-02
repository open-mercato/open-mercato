/**
 * Workflow Definitions API Tests
 *
 * Tests all CRUD operations for workflow definitions API
 */

import { NextRequest } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus, commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polishTranslations from '../../i18n/pl.json'
import { GET as listDefinitions, POST as createDefinition } from '../definitions/route'
import {
  GET as getDefinition,
  PUT as updateDefinition,
  DELETE as deleteDefinition,
} from '../definitions/[id]/route'
import { WorkflowDefinition, WorkflowInstance } from '../../data/entities'
import { registerCodeWorkflows, clearCodeWorkflowRegistry } from '../../lib/code-registry'
import { codeWorkflowUuid } from '../../lib/find-definition'
import { workflowsConfig } from '../../workflows'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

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

// The execution-principal provisioner writes auth rows through a forked EM the
// route test's fake EM does not model; the grant-authorization decision under
// test happens BEFORE it.
const provisionExecutionPrincipalMock = jest.fn(async () => ({ userId: 'principal-user', roleId: 'principal-role' }))
jest.mock('@open-mercato/core/modules/auth/lib/executionPrincipal', () => ({
  normalizeFeatureList: (value: unknown) =>
    Array.isArray(value)
      ? Array.from(new Set(value.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))).sort()
      : [],
  provisionExecutionPrincipal: (...args: unknown[]) => provisionExecutionPrincipalMock(...(args as [])),
  resolveExecutionPrincipalUserId: jest.fn(async () => null),
}))

describe('Workflow Definitions API', () => {
  let mockContainer: any
  let mockEm: any
  let mockAuthContext: any
  let mockRbacService: any
  const mockEventBus = { emitEvent: jest.fn(async () => undefined) }
  const mockActionLogService = { log: jest.fn(async (_entry: unknown) => null) }

  const testTenantId = 'test-tenant-id'
  const testOrgId = 'test-org-id'
  const testUserId = 'test-user-id'

  beforeEach(() => {
    // Setup mocks
    mockAuthContext = {
      tenantId: testTenantId,
      organizationId: testOrgId,
      userId: testUserId,
    }

    mockRbacService = {
      userHasAllFeatures: jest.fn().mockResolvedValue(true),
      getGrantedFeatures: jest.fn().mockResolvedValue(['*']),
    }
    provisionExecutionPrincipalMock.mockClear()

    mockEm = {
      fork: jest.fn(() => mockEm),
      transactional: jest.fn(async (write: (em: unknown) => Promise<unknown>) => write(mockEm)),
      findOne: jest.fn(),
      find: jest.fn(),
      findAndCount: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn(),
    }

    const commandBus = new CommandBus()
    mockContainer = {
      hasRegistration: (name: string) => ['em', 'commandBus', 'dataEngine', 'eventBus', 'actionLogService', 'authContext', 'rbacService'].includes(name),
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
        if (name === 'commandBus') return commandBus
        if (name === 'dataEngine') return dataEngine
        if (name === 'eventBus') return mockEventBus
        if (name === 'actionLogService') return mockActionLogService
        if (name === 'authContext') return mockAuthContext
        if (name === 'rbacService') return mockRbacService
        return null
      }),
    }

    const dataEngine = new DefaultDataEngine(mockEm, mockContainer)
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

  // ============================================================================
  // GET /api/workflows/definitions - List Definitions
  // ============================================================================

  describe('GET /api/workflows/definitions', () => {
    test('should list workflow definitions with default pagination', async () => {
      const mockDefinitions = [
        {
          id: '12222222-2222-4222-8222-222222222220',
          workflowId: 'approval-workflow',
          workflowName: 'Approval Workflow',
          version: 1,
          definition: {},
          enabled: true,
          tenantId: testTenantId,
          organizationId: testOrgId,
        },
        {
          id: 'def-2',
          workflowId: 'checkout-workflow',
          workflowName: 'Checkout Workflow',
          version: 1,
          definition: {},
          enabled: true,
          tenantId: testTenantId,
          organizationId: testOrgId,
        },
      ]

      mockEm.find.mockResolvedValue(mockDefinitions)
      mockEm.count.mockResolvedValue(2)

      const request = new NextRequest('http://localhost/api/workflows/definitions')
      const response = await listDefinitions(request)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.data).toHaveLength(2)
      expect(data.pagination.total).toBeGreaterThanOrEqual(2)
      expect(data.pagination.limit).toBe(50)
      expect(data.pagination.offset).toBe(0)
      expect(mockEm.count).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
          deletedAt: null,
        }),
      )
    })

    test('should filter by enabled status', async () => {
      mockEm.find.mockResolvedValue([])
      mockEm.count.mockResolvedValue(0)

      const request = new NextRequest('http://localhost/api/workflows/definitions?enabled=true')
      await listDefinitions(request)

      expect(mockEm.count).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({ enabled: true }),
      )
    })

    test('should filter by workflowId', async () => {
      mockEm.find.mockResolvedValue([])
      mockEm.count.mockResolvedValue(0)

      const request = new NextRequest(
        'http://localhost/api/workflows/definitions?workflowId=approval-workflow'
      )
      await listDefinitions(request)

      expect(mockEm.count).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({ workflowId: 'approval-workflow' }),
      )
    })

    test('should search in workflowId and name', async () => {
      mockEm.find.mockResolvedValue([])
      mockEm.count.mockResolvedValue(0)

      const request = new NextRequest('http://localhost/api/workflows/definitions?search=approval')
      await listDefinitions(request)

      expect(mockEm.count).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          $or: expect.arrayContaining([
            expect.objectContaining({ workflowId: { $ilike: '%approval%' } }),
          ]),
        }),
      )
    })

    test('should support custom pagination', async () => {
      mockEm.find.mockResolvedValue([])
      mockEm.count.mockResolvedValue(100)

      const request = new NextRequest(
        'http://localhost/api/workflows/definitions?limit=20&offset=40'
      )
      const response = await listDefinitions(request)
      const data = await response.json()

      expect(data.pagination.total).toBeGreaterThanOrEqual(100)
      expect(data.pagination.limit).toBe(20)
      expect(data.pagination.offset).toBe(40)
      expect(data.pagination.hasMore).toBe(true)
      expect(mockEm.find).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({ tenantId: testTenantId, deletedAt: null }),
        expect.objectContaining({ limit: 20, offset: 40 }),
      )
    })

    test('should handle errors gracefully', async () => {
      mockEm.find.mockRejectedValue(new Error('Database error'))
      mockEm.count.mockRejectedValue(new Error('Database error'))

      const request = new NextRequest('http://localhost/api/workflows/definitions')
      const response = await listDefinitions(request)

      expect(response.status).toBe(500)
      const data = await response.json()
      expect(data.error).toBeDefined()
    })

    test('should scope across all permitted orgs when filterIds has multiple entries', async () => {
      const filterIds = ['org-a', 'org-b']
      const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
      resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: null, filterIds })
      mockEm.find.mockResolvedValue([])
      mockEm.count.mockResolvedValue(0)

      await listDefinitions(new NextRequest('http://localhost/api/workflows/definitions'))

      expect(mockEm.count).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: filterIds },
          deletedAt: null,
        }),
      )
    })

    test('should omit organization filter when scope resolves to wildcard (filterIds null)', async () => {
      const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
      resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: null, filterIds: null })
      mockEm.find.mockResolvedValue([])
      mockEm.count.mockResolvedValue(0)

      await listDefinitions(new NextRequest('http://localhost/api/workflows/definitions'))

      const countWhere = mockEm.count.mock.calls[0]?.[1] ?? {}
      expect(countWhere).not.toHaveProperty('organizationId')
      expect(countWhere).toMatchObject({ tenantId: testTenantId, deletedAt: null })
    })
  })

  // ============================================================================
  // POST /api/workflows/definitions - Create Definition
  // ============================================================================

  describe('POST /api/workflows/definitions', () => {
    const validDefinition = {
      workflowId: 'test-workflow',
      workflowName: 'Test Workflow',
      description: 'A test workflow for unit testing',
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          {
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'auto',
          },
        ],
      },
      enabled: true,
    }

    test('refuses oversized editor extensions before creating a definition', async () => {
      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({ ...validDefinition, metadata: { editor: { extra: 'x'.repeat(65_536) } } }),
      }))
      expect(response.status).toBe(400)
      expect(mockEm.create).not.toHaveBeenCalled()
    })

    test('should create workflow definition successfully', async () => {
      mockEm.findOne.mockResolvedValue(null) // No existing definition
      mockEm.create.mockReturnValue({
        id: 'new-def-id',
        ...validDefinition,
        tenantId: testTenantId,
        organizationId: testOrgId,
      })

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(validDefinition),
      })

      const response = await createDefinition(request)
      const data = await response.json()

      expect(response.status).toBe(201)
      expect(data.data).toBeDefined()
      expect(data.message).toBe('Workflow definition created successfully')
      expect(mockEm.create).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          workflowId: 'test-workflow',
          version: 1,
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
      )
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test.each(['sibling-org', testOrgId])('checks duplicates within the caller organization (existing=%s)', async (existingOrganizationId) => {
      const existing = {
        id: 'existing-definition', workflowId: validDefinition.workflowId,
        tenantId: testTenantId, organizationId: existingOrganizationId, deletedAt: null,
      }
      mockEm.find.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) =>
        Object.entries(where).every(([key, value]) => Reflect.get(existing, key) === value) ? [existing] : [],
      )
      mockEm.create.mockReturnValue({ id: 'new-definition', ...validDefinition, tenantId: testTenantId, organizationId: testOrgId })
      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST', body: JSON.stringify(validDefinition),
      }))

      expect(response.status).toBe(existingOrganizationId === testOrgId ? 409 : 201)
      expect(mockEm.create).toHaveBeenCalledTimes(existingOrganizationId === testOrgId ? 0 : 1)
    })

    test('should default new definitions to strict interpolation', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockReturnValue({ id: 'new-def-id' })

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(validDefinition),
      })

      const response = await createDefinition(request)

      expect(response.status).toBe(201)
      expect(mockEm.create).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          definition: expect.objectContaining({ interpolation: 'strict' }),
        })
      )
    })

    test('should keep an explicitly lenient interpolation mode on create', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockReturnValue({ id: 'new-def-id' })

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({
          ...validDefinition,
          definition: { ...validDefinition.definition, interpolation: 'lenient' },
        }),
      })

      const response = await createDefinition(request)

      expect(response.status).toBe(201)
      expect(mockEm.create).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          definition: expect.objectContaining({ interpolation: 'lenient' }),
        })
      )
    })

    test('should prevent duplicate workflowId even with a different version', async () => {
      mockEm.find.mockResolvedValue([{
        id: 'existing-def',
        workflowId: 'test-workflow',
        version: 1,
      }])

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({
          ...validDefinition,
          version: 2,
        }),
      })

      const response = await createDefinition(request)
      const data = await response.json()

      expect(response.status).toBe(409)
      expect(data.error).toContain('already exists')
      expect(mockEm.find).toHaveBeenCalledWith(
        WorkflowDefinition,
        { workflowId: 'test-workflow', tenantId: testTenantId, organizationId: testOrgId },
        { fields: ['id', 'createdBy', 'deletedAt'] }
      )
    })

    test('should check create permission', async () => {
      const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
      const localRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(false),
      }
      const localContainer = {
        hasRegistration: (name: string) => ['em', 'authContext', 'rbacService'].includes(name),
        resolve: jest.fn((name: string) => {
          if (name === 'em') return mockEm
          if (name === 'authContext') return mockAuthContext
          if (name === 'rbacService') return localRbacService
          return null
        }),
      }
      createRequestContainer.mockResolvedValueOnce(localContainer)

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(validDefinition),
      })

      const response = await createDefinition(request)

      expect(response.status).toBe(403)
      expect(localRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        testUserId,
        ['workflows.definitions.create'],
        expect.any(Object)
      )
    })

    test('should validate input schema', async () => {
      const invalidDefinition = {
        workflowId: 'test',
        // Missing version and definition
      }

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(invalidDefinition),
      })

      const response = await createDefinition(request)
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toBe('Validation failed')
      expect(Array.isArray(data.details)).toBe(true)
      expect(data.details.length).toBeGreaterThan(0)
      for (const detail of data.details) {
        expect(Array.isArray(detail.path)).toBe(true)
        expect(typeof detail.code).toBe('string')
        expect(typeof detail.message).toBe('string')
      }
      const definitionIssue = data.details.find(
        (detail: { path: Array<string | number> }) => detail.path[0] === 'definition'
      )
      expect(definitionIssue).toMatchObject({
        path: ['definition'],
        code: 'invalid_type',
        expected: 'object',
        got: 'undefined',
      })
    })

    test('refuses to save a workflow that directly calls itself', async () => {
      const definition = {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'sub', stepName: 'Child', stepType: 'SUB_WORKFLOW', config: { subWorkflowId: validDefinition.workflowId } },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          { transitionId: 'start-to-sub', fromStepId: 'start', toStepId: 'sub', trigger: 'auto' },
          { transitionId: 'sub-to-end', fromStepId: 'sub', toStepId: 'end', trigger: 'auto' },
        ],
      }
      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({ ...validDefinition, definition }),
      }))

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_SUB_WORKFLOW_SELF_REFERENCE' })
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('rejects unsafe mapping targets at the create authoring boundary', async () => {
      jest.mocked(resolveTranslations).mockResolvedValueOnce({
        locale: 'pl',
        dict: polishTranslations,
        t: createTranslator(polishTranslations),
        translate: createFallbackTranslator(polishTranslations),
      })
      const definition = {
        ...validDefinition.definition,
        steps: [
          validDefinition.definition.steps[0],
          {
            stepId: 'sub',
            stepName: 'Sub-workflow',
            stepType: 'SUB_WORKFLOW',
            config: {
              subWorkflowId: 'child',
              inputMapping: JSON.parse('{"__proto__.workflowPolluted":"payload.value"}'),
            },
          },
          validDefinition.definition.steps[1],
        ],
        transitions: [
          { transitionId: 'start-sub', fromStepId: 'start', toStepId: 'sub', trigger: 'auto' },
          { transitionId: 'sub-end', fromStepId: 'sub', toStepId: 'end', trigger: 'auto' },
        ],
      }
      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({ ...validDefinition, definition }),
      })

      const response = await createDefinition(request)
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.details[0].message).toBe(polishTranslations['workflows.validation.unsafeMappingTarget'])
      expect(data).toMatchObject({
        error: 'Validation failed',
        details: [
          {
            path: ['definition', 'steps', 1, 'config', 'inputMapping', '__proto__.workflowPolluted'],
            code: 'custom',
          },
        ],
      })
      expect(mockEm.create).not.toHaveBeenCalled()
    })

    test('should prevent duplicate workflowId', async () => {
      mockEm.find.mockResolvedValue([{
        id: 'existing-def',
        workflowId: 'test-workflow',
        version: 1,
      }])

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(validDefinition),
      })

      const response = await createDefinition(request)
      const data = await response.json()

      expect(response.status).toBe(409)
      expect(data.error).toContain('already exists')
    })

    test('accepts and persists both populated and empty Studio effective dates on create', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockImplementation((_entity: unknown, data: unknown) => data)
      const effectiveFrom = '2026-03-15T00:00:00.000Z'
      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({ ...validDefinition, effectiveFrom, effectiveTo: null }),
      }))
      expect(response.status).toBe(201)
      expect(mockEm.create.mock.calls[0][1]).toMatchObject({
        effectiveFrom: new Date(effectiveFrom), effectiveTo: null,
      })
    })

    test('records the author, so the definition-author principal fallback is not dead on arrival', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockImplementation((_entity: any, data: any) => data)

      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(validDefinition),
      }))

      expect(response.status).toBe(201)
      const created = mockEm.create.mock.calls[0][1]
      expect(created.createdBy).toBe(testUserId)
      expect(created.id).toEqual(expect.any(String))
      expect(created.grantedFeatures).toBeNull()
      expect(provisionExecutionPrincipalMock).not.toHaveBeenCalled()
    })

    test('refuses a grant the creating user cannot cover with their own features', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockImplementation((_entity: any, data: any) => data)
      mockRbacService.userHasAllFeatures.mockImplementation(async (_userId: string, features: string[]) =>
        features.every((f) => f === 'workflows.definitions.create' || f === 'workflows.definitions.grant_features'),
      )
      mockRbacService.getGrantedFeatures = jest.fn().mockResolvedValue([
        'workflows.definitions.create',
        'workflows.definitions.grant_features',
      ])

      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({ ...validDefinition, grantedFeatures: ['sales.orders.delete'] }),
      }))

      expect(response.status).toBe(403)
      const body = await response.json()
      expect(body.code).toBe('WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES')
      expect(body.details.missingFeatures).toEqual(['sales.orders.delete'])
      expect(mockEm.persist).not.toHaveBeenCalled()
    })

    test('refuses a grant without workflows.definitions.grant_features, even from a definition editor', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockImplementation((_entity: any, data: any) => data)
      mockRbacService.userHasAllFeatures.mockImplementation(async (_userId: string, features: string[]) =>
        !features.includes('workflows.definitions.grant_features'),
      )

      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({ ...validDefinition, grantedFeatures: ['sales.orders.view'] }),
      }))

      expect(response.status).toBe(403)
      expect((await response.json()).code).toBe('WORKFLOW_GRANT_FEATURE_REQUIRED')
    })

    test('persists a covered grant and pins the principal to exactly it', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockImplementation((_entity: any, data: any) => data)

      const response = await createDefinition(new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify({ ...validDefinition, grantedFeatures: ['b.view', 'a.view', 'a.view'] }),
      }))

      expect(response.status).toBe(201)
      const created = mockEm.create.mock.calls[0][1]
      expect(created.grantedFeatures).toEqual(['a.view', 'b.view'])
      expect(provisionExecutionPrincipalMock).toHaveBeenCalledWith(
        expect.anything(),
        { tenantId: testTenantId, organizationId: testOrgId },
        expect.objectContaining({
          principalKey: `workflow:${created.id}`,
          features: ['a.view', 'b.view'],
          transactionalEm: mockEm,
        }),
      )
    })

    test('should return 409 on database unique constraint violation', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockReturnValue({
        id: 'new-def-id',
        ...validDefinition,
        tenantId: testTenantId,
        organizationId: testOrgId,
      })
      mockEm.flush.mockRejectedValue({
        code: '23505',
        constraint: 'workflow_definitions_workflow_id_tenant_id_unique',
        detail: 'Key (workflow_id, tenant_id) already exists.',
      })

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(validDefinition),
      })

      const response = await createDefinition(request)
      const data = await response.json()

      expect(response.status).toBe(409)
      expect(data.error).toContain('already exists')
    })

    test('should handle database errors', async () => {
      mockEm.findOne.mockResolvedValue(null)
      mockEm.create.mockImplementation(() => {
        throw new Error('Database error')
      })

      const request = new NextRequest('http://localhost/api/workflows/definitions', {
        method: 'POST',
        body: JSON.stringify(validDefinition),
      })

      const response = await createDefinition(request)

      expect(response.status).toBe(500)
    })
  })

  // ============================================================================
  // GET /api/workflows/definitions/[id] - Get Definition
  // ============================================================================

  describe('GET /api/workflows/definitions/[id]', () => {
    test('should get workflow definition by id', async () => {
      const mockDefinition = {
        id: '12222222-2222-4222-8222-222222222220',
        workflowId: 'test-workflow',
        version: 1,
        definition: {},
        enabled: true,
        tenantId: testTenantId,
        organizationId: testOrgId,
      }

      mockEm.findOne.mockResolvedValue(mockDefinition)

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1')
      const response = await getDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.data).toEqual({
        ...mockDefinition,
        description: null,
        metadata: null,
        effectiveFrom: null,
        effectiveTo: null,
        grantedFeatures: null,
        createdBy: null,
        updatedBy: null,
        deletedAt: null,
        source: 'user',
        isCodeBased: false,
        codeModuleId: null,
      })
      expect(mockEm.findOne).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          id: '12222222-2222-4222-8222-222222222220',
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
          deletedAt: null,
        }), undefined
      )
    })

    test('should return 404 if definition not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/definitions/non-existent')
      const response = await getDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222221' }) })

      expect(response.status).toBe(404)
    })

    test('should resolve the synthetic code-definition UUID stored on instances', async () => {
      // Instances of unpersisted code workflows carry codeWorkflowUuid(workflowId)
      // as definitionId; looking that raw UUID up must hit the code registry
      // instead of returning 404 (issue #4323).
      mockEm.findOne.mockResolvedValue(null)
      const codeDef = workflowsConfig.workflows[0]
      registerCodeWorkflows([codeDef])

      try {
        const syntheticId = codeWorkflowUuid(codeDef.workflowId)
        const request = new NextRequest(`http://localhost/api/workflows/definitions/${syntheticId}`)
        const response = await getDefinition(request, { params: Promise.resolve({ id: syntheticId }) })
        const data = await response.json()

        expect(response.status).toBe(200)
        expect(data.data.id).toBe(`code:${codeDef.workflowId}`)
        expect(data.data.workflowId).toBe(codeDef.workflowId)
        expect(data.data.isCodeBased).toBe(true)
      } finally {
        clearCodeWorkflowRegistry()
      }
    })

    test('should enforce tenant isolation', async () => {
      mockEm.findOne.mockResolvedValue(null) // Simulates finding nothing due to tenant mismatch

      const request = new NextRequest('http://localhost/api/workflows/definitions/other-tenant-def')
      const response = await getDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222222' }) })

      expect(response.status).toBe(404)
      expect(mockEm.findOne).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }), undefined
      )
    })
  })

  // ============================================================================
  // PUT /api/workflows/definitions/[id] - Update Definition
  // ============================================================================

  describe('PUT /api/workflows/definitions/[id]', () => {
    const mockDefinition = {
      id: '12222222-2222-4222-8222-222222222220',
      workflowId: 'test-workflow',
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          {
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'auto',
          },
        ],
      },
      enabled: true,
      tenantId: testTenantId,
      organizationId: testOrgId,
      updatedAt: new Date(),
    }

    test('should update workflow definition', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)

      const updates = {
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'middle', stepName: 'Middle', stepType: 'AUTOMATED' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [
            {
              transitionId: 'start-to-middle',
              fromStepId: 'start',
              toStepId: 'middle',
              trigger: 'auto',
            },
            {
              transitionId: 'middle-to-end',
              fromStepId: 'middle',
              toStepId: 'end',
              trigger: 'auto',
            },
          ],
        },
        enabled: false,
      }

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify(updates),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.message).toBe('Workflow definition updated successfully')
      expect(mockDefinition.enabled).toBe(false)
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should leave an absent interpolation mode absent on update', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify({
          definition: {
            steps: mockDefinition.definition.steps,
            transitions: mockDefinition.definition.transitions,
          },
        }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(200)
      expect(mockDefinition.definition).not.toHaveProperty('interpolation')
    })

    test('should apply an explicit interpolation mode on update', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify({
          definition: {
            steps: mockDefinition.definition.steps,
            transitions: mockDefinition.definition.transitions,
            interpolation: 'strict',
          },
        }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(200)
      expect((mockDefinition.definition as { interpolation?: string }).interpolation).toBe('strict')
    })

    test('should check edit permission', async () => {
      const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
      const localRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(false),
      }
      const localContainer = {
        hasRegistration: (name: string) => ['em', 'authContext', 'rbacService'].includes(name),
        resolve: jest.fn((name: string) => {
          if (name === 'em') return mockEm
          if (name === 'authContext') return mockAuthContext
          if (name === 'rbacService') return localRbacService
          return null
        }),
      }
      createRequestContainer.mockResolvedValueOnce(localContainer)

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify({ enabled: false }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(403)
      expect(localRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        testUserId,
        ['workflows.definitions.edit'],
        expect.any(Object)
      )
    })

    test('should return 404 if definition not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/definitions/non-existent', {
        method: 'PUT',
        body: JSON.stringify({ enabled: false }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222221' }) })

      expect(response.status).toBe(404)
    })

    test('should validate update input', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)

      const invalidUpdate = {
        definition: 'not-an-object', // Invalid type
      }

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify(invalidUpdate),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toBe('Validation failed')
      expect(data.details[0]).toMatchObject({
        path: ['definition'],
        code: 'invalid_type',
        expected: 'object',
        got: 'string',
      })
      expect(typeof data.details[0].message).toBe('string')
    })

    test('rejects unsafe mapping targets at the update authoring boundary', async () => {
      jest.mocked(resolveTranslations).mockResolvedValueOnce({
        locale: 'pl',
        dict: polishTranslations,
        t: createTranslator(polishTranslations),
        translate: createFallbackTranslator(polishTranslations),
      })
      const unsafeDefinition = {
        steps: [
          mockDefinition.definition.steps[0],
          {
            stepId: 'sub',
            stepName: 'Sub-workflow',
            stepType: 'SUB_WORKFLOW',
            config: {
              subWorkflowId: 'child',
              outputMapping: JSON.parse('{"constructor.prototype.workflowPolluted":"branches.a"}'),
            },
          },
          mockDefinition.definition.steps[1],
        ],
        transitions: [
          { transitionId: 'start-sub', fromStepId: 'start', toStepId: 'sub', trigger: 'auto' },
          { transitionId: 'sub-end', fromStepId: 'sub', toStepId: 'end', trigger: 'auto' },
        ],
      }
      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify({ definition: unsafeDefinition }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.details[0].message).toBe(polishTranslations['workflows.validation.unsafeMappingTarget'])
      expect(data.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: [
              'definition',
              'steps',
              1,
              'config',
              'outputMapping',
              'constructor.prototype.workflowPolluted',
            ],
            code: 'custom',
          }),
        ]),
      )
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('should allow partial updates', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)

      const partialUpdate = {
        enabled: false,
        // definition not provided
      }

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify(partialUpdate),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(200)
      expect(mockDefinition.enabled).toBe(false)
    })

    // Regression for issue #1586: the Edit form previously sent the same shape
    // as the Create form (workflowId, workflowName, description, version,
    // metadata, effectiveFrom, effectiveTo, definition with embedded triggers)
    // but the PUT validator was strict and only accepted { definition, enabled },
    // returning 400 "Unrecognized keys" errors.
    test('should accept and apply create-form-shaped payload from edit form', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)

      const fullPayload = {
        workflowId: 'test-workflow',
        workflowName: 'Renamed Workflow',
        description: 'Updated description',
        version: 1,
        enabled: false,
        effectiveFrom: null,
        effectiveTo: null,
        metadata: { tags: ['updated'], category: 'ops', icon: 'bolt' },
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [
            {
              transitionId: 'start-to-end',
              fromStepId: 'start',
              toStepId: 'end',
              trigger: 'auto',
            },
          ],
          triggers: [
            {
              triggerId: 'on-customer-update',
              name: 'On Customer Update',
              eventPattern: 'customers.person.updated',
              enabled: true,
              priority: 0,
            },
          ],
        },
      }

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify(fullPayload),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(200)
      expect(mockDefinition.workflowName).toBe('Renamed Workflow')
      expect(mockDefinition.description).toBe('Updated description')
      expect(mockDefinition.enabled).toBe(false)
      expect(mockDefinition.metadata).toEqual({ tags: ['updated'], category: 'ops', icon: 'bolt' })
      expect(mockDefinition.definition.triggers).toHaveLength(1)
      expect(mockDefinition.definition.triggers[0].triggerId).toBe('on-customer-update')
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should ignore workflowId on update but apply user-supplied version', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)
      const originalWorkflowId = mockDefinition.workflowId

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify({
          workflowId: 'attempted-rename',
          version: 999,
          enabled: false,
        }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(200)
      expect(mockDefinition.workflowId).toBe(originalWorkflowId)
      expect(mockDefinition.version).toBe(999)
      expect(mockDefinition.enabled).toBe(false)
    })

    test('should reject unknown payload keys (strict schema)', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: false,
          unknownField: 'should-be-rejected',
        }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(400)
    })
  })

  // ============================================================================
  // DELETE /api/workflows/definitions/[id] - Delete Definition
  // ============================================================================

  describe('DELETE /api/workflows/definitions/[id]', () => {
    const mockDefinition = {
      id: '12222222-2222-4222-8222-222222222220',
      workflowId: 'test-workflow',
      version: 1,
      definition: {},
      enabled: true,
      tenantId: testTenantId,
      organizationId: testOrgId,
      deletedAt: null,
      updatedAt: new Date(),
    }

    test('should soft delete workflow definition', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)
      mockEm.count.mockResolvedValue(0) // No active instances

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'DELETE',
      })

      const response = await deleteDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.message).toBe('Workflow definition deleted successfully')
      expect(mockDefinition.deletedAt).toBeInstanceOf(Date)
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should check delete permission', async () => {
      const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
      const localRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(false),
      }
      const localContainer = {
        hasRegistration: (name: string) => ['em', 'authContext', 'rbacService'].includes(name),
        resolve: jest.fn((name: string) => {
          if (name === 'em') return mockEm
          if (name === 'authContext') return mockAuthContext
          if (name === 'rbacService') return localRbacService
          return null
        }),
      }
      createRequestContainer.mockResolvedValueOnce(localContainer)

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'DELETE',
      })

      const response = await deleteDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(403)
      expect(localRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        testUserId,
        ['workflows.definitions.delete'],
        expect.any(Object)
      )
    })

    test('should return 404 if definition not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/definitions/non-existent', {
        method: 'DELETE',
      })

      const response = await deleteDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222221' }) })

      expect(response.status).toBe(404)
    })

    test('should prevent deletion if active instances exist', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)
      mockEm.count.mockResolvedValue(3) // 3 active instances

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'DELETE',
      })

      const response = await deleteDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })
      const data = await response.json()

      expect(response.status).toBe(409)
      expect(data.error).toContain('3 active instance')
      // Don't check deletedAt mutation when deletion is prevented
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('should check for active RUNNING instances', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)
      mockEm.count.mockResolvedValue(0)

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'DELETE',
      })

      await deleteDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(mockEm.count).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          definitionId: '12222222-2222-4222-8222-222222222220',
          tenantId: testTenantId, organizationId: testOrgId, deletedAt: null,
          status: { $in: ['RUNNING', 'PAUSED', 'WAITING_FOR_ACTIVITIES', 'FORKED', 'COMPENSATING'] },
        })
      )
    })

    test('should handle database errors during delete', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition)
      mockEm.count.mockRejectedValue(new Error('Database error'))

      const request = new NextRequest('http://localhost/api/workflows/definitions/def-1', {
        method: 'DELETE',
      })

      const response = await deleteDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

      expect(response.status).toBe(500)
    })
  })

  // ============================================================================
  // Multi-tenant Isolation Tests
  // ============================================================================

  describe('Workflow definition write side effects', () => {
    const resourceId = '12222222-2222-4222-8222-222222222223'
    const createUrl = 'http://localhost/api/workflows/definitions'
    const detailUrl = `${createUrl}/${resourceId}`
    const detailContext = { params: Promise.resolve({ id: resourceId }) }
    const validInput = {
      workflowId: 'definition-write-test',
      workflowName: 'Definition write test',
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          { transitionId: 'finish', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
        ],
      },
    }

    function registerTestGuard(guard: Pick<MutationGuard, 'validate' | 'afterSuccess'>) {
      registerMutationGuards([{
        moduleId: 'test',
        guards: [{
          id: 'test.workflow-definition',
          targetEntity: 'workflows.definition',
          operations: ['create', 'update', 'delete'],
          ...guard,
        }],
      }])
    }

    const operations = [
      {
        operation: 'create',
        action: 'created',
        status: 201,
        mutate: () => createDefinition(new NextRequest(createUrl, { method: 'POST', body: JSON.stringify(validInput) })),
      },
      {
        operation: 'update',
        action: 'updated',
        status: 200,
        mutate: () => updateDefinition(new NextRequest(detailUrl, { method: 'PUT', body: JSON.stringify({ enabled: false }) }), detailContext),
      },
      {
        operation: 'delete',
        action: 'deleted',
        status: 200,
        mutate: () => deleteDefinition(new NextRequest(detailUrl, { method: 'DELETE' }), detailContext),
      },
    ] as const

    afterEach(() => {
      registerMutationGuards([])
      registerCommandInterceptors([])
    })

    it.each(operations)('keeps definition $operation writes in the supplied transaction', async ({ operation }) => {
      const record = {
        id: resourceId,
        ...validInput,
        version: 1,
        enabled: true,
        tenantId: testTenantId,
        organizationId: testOrgId,
        updatedAt: new Date(),
      }
      const transactionalEm = {
        ...mockEm,
        findOne: jest.fn(async () => record),
        find: jest.fn(async () => operation === 'create' ? [] : [record]),
        count: jest.fn(async () => 0),
        create: jest.fn((_entity: unknown, data: object) => ({ ...data, id: resourceId })),
        persist: jest.fn(),
        flush: jest.fn(async () => undefined),
      }
      transactionalEm.persist.mockReturnValue(transactionalEm)
      const beforeTransactionalWrite = jest.fn(async (_em: unknown, _input: unknown) => undefined)
      const input = operation === 'create'
        ? { ...validInput, grantedFeatures: ['a.view'] }
        : { id: resourceId, ...(operation === 'update' && { changes: { enabled: false, grantedFeatures: ['a.view'] } }) }
      const ctx: CommandRuntimeContext = {
        container: mockContainer,
        auth: { sub: testUserId, tenantId: testTenantId, orgId: testOrgId },
        selectedOrganizationId: testOrgId,
        transactionalEm: transactionalEm as unknown as EntityManager,
        beforeTransactionalWrite,
      }
      const handler = commandRegistry.get(`workflows.definitions.${operation}`)

      const result = await handler!.execute(input, ctx)

      expect(result).toMatchObject({ id: resourceId })
      expect(mockEm.fork).not.toHaveBeenCalled()
      expect(mockEm.transactional).not.toHaveBeenCalled()
      expect(mockEm.findOne).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(transactionalEm.flush).toHaveBeenCalledTimes(1)
      expect(beforeTransactionalWrite).toHaveBeenCalledWith(transactionalEm, expect.any(Object))
      expect(beforeTransactionalWrite.mock.calls[0][1]).toMatchObject(input)
      const firstRead = operation === 'create' ? transactionalEm.find : transactionalEm.findOne
      expect(beforeTransactionalWrite.mock.invocationCallOrder[0]).toBeLessThan(firstRead.mock.invocationCallOrder[0])
      if (operation !== 'delete') {
        expect(provisionExecutionPrincipalMock).toHaveBeenCalledWith(
          mockContainer,
          { tenantId: testTenantId, organizationId: testOrgId },
          expect.objectContaining({ transactionalEm }),
        )
      }
    })

    it.each(operations)('does not write when the definition $operation transaction callback rejects', async ({ operation }) => {
      const rejected = new Error('[internal] transaction write rejected')
      const transactionalEm = { ...mockEm }
      const beforeTransactionalWrite = jest.fn(async (_em: unknown, _input: unknown) => { throw rejected })
      const input = operation === 'create'
        ? validInput
        : { id: resourceId, ...(operation === 'update' && { changes: { enabled: false } }) }
      const handler = commandRegistry.get(`workflows.definitions.${operation}`)

      await expect(handler!.execute(input, {
        container: mockContainer,
        auth: { sub: testUserId, tenantId: testTenantId, orgId: testOrgId },
        selectedOrganizationId: testOrgId,
        transactionalEm: transactionalEm as unknown as EntityManager,
        beforeTransactionalWrite,
      })).rejects.toBe(rejected)

      expect(beforeTransactionalWrite).toHaveBeenCalledWith(transactionalEm, expect.any(Object))
      expect(beforeTransactionalWrite.mock.calls[0][1]).toMatchObject(input)
      expect(mockEm.fork).not.toHaveBeenCalled()
      expect(mockEm.transactional).not.toHaveBeenCalled()
      expect(mockEm.findOne).not.toHaveBeenCalled()
      expect(mockEm.persist).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(provisionExecutionPrincipalMock).not.toHaveBeenCalled()
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
      expect(mockActionLogService.log).not.toHaveBeenCalled()
    })

    it.each(operations.filter(({ operation }) => operation !== 'create'))(
      'keeps the definition $operation command bound to its guarded target',
      async ({ operation, mutate }) => {
        registerCommandInterceptors([{
          moduleId: 'test',
          interceptors: [{
            id: 'test.definition-target',
            targetCommand: `workflows.definitions.${operation}`,
            beforeExecute: async () => ({ ok: true, modifiedInput: { id: 'another-definition' } }),
          }],
        }])

        const response = await mutate()

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ code: 'workflow_definition_target_mismatch' })
        expect(mockEm.findOne).not.toHaveBeenCalled()
        expect(mockEm.flush).not.toHaveBeenCalled()
        expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
        expect(mockActionLogService.log).not.toHaveBeenCalled()
      },
    )

    it.each(operations)('applies the registry guard before a definition $operation command', async ({ operation, mutate }) => {
      const validate = jest.fn(async () => ({ ok: false, status: 409, body: { error: 'Guard rejected the write' } }))
      const afterSuccess = jest.fn()
      registerTestGuard({ validate, afterSuccess })

      const response = await mutate()

      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'Guard rejected the write' })
      expect(validate).toHaveBeenCalledWith(expect.objectContaining({
        operation,
        organizationId: testOrgId,
        tenantId: testTenantId,
        userId: testUserId,
      }))
      expect(mockEm.transactional).not.toHaveBeenCalled()
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
      expect(mockActionLogService.log).not.toHaveBeenCalled()
      expect(afterSuccess).not.toHaveBeenCalled()
    })

    it.each(operations)('emits and audits a successful definition $operation once', async ({ operation, action, status, mutate }) => {
      const record = {
        id: resourceId,
        ...validInput,
        version: 1,
        enabled: true,
        tenantId: testTenantId,
        organizationId: testOrgId,
        updatedAt: new Date(),
      }
      mockEm.findOne.mockResolvedValue(operation === 'create' ? null : record)
      mockEm.create.mockImplementation((_entity: unknown, data: object) => ({ ...data, id: resourceId }))
      mockEm.count.mockResolvedValue(0)
      const afterSuccess = jest.fn(async () => undefined)
      registerTestGuard({
        validate: async () => ({
          ok: true,
          shouldRunAfterSuccess: true,
          ...(operation !== 'delete' && { modifiedPayload: { workflowName: 'Guarded name' } }),
        }),
        afterSuccess,
      })

      const response = await mutate()
      expect(response.status).toBe(status)
      if (operation !== 'delete') {
        expect(await response.json()).toMatchObject({ data: { id: resourceId, workflowName: 'Guarded name' } })
      }
      expect(mockEventBus.emitEvent).toHaveBeenCalledTimes(1)
      expect(mockEventBus.emitEvent).toHaveBeenCalledWith(
        `workflows.definition.${action}`,
        { id: resourceId, tenantId: testTenantId, organizationId: testOrgId },
        expect.objectContaining({ persistent: true, tenantId: testTenantId, organizationId: testOrgId }),
      )
      expect(mockActionLogService.log).toHaveBeenCalledTimes(1)
      expect(mockActionLogService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          commandId: `workflows.definitions.${operation}`,
          resourceKind: 'workflows.definition',
          resourceId,
          tenantId: testTenantId,
          organizationId: testOrgId,
          actorUserId: testUserId,
        }),
      )
      expect(mockActionLogService.log.mock.calls[0][0]).not.toHaveProperty('commandPayload')
      expect(afterSuccess).toHaveBeenCalledTimes(1)
      expect(afterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(mockActionLogService.log.mock.invocationCallOrder[0])
    })
  })

  describe('Multi-tenant isolation', () => {
    test('should only return definitions for current tenant in list', async () => {
      mockEm.find.mockResolvedValue([])
      mockEm.count.mockResolvedValue(0)

      const request = new NextRequest('http://localhost/api/workflows/definitions')
      await listDefinitions(request)

      expect(mockEm.count).toHaveBeenCalledWith(
        WorkflowDefinition,
        expect.objectContaining({
          tenantId: testTenantId,
          organizationId: { $in: [testOrgId] },
        }),
      )
    })

    test('should not allow accessing other tenant definitions in get', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/definitions/other-tenant-def')
      const response = await getDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222222' }) })

      expect(response.status).toBe(404)
    })

    test('should not allow updating other tenant definitions', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/definitions/other-tenant-def', {
        method: 'PUT',
        body: JSON.stringify({ enabled: false }),
      })

      const response = await updateDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222222' }) })

      expect(response.status).toBe(404)
    })

    test('should not allow deleting other tenant definitions', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/workflows/definitions/other-tenant-def', {
        method: 'DELETE',
      })

      const response = await deleteDefinition(request, { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222222' }) })

      expect(response.status).toBe(404)
    })
  })
})
