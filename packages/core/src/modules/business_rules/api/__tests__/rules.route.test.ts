/** @jest-environment node */

import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { QueryOrder } from '@mikro-orm/core'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { createAuthMock, createMockCache, createMockContainer, createMockEntityManager } from './test-helpers'
import * as ruleEngine from '../../lib/rule-engine'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const mockLogger = jest.requireMock('@open-mercato/shared/lib/logger').createLogger('test') as {
  debug: jest.Mock
  info: jest.Mock
  warn: jest.Mock
  error: jest.Mock
}


const mockGetAuthFromRequest = createAuthMock()
const mockEm = createMockEntityManager()
const mockCache = createMockCache()
const mockContainer = createMockContainer(mockEm, mockCache)
const mockUserHasAllFeatures = jest.fn(async () => true)
<<<<<<< HEAD
=======
const mockContainer = createMockContainer(mockEm, mockCache, {
  userHasAllFeatures: mockUserHasAllFeatures,
  loadAcl: jest.fn(async () => ({ organizations: null, isSuperAdmin: false })),
})
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

const mockAssertActorCanGrantRoles = jest.fn(async (_input: unknown) => undefined)

jest.mock('../../../auth/lib/grantChecks', () => ({
  assertActorCanGrantRoles: jest.fn((input: unknown) => mockAssertActorCanGrantRoles(input)),
  isUserEffectivelySuperAdmin: jest.fn(async () => false),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

const enStrings: Record<string, string> = require('../../i18n/en.json')
const mockTranslator = (key: string, fallbackOrParams?: string | Record<string, any>, params?: Record<string, any>) => {
  const resolvedParams = typeof fallbackOrParams === 'object' ? fallbackOrParams : params
  let text = enStrings[key] || (typeof fallbackOrParams === 'string' ? fallbackOrParams : key)
  if (resolvedParams) {
    for (const [k, v] of Object.entries(resolvedParams)) {
      text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v))
    }
  }
  return text
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    dict: enStrings,
    t: mockTranslator,
    translate: mockTranslator,
  })),
}))

type RouteModule = typeof import('../rules/route')
let GET: RouteModule['GET']
let POST: RouteModule['POST']
let PUT: RouteModule['PUT']
let DELETE: RouteModule['DELETE']
let metadata: RouteModule['metadata']

const routeHandler = async () => new Response('{}')

function registerBusinessRuleRouteOptions() {
  registerModules([
    {
      id: 'business_rules',
      info: { title: 'Business Rules' },
      apis: [
        {
          path: '/api/business_rules/rules',
          handlers: { GET: routeHandler },
          docs: { methods: { GET: { summary: 'List business rules' } } },
        },
      ],
    },
  ] as any)
}

beforeAll(async () => {
  const routeModule = await import('../rules/route')
  GET = routeModule.GET
  POST = routeModule.POST
  PUT = routeModule.PUT
  DELETE = routeModule.DELETE
  metadata = routeModule.metadata
})

describe('Business Rules API - /api/business_rules/rules', () => {
  const validTenantId = '123e4567-e89b-12d3-a456-426614174000'
  const validOrgId = '223e4567-e89b-12d3-a456-426614174000'

  beforeEach(() => {
    mockCache.clearAll()
    jest.clearAllMocks()
    registerBusinessRuleRouteOptions()
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockAssertActorCanGrantRoles.mockResolvedValue(undefined)
    mockEm.find.mockImplementation(async (Entity: any, query: any) => {
      if (Entity?.name === 'Organization') return [{ id: validOrgId, descendantIds: [] }]
      if (Entity?.name === 'Role' && Array.isArray(query?.id?.$in)) {
        return query.id.$in.map((id: string) => ({ id, tenantId: validTenantId }))
      }
      return []
    })
    mockContainer.resolve.mockImplementation((token: string) => {
      if (token === 'em') return mockEm
      if (token === 'cache') return mockCache
      if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      return undefined
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      email: 'user@example.com',
      tenantId: validTenantId,
      orgId: validOrgId,
    })
  })

  async function primeRuleDiscoveryCache() {
    mockEm.find.mockResolvedValueOnce([])
    await ruleEngine.findApplicableRules(mockEm as any, {
      entityType: 'WorkOrder',
      eventType: 'created',
      tenantId: validTenantId,
      organizationId: validOrgId,
    }, { cache: mockCache })
    expect(mockEm.find.mock.calls.filter(([entity]) => entity.name === 'BusinessRule')).toHaveLength(1)
  }

  async function expectRuleDiscoveryCacheInvalidated() {
    mockEm.find.mockResolvedValueOnce([])
    await ruleEngine.findApplicableRules(mockEm as any, {
      entityType: 'WorkOrder',
      eventType: 'created',
      tenantId: validTenantId,
      organizationId: validOrgId,
    }, { cache: mockCache })
    expect(mockEm.find.mock.calls.filter(([entity]) => entity.name === 'BusinessRule')).toHaveLength(2)
  }

  describe('Metadata', () => {
    test('should have correct RBAC requirements', () => {
      expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['business_rules.view'] })
      expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['business_rules.manage'] })
      expect(metadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['business_rules.manage'] })
      expect(metadata.DELETE).toEqual({ requireAuth: true, requireFeatures: ['business_rules.manage'] })
    })
  })

  describe('GET - List rules', () => {
    test('should return 401 when not authenticated', async () => {
      mockGetAuthFromRequest.mockResolvedValue(null)

      const request = new Request('http://localhost:3000/api/business_rules/rules')
      const response = await GET(request)

      expect(response.status).toBe(401)
      const body = await response.json()
      expect(body.error).toBe('Unauthorized')
    })

    test('should return paginated list of rules', async () => {
      const mockRules = [
        {
          id: '123e4567-e89b-12d3-a456-426614174001',
          ruleId: 'RULE-001',
          ruleName: 'Test Rule 1',
          description: 'Description 1',
          ruleType: 'GUARD',
          ruleCategory: 'validation',
          entityType: 'WorkOrder',
          eventType: 'beforeSave',
          enabled: true,
          priority: 100,
          version: 1,
          effectiveFrom: new Date('2024-01-01'),
          effectiveTo: null,
          tenantId: 'tenant-123',
          organizationId: 'org-456',
          createdAt: new Date('2024-01-01'),
          updatedAt: new Date('2024-01-01'),
        },
      ]

      mockEm.findAndCount.mockResolvedValue([mockRules, 1])

      const request = new Request('http://localhost:3000/api/business_rules/rules?page=1&pageSize=50')
      const response = await GET(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.items).toHaveLength(1)
      expect(body.total).toBe(1)
      expect(body.totalPages).toBe(1)
      expect(body.items[0].ruleId).toBe('RULE-001')
    })

    test('should filter by enabled status', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new Request('http://localhost:3000/api/business_rules/rules?enabled=true')
      await GET(request)

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ enabled: true }),
        expect.anything()
      )
    })

    test('should filter by entityType', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new Request('http://localhost:3000/api/business_rules/rules?entityType=WorkOrder')
      await GET(request)

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ entityType: 'WorkOrder' }),
        expect.anything()
      )
    })

    test('should search by rule name', async () => {
      mockEm.findAndCount.mockResolvedValue([[], 0])

      const request = new Request('http://localhost:3000/api/business_rules/rules?search=validation')
      await GET(request)

      expect(mockEm.findAndCount).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ $or: [
          { ruleName: { $ilike: '%validation%' } },
          { ruleId: { $ilike: '%validation%' } },
        ] }),
        expect.anything()
      )
    })
  })

  describe('POST - Create rule', () => {
    test('should return 401 when not authenticated', async () => {
      mockGetAuthFromRequest.mockResolvedValue(null)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify({ ruleId: 'TEST-001', ruleName: 'Test' }),
      })
      const response = await POST(request)

      expect(response.status).toBe(401)
      const body = await response.json()
      expect(body.error).toBe('Unauthorized')
    })

    test('should reject malformed effective dates before creating a rule', async () => {
      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify({
          ruleId: 'RULE-NEW',
          ruleName: 'New Rule',
          ruleType: 'GUARD',
          entityType: 'WorkOrder',
          effectiveFrom: 'not-a-date',
          effectiveTo: 'not-a-date',
        }),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('effectiveFrom:')
      expect(body.error).toContain('effectiveTo:')
      expect(mockEm.create).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('should create a new rule', async () => {
      const newRule = {
        ruleId: 'RULE-NEW',
        ruleName: 'New Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
      }

      mockEm.create.mockReturnValue({ id: '223e4567-e89b-12d3-a456-426614174002', ...newRule })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(201)
      const body = await response.json()
      expect(body.id).toBe('223e4567-e89b-12d3-a456-426614174002')
      expect(mockEm.create).toHaveBeenCalled()
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should create a rule without conditionExpression', async () => {
      const newRule = {
        ruleId: 'RULE-NO-COND',
        ruleName: 'Rule Without Conditions',
        ruleType: 'VALIDATION',
        entityType: 'Customer',
        enabled: true,
        priority: 100,
        version: 1,
      }

      mockEm.create.mockReturnValue({ id: '323e4567-e89b-12d3-a456-426614174005', ...newRule, conditionExpression: null })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(201)
      const body = await response.json()
      expect(body.id).toBe('323e4567-e89b-12d3-a456-426614174005')
      expect(mockEm.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          conditionExpression: null,
          ruleId: 'RULE-NO-COND',
          tenantId: validTenantId,
          organizationId: validOrgId,
        })
      )
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should create a rule with explicit null conditionExpression', async () => {
      const newRule = {
        ruleId: 'RULE-NULL-COND',
        ruleName: 'Rule With Null Conditions',
        ruleType: 'ACTION',
        entityType: 'Order',
        conditionExpression: null,
      }

      mockEm.create.mockReturnValue({ id: '423e4567-e89b-12d3-a456-426614174006', ...newRule })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(201)
      const body = await response.json()
      expect(body.id).toBe('423e4567-e89b-12d3-a456-426614174006')
    })

    test('should return 400 for invalid rule data', async () => {
      const invalidRule = {
        ruleId: '',
        ruleName: 'Test',
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(invalidRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('Validation failed')
    })

    test('should inject tenantId and organizationId from auth', async () => {
      const newRule = {
        ruleId: 'RULE-NEW',
        ruleName: 'New Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
      }

      mockEm.create.mockReturnValue({ id: '223e4567-e89b-12d3-a456-426614174002', ...newRule })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      await POST(request)

      expect(mockEm.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tenantId: validTenantId,
          organizationId: validOrgId,
          createdBy: 'user-1',
        })
      )
    })

    test('should invalidate rule discovery cache after successful create', async () => {
      await primeRuleDiscoveryCache()

      const newRule = {
        ruleId: 'RULE-CACHE-CREATE',
        ruleName: 'Cache Create Rule',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
      }

      mockEm.create.mockReturnValue({
        id: '623e4567-e89b-12d3-a456-426614174008',
        ...newRule,
        tenantId: validTenantId,
        organizationId: validOrgId,
      })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(201)
      await expectRuleDiscoveryCacheInvalidated()
    })

    test('should return 500 with sanitized JSON error when flush fails', async () => {
      const newRule = {
        ruleId: 'RULE-DB-FAIL',
        ruleName: 'DB Failure Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
      }

      const rawDbError = new Error(
        'insert into "business_rules" ("id", "rule_id", "condition_expression") values ($1, $2, $3) - null value in column "condition_expression" of relation "business_rules" violates not-null constraint'
      )

      mockEm.create.mockReturnValue({ id: '523e4567-e89b-12d3-a456-426614174007', ...newRule })
      mockEm.flush.mockRejectedValue(rawDbError)
      mockLogger.error.mockClear()
      const consoleError = mockLogger.error

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error).toBe(enStrings['business_rules.errors.createFailed'])
      expect(body.error).not.toMatch(/insert into|null value|not-null constraint|condition_expression|relation ".+"/i)
      expect(consoleError).toHaveBeenCalled()
      consoleError.mockRestore()
    })

    test('returns a scoped field conflict without exposing a concurrent duplicate create error', async () => {
      const newRule = {
        ruleId: 'QA_DUP_1',
        ruleName: 'Duplicate Rule',
        ruleType: 'ACTION',
        entityType: 'QaDup',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
      }

      const uniqueViolation = Object.assign(
        new Error(
          'duplicate key value violates unique constraint "business_rules_rule_id_tenant_id_unique"'
        ),
        { code: '23505' }
      )

      mockEm.create.mockReturnValue({ id: '723e4567-e89b-12d3-a456-426614174009', ...newRule })
      mockEm.findOne.mockResolvedValueOnce({ id: '723e4567-e89b-12d3-a456-426614174010', deletedAt: null })
      mockEm.flush.mockRejectedValue(uniqueViolation)
      mockLogger.error.mockClear()

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(409)
      const body = await response.json()
<<<<<<< HEAD
      expect(body.error).toContain('QA_DUP_1')
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    test('should return 409 when reusing the Rule ID of a soft-deleted rule', async () => {
=======
      expect(body.error).toBe(
        enStrings['business_rules.errors.duplicateRuleId'].replace('{{ruleId}}', 'QA_DUP_1')
      )
      expect(body.fieldErrors).toEqual({ ruleId: body.error })
      expect(mockEm.findOne).toHaveBeenLastCalledWith(
        expect.anything(),
        { ruleId: 'QA_DUP_1', tenantId: validTenantId, organizationId: validOrgId },
        { fields: ['id', 'deletedAt'], orderBy: { deletedAt: QueryOrder.ASC_NULLS_FIRST } },
      )
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    test('returns a deleted-ID conflict when a legacy tenant-wide constraint rejects reuse on create', async () => {
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      const newRule = {
        ruleId: 'QA_DUP_1',
        ruleName: 'Rule After Delete',
        ruleType: 'ACTION',
        entityType: 'QaDup',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
      }

      const uniqueViolation = Object.assign(
        new Error(
          'duplicate key value violates unique constraint "business_rules_rule_id_tenant_id_unique"'
        ),
        { code: '23505' }
      )

      mockEm.create.mockReturnValue({ id: '823e4567-e89b-12d3-a456-426614174010', ...newRule })
      mockEm.flush.mockRejectedValue(uniqueViolation)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(409)
      const body = await response.json()
<<<<<<< HEAD
      expect(body.error).not.toBe(enStrings['business_rules.errors.createFailed'])
=======
      const expected = enStrings['business_rules.errors.duplicateDeletedRuleId'].replace('{{ruleId}}', 'QA_DUP_1')
      expect(body.error).toBe(expected)
      expect(body.error).not.toBe(enStrings['business_rules.errors.duplicateRuleId'].replace('{{ruleId}}', 'QA_DUP_1'))
      expect(body.fieldErrors).toEqual({ ruleId: expected })
      expect(mockEm.findOne).toHaveBeenCalledWith(
        expect.anything(),
        { ruleId: 'QA_DUP_1', tenantId: validTenantId, organizationId: validOrgId },
        { fields: ['id', 'deletedAt'], orderBy: { deletedAt: QueryOrder.ASC_NULLS_FIRST } },
      )
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    test('should still return 409 and log warning if deleted-rule conflict lookup fails', async () => {
      const newRule = {
        ruleId: 'QA_DUP_LOOKUP_FAIL',
        ruleName: 'Lookup Fail Rule',
        ruleType: 'ACTION',
        entityType: 'QaDup',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
      }

      const uniqueViolation = Object.assign(
        new Error(
          'duplicate key value violates unique constraint "business_rules_rule_id_tenant_id_unique"'
        ),
        { code: '23505', constraint: 'business_rules_rule_id_tenant_id_unique' }
      )

      mockEm.create.mockReturnValue({ id: '823e4567-e89b-12d3-a456-426614174011', ...newRule })
      mockEm.flush.mockRejectedValueOnce(uniqueViolation)
      mockEm.findOne.mockRejectedValueOnce(new Error('lookup timeout'))
      mockLogger.warn.mockClear()
      mockLogger.error.mockClear()

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(409)
      const body = await response.json()
      const expected = enStrings['business_rules.errors.duplicateRuleId'].replace('{{ruleId}}', 'QA_DUP_LOOKUP_FAIL')
      expect(body.error).toBe(expected)
      expect(body.fieldErrors).toEqual({ ruleId: expected })
      expect(mockLogger.warn).toHaveBeenCalled()
      expect(mockLogger.error).not.toHaveBeenCalled()
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    })
  })

  describe('PUT - Update rule', () => {
    test('should return 401 when not authenticated', async () => {
      mockGetAuthFromRequest.mockResolvedValue(null)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({ id: 'rule-1', ruleName: 'Updated' }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(401)
      const body = await response.json()
      expect(body.error).toBe('Unauthorized')
    })

    test('should reject malformed effective dates before updating a rule', async () => {
      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: '123e4567-e89b-12d3-a456-426614174001',
          effectiveFrom: 'not-a-date',
          effectiveTo: 'not-a-date',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('effectiveFrom:')
      expect(body.error).toContain('effectiveTo:')
      expect(mockEm.assign).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('should update an existing rule and preserve omitted effective dates', async () => {
      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        ruleName: 'Original Name',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        effectiveFrom: new Date('2026-01-29T00:00:00.000Z'),
        effectiveTo: new Date('2026-12-31T00:00:00.000Z'),
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      mockEm.findOne.mockResolvedValue(existingRule)
      mockEm.assign.mockImplementation((target: any, data: any) => Object.assign(target, data))
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: '123e4567-e89b-12d3-a456-426614174001',
          ruleName: 'Updated Name',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.ok).toBe(true)
      expect(mockEm.findOne).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id: '123e4567-e89b-12d3-a456-426614174001',
          tenantId: validTenantId,
          organizationId: validOrgId,
        })
      )
      expect(mockEm.assign).toHaveBeenCalledWith(existingRule, {
        id: existingRule.id,
        ruleName: 'Updated Name',
      })
      expect(existingRule.effectiveFrom).toEqual(new Date('2026-01-29T00:00:00.000Z'))
      expect(existingRule.effectiveTo).toEqual(new Date('2026-12-31T00:00:00.000Z'))
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should return 404 if rule not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: '999e4567-e89b-12d3-a456-999999999999',
          ruleName: 'Updated',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(404)
      const body = await response.json()
      expect(body.error).toBe('Rule not found')
    })

    test('should return 400 if id is missing', async () => {
      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          ruleName: 'Updated',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('Rule id is required')
    })

    test('should return 500 with sanitized JSON error when flush fails', async () => {
      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        ruleName: 'Original Name',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      mockEm.findOne.mockResolvedValue(existingRule)
      mockEm.assign.mockImplementation((target: any, data: any) => Object.assign(target, data))
      mockEm.flush.mockRejectedValue(
        new Error('update "business_rules" set "condition_expression" = $1 - null value violates not-null constraint')
      )
      mockLogger.error.mockClear()
      const consoleError = mockLogger.error

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: '123e4567-e89b-12d3-a456-426614174001',
          ruleName: 'Updated',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error).toBe(enStrings['business_rules.errors.updateFailed'])
      expect(body.error).not.toMatch(/update "business_rules"|null value|not-null constraint|condition_expression/i)
      expect(consoleError).toHaveBeenCalled()
      consoleError.mockRestore()
    })

<<<<<<< HEAD
=======
    test('should return 409 with fieldErrors.ruleId when renaming to an existing active Rule ID', async () => {
      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        ruleName: 'Original Name',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      const uniqueViolation = Object.assign(
        new Error(
          'duplicate key value violates unique constraint "business_rules_rule_id_tenant_id_unique"'
        ),
        { code: '23505', constraint: 'business_rules_rule_id_tenant_id_unique' }
      )

      mockEm.findOne
        .mockResolvedValueOnce(existingRule)
        .mockResolvedValueOnce({
          id: '123e4567-e89b-12d3-a456-426614174099',
          ruleId: 'RULE-TAKEN',
          tenantId: validTenantId,
          deletedAt: null,
        })
      mockEm.assign.mockImplementation((target: any, data: any) => Object.assign(target, data))
      mockEm.flush.mockRejectedValueOnce(uniqueViolation)
      mockLogger.error.mockClear()

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: existingRule.id,
          ruleId: 'RULE-TAKEN',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(409)
      const body = await response.json()
      const expected = enStrings['business_rules.errors.duplicateRuleId'].replace('{{ruleId}}', 'RULE-TAKEN')
      expect(body.error).toBe(expected)
      expect(body.fieldErrors).toEqual({ ruleId: expected })
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    test('returns a deleted-ID conflict when a legacy tenant-wide constraint rejects reuse on rename', async () => {
      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        ruleName: 'Original Name',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      const uniqueViolation = Object.assign(
        new Error(
          'duplicate key value violates unique constraint "business_rules_rule_id_tenant_id_unique"'
        ),
        { code: '23505', constraint: 'business_rules_rule_id_tenant_id_unique' }
      )

      mockEm.findOne
        .mockResolvedValueOnce(existingRule)
        .mockResolvedValueOnce({
          id: '123e4567-e89b-12d3-a456-426614174098',
          ruleId: 'RULE-DELETED',
          tenantId: validTenantId,
          deletedAt: new Date('2026-10-15T00:00:00.000Z'),
        })
      mockEm.assign.mockImplementation((target: any, data: any) => Object.assign(target, data))
      mockEm.flush.mockRejectedValueOnce(uniqueViolation)
      mockLogger.error.mockClear()

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: existingRule.id,
          ruleId: 'RULE-DELETED',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(409)
      const body = await response.json()
      const expected = enStrings['business_rules.errors.duplicateDeletedRuleId'].replace('{{ruleId}}', 'RULE-DELETED')
      expect(body.error).toBe(expected)
      expect(body.fieldErrors).toEqual({ ruleId: expected })
      expect(mockEm.findOne).toHaveBeenLastCalledWith(
        expect.anything(),
        {
          ruleId: 'RULE-DELETED',
          tenantId: validTenantId,
          organizationId: validOrgId,
          id: { $ne: existingRule.id },
        },
        { fields: ['id', 'deletedAt'], orderBy: { deletedAt: QueryOrder.ASC_NULLS_FIRST } },
      )
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    test('should keep 500 when an unrelated unique constraint fails on update', async () => {
      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        ruleName: 'Original Name',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      const unrelatedUniqueViolation = Object.assign(
        new Error('duplicate key value violates unique constraint "business_rules_pkey"'),
        { code: '23505', constraint: 'business_rules_pkey' }
      )

      mockEm.findOne.mockResolvedValueOnce(existingRule)
      mockEm.assign.mockImplementation((target: any, data: any) => Object.assign(target, data))
      mockEm.flush.mockRejectedValueOnce(unrelatedUniqueViolation)
      mockLogger.error.mockClear()

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: existingRule.id,
          ruleId: 'RULE-OTHER',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error).toBe(enStrings['business_rules.errors.updateFailed'])
      expect(mockLogger.error).toHaveBeenCalled()
    })

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    test('should toggle enabled state via PUT', async () => {
      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        enabled: true,
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      mockEm.findOne.mockResolvedValue(existingRule)
      mockEm.assign.mockImplementation((target: any, data: any) => Object.assign(target, data))
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: '123e4567-e89b-12d3-a456-426614174001',
          enabled: false,
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.ok).toBe(true)
      expect(existingRule.enabled).toBe(false)
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should invalidate rule discovery cache after successful update', async () => {
      await primeRuleDiscoveryCache()

      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        ruleName: 'Original Name',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      mockEm.findOne.mockResolvedValue(existingRule)
      mockEm.assign.mockImplementation((target: any, data: any) => Object.assign(target, data))
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: '123e4567-e89b-12d3-a456-426614174001',
          ruleName: 'Updated Name',
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(200)
      await expectRuleDiscoveryCacheInvalidated()
    })
  })

  describe('DELETE - Delete rule', () => {
    test('should return 401 when not authenticated', async () => {
      mockGetAuthFromRequest.mockResolvedValue(null)

      const request = new Request('http://localhost:3000/api/business_rules/rules?id=rule-1', {
        method: 'DELETE',
      })
      const response = await DELETE(request)

      expect(response.status).toBe(401)
      const body = await response.json()
      expect(body.error).toBe('Unauthorized')
    })

    test('should soft delete a rule', async () => {
      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      mockEm.findOne.mockResolvedValue(existingRule)
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules?id=rule-1', {
        method: 'DELETE',
      })
      const response = await DELETE(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.ok).toBe(true)
      expect(existingRule.deletedAt).toBeInstanceOf(Date)
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should invalidate rule discovery cache after successful delete', async () => {
      await primeRuleDiscoveryCache()

      const existingRule = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        ruleId: 'RULE-001',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
      }

      mockEm.findOne.mockResolvedValue(existingRule)
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules?id=rule-1', {
        method: 'DELETE',
      })
      const response = await DELETE(request)

      expect(response.status).toBe(200)
      await expectRuleDiscoveryCacheInvalidated()
    })

    test('should return 404 if rule not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const request = new Request('http://localhost:3000/api/business_rules/rules?id=nonexistent', {
        method: 'DELETE',
      })
      const response = await DELETE(request)

      expect(response.status).toBe(404)
      const body = await response.json()
      expect(body.error).toBe('Rule not found')
    })

    test('should return 400 if id is missing', async () => {
      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'DELETE',
      })
      const response = await DELETE(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('Rule id is required')
    })
  })

  describe('Validation - Condition Expressions', () => {
    test('should reject deeply nested condition expressions (depth > 10)', async () => {
      const deeplyNested = {
        operator: 'AND',
        rules: [{
          operator: 'AND',
          rules: [{
            operator: 'AND',
            rules: [{
              operator: 'AND',
              rules: [{
                operator: 'AND',
                rules: [{
                  operator: 'AND',
                  rules: [{
                    operator: 'AND',
                    rules: [{
                      operator: 'AND',
                      rules: [{
                        operator: 'AND',
                        rules: [{
                          operator: 'AND',
                          rules: [{
                            operator: 'AND',
                            rules: [{ field: 'test', operator: '=', value: 'test' }]
                          }]
                        }]
                      }]
                    }]
                  }]
                }]
              }]
            }]
          }]
        }]
      }

      const newRule = {
        ruleId: 'RULE-DEEP',
        ruleName: 'Deep Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: deeplyNested,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('safety limits')
    })

    test('should reject condition with invalid field path', async () => {
      const invalidCondition = {
        field: '123invalid',  // Field paths cannot start with numbers
        operator: '=',
        value: 'test'
      }

      const newRule = {
        ruleId: 'RULE-INVALID-FIELD',
        ruleName: 'Invalid Field Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: invalidCondition,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('Invalid')
    })

    test('should reject condition with invalid operator', async () => {
      const invalidCondition = {
        field: 'status',
        operator: 'IdasdaN',  // Invalid operator
        value: ['ACTIVE', 'PENDING']
      }

      const newRule = {
        ruleId: 'RULE-INVALID-OPERATOR',
        ruleName: 'Invalid Operator Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: invalidCondition,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('Invalid comparison operator')
      expect(body.error).toContain('IdasdaN')
    })

    test('should reject condition group without rules', async () => {
      const emptyGroup = {
        operator: 'AND',
        rules: []
      }

      const newRule = {
        ruleId: 'RULE-EMPTY',
        ruleName: 'Empty Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: emptyGroup,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('at least one rule')
    })

    test('should accept valid condition expression', async () => {
      const validCondition = {
        operator: 'AND',
        rules: [
          { field: 'status', operator: '=', value: 'ACTIVE' },
          { field: 'priority', operator: '>', value: 5 }
        ]
      }

      const newRule = {
        ruleId: 'RULE-VALID',
        ruleName: 'Valid Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: validCondition,
      }

      mockEm.create.mockReturnValue({ id: '223e4567-e89b-12d3-a456-426614174003', ...newRule })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(201)
    })
  })

  describe('Validation - Actions', () => {
    test('should reject action with missing required config fields', async () => {
      const invalidActions = [
        { type: 'NOTIFY', config: {} }  // Missing 'message' and 'recipients'
      ]

      const newRule = {
        ruleId: 'RULE-INVALID-ACTION',
        ruleName: 'Invalid Action Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
        successActions: invalidActions,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('message')
    })

    test('should reject action with invalid type', async () => {
      const invalidActions = [
        { type: 'INVALID_ACTION_TYPE', config: {} }
      ]

      const newRule = {
        ruleId: 'RULE-INVALID-TYPE',
        ruleName: 'Invalid Type Rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
        successActions: invalidActions,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('Unknown action type')
    })

    test('should accept valid actions', async () => {
      const validActions = [
        { type: 'LOG', config: { message: 'Rule triggered' } },
        { type: 'SET_FIELD', config: { field: 'status', value: 'APPROVED' } }
      ]

      const newRule = {
        ruleId: 'RULE-VALID-ACTIONS',
        ruleName: 'Valid Actions Rule',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
        successActions: validActions,
      }

      mockEm.create.mockReturnValue({ id: '223e4567-e89b-12d3-a456-426614174004', ...newRule })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(201)
    })

    test('should validate failureActions separately', async () => {
      const invalidFailureActions = [
        { type: 'CALL_WEBHOOK', config: {} }  // Missing 'url'
      ]

      const newRule = {
        ruleId: 'RULE-INVALID-FAILURE',
        ruleName: 'Invalid Failure Actions',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
        successActions: [{ type: 'LOG', config: { message: 'Success' } }],
        failureActions: invalidFailureActions,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('url')
    })

    test('should accept CALL_OPEN_MERCATO with endpoint, method, and API key profile', async () => {
      const openMercatoAction = {
        type: 'CALL_OPEN_MERCATO',
        config: {
          endpoint: '/api/business_rules/rules',
          method: 'GET',
          apiKeyId: '123e4567-e89b-12d3-a456-426614174010',
          body: { source: 'test' },
        },
      }

      const newRule = {
        ruleId: 'RULE-CALL-OM',
        ruleName: 'Call OpenMercato',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
        successActions: [openMercatoAction],
      }

      mockEm.findOne.mockImplementation(async (Entity: any) => {
        if (Entity?.name === 'ApiKey') {
          return {
            id: '123e4567-e89b-12d3-a456-426614174010',
            tenantId: validTenantId,
            organizationId: validOrgId,
            rolesJson: ['role-1'],
            expiresAt: null,
            deletedAt: null,
          }
        }
        return null
      })
      mockEm.create.mockReturnValue({ id: '223e4567-e89b-12d3-a456-426614174004', ...newRule, tenantId: validTenantId, organizationId: validOrgId })
      mockEm.flush.mockResolvedValue(undefined)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(201)
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
        'user-1',
        ['api_keys.create'],
        { tenantId: validTenantId, organizationId: validOrgId },
      )
    })

    test('should reject CALL_OPEN_MERCATO with missing required config fields without treating it as CALL_WEBHOOK', async () => {
      const newRule = {
        ruleId: 'RULE-CALL-OM-MISSING',
        ruleName: 'Call OpenMercato Missing',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
        successActions: [{ type: 'CALL_OPEN_MERCATO', config: {} }],
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('endpoint')
      expect(body.error).toContain('method')
      expect(body.error).toContain('apiKeyId')
      expect(body.error).not.toContain('url')
    })

    test('should reject CALL_OPEN_MERCATO when the selected API key profile is unavailable', async () => {
      const newRule = {
        ruleId: 'RULE-CALL-OM-UNKNOWN-KEY',
        ruleName: 'Call OpenMercato Unknown Key',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
        successActions: [
          {
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/business_rules/rules',
              method: 'GET',
              apiKeyId: '123e4567-e89b-12d3-a456-426614174099',
            },
          },
        ],
      }

      mockEm.findOne.mockResolvedValue(null)

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('selected API key profile is not available')
    })

    test('should reject CALL_OPEN_MERCATO when the API key profile id is malformed', async () => {
      const newRule = {
        ruleId: 'RULE-CALL-OM-MALFORMED-KEY',
        ruleName: 'Call OpenMercato Malformed Key',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
        successActions: [
          {
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/business_rules/rules',
              method: 'GET',
              apiKeyId: 'not-a-uuid',
            },
          },
        ],
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('selected API key profile is not available')
      expect(mockEm.findOne).not.toHaveBeenCalled()
    })

    test('should require api_keys.create when configuring CALL_OPEN_MERCATO', async () => {
      mockUserHasAllFeatures.mockResolvedValue(false)

      const newRule = {
        ruleId: 'RULE-CALL-OM-FORBIDDEN',
        ruleName: 'Call OpenMercato Forbidden',
        ruleType: 'ACTION',
        entityType: 'WorkOrder',
        conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
        successActions: [
          {
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/business_rules/rules',
              method: 'GET',
              apiKeyId: '123e4567-e89b-12d3-a456-426614174010',
            },
          },
        ],
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify(newRule),
      })
      const response = await POST(request)

      expect(response.status).toBe(403)
      const body = await response.json()
      expect(body.requiredFeatures).toEqual(['api_keys.create'])
    })
  })

  describe('Validation - PUT/Update', () => {
    test('should validate condition expression on update', async () => {
      const invalidCondition = {
        field: '',  // Empty field path
        operator: '=',
        value: 'test'
      }

      const updateData = {
        id: '123e4567-e89b-12d3-a456-426614174000',
        conditionExpression: invalidCondition,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify(updateData),
      })
      const response = await PUT(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('Invalid')
    })

    test('should validate actions on update', async () => {
      const invalidActions = [
        { type: 'EMIT_EVENT', config: {} }  // Missing 'eventName'
      ]

      const updateData = {
        id: '123e4567-e89b-12d3-a456-426614174000',
        successActions: invalidActions,
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify(updateData),
      })
      const response = await PUT(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('eventName')
    })

    test('should reject unavailable CALL_OPEN_MERCATO API key profile on update', async () => {
      mockEm.findOne.mockImplementation(async (Entity: any) => {
        if (Entity?.name === 'ApiKey') return null
        return {
          id: '123e4567-e89b-12d3-a456-426614174000',
          ruleId: 'RULE-OM-UPDATE',
          tenantId: validTenantId,
          organizationId: validOrgId,
          deletedAt: null,
        }
      })

      const updateData = {
        id: '123e4567-e89b-12d3-a456-426614174000',
        successActions: [
          {
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/business_rules/rules',
              method: 'GET',
              apiKeyId: '123e4567-e89b-12d3-a456-426614174099',
            },
          },
        ],
      }

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify(updateData),
      })
      const response = await PUT(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('selected API key profile is not available')
    })

    test('should require api_keys.create to update a rule that already has a CALL_OPEN_MERCATO action', async () => {
      mockUserHasAllFeatures.mockResolvedValue(false)
      mockEm.findOne.mockImplementation(async () => ({
        id: '123e4567-e89b-12d3-a456-426614174000',
        ruleId: 'RULE-OM-STORED',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
        successActions: [
          {
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/business_rules/rules',
              method: 'GET',
              apiKeyId: '123e4567-e89b-12d3-a456-426614174010',
            },
          },
        ],
        failureActions: null,
      }))

      const request = new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: '123e4567-e89b-12d3-a456-426614174000',
          entityType: 'Order',
          eventType: 'afterCreate',
          enabled: true,
        }),
      })
      const response = await PUT(request)

      expect(response.status).toBe(403)
      const body = await response.json()
      expect(body.requiredFeatures).toEqual(['api_keys.create'])
      expect(mockEm.flush).not.toHaveBeenCalled()
    })
  })

  describe('PUT - effective window checked against the stored rule', () => {
    const ruleId = '123e4567-e89b-12d3-a456-426614174020'
    const effectiveToBeforeFromError = `Validation failed: effectiveTo: ${enStrings['business_rules.rules.form.errors.effectiveToBeforeFrom']}`

    function primeStoredRule(effectiveFrom: Date | null, effectiveTo: Date | null) {
      const storedRule: {
        id: string
        ruleId: string
        ruleName: string
        ruleType: string
        entityType: string
        tenantId: string
        organizationId: string
        deletedAt: Date | null
        successActions: unknown
        failureActions: unknown
        effectiveFrom: Date | null
        effectiveTo: Date | null
      } = {
        id: ruleId,
        ruleId: 'RULE-WINDOW',
        ruleName: 'Window rule',
        ruleType: 'GUARD',
        entityType: 'WorkOrder',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
        successActions: null,
        failureActions: null,
        effectiveFrom,
        effectiveTo,
      }
      mockEm.findOne.mockResolvedValue(storedRule)
      mockEm.assign.mockImplementation((target: object, data: object) => Object.assign(target, data))
      mockEm.flush.mockResolvedValue(undefined)
      return storedRule
    }

    async function putRule(patch: Record<string, unknown>) {
      return PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({ id: ruleId, ...patch }),
      }))
    }

    test('rejects an effectiveFrom-only patch that moves the start past the stored end', async () => {
      const storedRule = primeStoredRule(new Date('2026-01-01T00:00:00.000Z'), new Date('2026-02-01T00:00:00.000Z'))

      const response = await putRule({ effectiveFrom: '2026-03-01T00:00:00.000Z' })

      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe(effectiveToBeforeFromError)
      expect(mockEm.assign).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(storedRule.effectiveFrom).toEqual(new Date('2026-01-01T00:00:00.000Z'))
    })

    test('rejects an effectiveTo-only patch that moves the end before the stored start', async () => {
      primeStoredRule(new Date('2026-03-01T00:00:00.000Z'), new Date('2026-04-01T00:00:00.000Z'))

      const response = await putRule({ effectiveTo: '2026-02-01T00:00:00.000Z' })

      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe(effectiveToBeforeFromError)
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('rejects a one-sided patch that makes the window zero-length', async () => {
      primeStoredRule(new Date('2026-01-01T00:00:00.000Z'), new Date('2026-02-01T00:00:00.000Z'))

      const response = await putRule({ effectiveFrom: '2026-02-01T00:00:00.000Z' })

      expect(response.status).toBe(400)
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('accepts a one-sided patch that keeps the window ordered', async () => {
      const storedRule = primeStoredRule(new Date('2026-01-01T00:00:00.000Z'), new Date('2026-02-01T00:00:00.000Z'))

      const response = await putRule({ effectiveFrom: '2026-01-15T00:00:00.000Z' })

      expect(response.status).toBe(200)
      expect(mockEm.flush).toHaveBeenCalled()
      expect(storedRule.effectiveFrom).toEqual(new Date('2026-01-15T00:00:00.000Z'))
      expect(storedRule.effectiveTo).toEqual(new Date('2026-02-01T00:00:00.000Z'))
    })

    test('accepts clearing the stored end with null', async () => {
      const storedRule = primeStoredRule(new Date('2026-03-01T00:00:00.000Z'), new Date('2026-04-01T00:00:00.000Z'))

      const response = await putRule({ effectiveTo: null })

      expect(response.status).toBe(200)
      expect(storedRule.effectiveTo).toBeNull()
    })

    test('still saves a patch that leaves both dates alone on a rule stored with an inverted window', async () => {
      const storedRule = primeStoredRule(new Date('2026-03-01T00:00:00.000Z'), new Date('2026-02-01T00:00:00.000Z'))

      const response = await putRule({ ruleName: 'Renamed' })

      expect(response.status).toBe(200)
      expect(storedRule.ruleName).toBe('Renamed')
    })

    test('checks CALL_OPEN_MERCATO configurator authorization before validating stored effective dates', async () => {
      mockUserHasAllFeatures.mockResolvedValueOnce(false)
      const storedRule = primeStoredRule(new Date('2026-01-01T00:00:00.000Z'), new Date('2026-02-01T00:00:00.000Z'))
      storedRule.successActions = [
        {
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'GET',
            apiKeyId: '123e4567-e89b-42d3-a456-426614174010',
          },
        },
      ]

      const response = await putRule({ effectiveFrom: '2026-03-01T00:00:00.000Z' })

      expect(response.status).toBe(403)
      expect(mockEm.assign).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
    })
  })

  describe('CALL_OPEN_MERCATO API key profile grant ceiling', () => {
    const privilegedKeyId = '123e4567-e89b-42d3-a456-426614174077'
    const ruleId = '123e4567-e89b-42d3-a456-426614174000'
    const privilegedAction = {
      type: 'CALL_OPEN_MERCATO',
      config: {
        endpoint: '/api/business_rules/rules',
        method: 'GET',
        apiKeyId: privilegedKeyId,
      },
    }
    const privilegedKey = {
      id: privilegedKeyId,
      name: 'Privileged integration key',
      tenantId: validTenantId,
      organizationId: validOrgId,
      rolesJson: ['role-superadmin'],
      expiresAt: null,
      deletedAt: null,
    }

    function denyGrant() {
      mockAssertActorCanGrantRoles.mockImplementation(async () => {
        const { forbidden } = jest.requireActual('@open-mercato/shared/lib/crud/errors') as typeof import('@open-mercato/shared/lib/crud/errors')
        throw forbidden('Not allowed to grant')
      })
    }

    function storedRule(overrides: Record<string, unknown> = {}) {
      return {
        id: ruleId,
        ruleId: 'RULE-OM-PRIVILEGED',
        tenantId: validTenantId,
        organizationId: validOrgId,
        deletedAt: null,
        createdBy: 'superadmin-user',
        updatedBy: null,
        successActions: [privilegedAction],
        failureActions: null,
        ...overrides,
      }
    }

    test('POST rejects a profile whose roles the author cannot grant', async () => {
      denyGrant()
      mockEm.findOne.mockImplementation(async (Entity: any) => (Entity?.name === 'ApiKey' ? privilegedKey : null))

      const response = await POST(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'POST',
        body: JSON.stringify({
          ruleId: 'RULE-OM-BORROW',
          ruleName: 'Borrow privileged roles',
          ruleType: 'ACTION',
          entityType: 'WorkOrder',
          conditionExpression: { field: 'status', operator: '=', value: 'PENDING' },
          successActions: [privilegedAction],
        }),
      }))

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('roles you cannot grant')
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockAssertActorCanGrantRoles).toHaveBeenCalledWith(expect.objectContaining({
        actorUserId: 'user-1',
        tenantId: validTenantId,
        requireBoundRbac: true,
        roles: [expect.objectContaining({ id: 'role-superadmin' })],
      }))
    })

    test('POST rejects AI session and one-time keys as profiles', async () => {
      for (const reservedKey of [
        { ...privilegedKey, name: '__session_abc__', sessionToken: 'sess_abc' },
        { ...privilegedKey, name: '__onetime__' },
        { ...privilegedKey, name: '__business_rule_RULE-1__' },
      ]) {
        mockEm.findOne.mockImplementation(async (Entity: any) => (Entity?.name === 'ApiKey' ? reservedKey : null))
        const response = await POST(new Request('http://localhost:3000/api/business_rules/rules', {
          method: 'POST',
          body: JSON.stringify({
            ruleId: 'RULE-OM-RESERVED',
            ruleName: 'Reserved key',
            ruleType: 'ACTION',
            entityType: 'WorkOrder',
            successActions: [privilegedAction],
          }),
        }))
        expect(response.status).toBe(400)
        const body = await response.json()
        expect(body.error).toContain('selected API key profile is not available')
      }
    })

    test('PUT rejects a condition-only edit of a stored privileged action by an author who cannot grant its roles', async () => {
      denyGrant()
      mockEm.findOne.mockImplementation(async (Entity: any) => (Entity?.name === 'ApiKey' ? privilegedKey : storedRule()))

      const response = await PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({
          id: ruleId,
          conditionExpression: { field: 'status', operator: '=', value: 'ANY' },
        }),
      }))

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('roles you cannot grant')
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('PUT still lets an author who cannot grant the roles disable the rule', async () => {
      denyGrant()
      const rule = storedRule()
      mockEm.findOne.mockImplementation(async (Entity: any) => (Entity?.name === 'ApiKey' ? privilegedKey : rule))
      mockEm.flush.mockResolvedValue(undefined)

      const response = await PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({ id: ruleId, enabled: false }),
      }))

      expect(response.status).toBe(200)
      expect(mockAssertActorCanGrantRoles).not.toHaveBeenCalled()
    })

    test('PUT treats a full edit-form payload that only switches the rule off as a disable', async () => {
      denyGrant()
      const effectiveFrom = new Date('2026-01-01T00:00:00.000Z')
      const rule = storedRule({
        ruleName: 'Privileged lookup',
        enabled: true,
        priority: 100,
        conditionExpression: { operator: 'AND', rules: [{ value: 'ACTIVE', operator: '=', field: 'status' }] },
        effectiveFrom,
      })
      mockEm.findOne.mockImplementation(async (Entity: any) => (Entity?.name === 'ApiKey' ? privilegedKey : rule))
      mockEm.flush.mockResolvedValue(undefined)
      const formPayload = {
        id: ruleId,
        ruleId: 'RULE-OM-PRIVILEGED',
        ruleName: 'Privileged lookup',
        conditionExpression: { operator: 'AND', rules: [{ field: 'status', operator: '=', value: 'ACTIVE' }] },
        successActions: [{ config: { apiKeyId: privilegedKeyId, method: 'GET', endpoint: '/api/business_rules/rules' }, type: 'CALL_OPEN_MERCATO' }],
        failureActions: null,
        priority: 100,
        effectiveFrom: effectiveFrom.toISOString(),
        enabled: false,
      }

      const disableResponse = await PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify(formPayload),
      }))
      expect(disableResponse.status).toBe(200)
      expect(mockAssertActorCanGrantRoles).not.toHaveBeenCalled()

      const renameResponse = await PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({ ...formPayload, ruleName: 'Renamed while disabling' }),
      }))
      expect(renameResponse.status).toBe(400)
      expect((await renameResponse.json()).error).toContain('roles you cannot grant')
    })

    test('PUT allows an unrelated edit of a rule with a stale endpoint outside the explicit exclusions', async () => {
      const rule = storedRule({
        successActions: [{ ...privilegedAction, config: { ...privilegedAction.config, endpoint: '/api/removed/endpoint' } }],
      })
      mockEm.findOne.mockImplementation(async (Entity: any) => (Entity?.name === 'ApiKey' ? privilegedKey : rule))
      mockEm.flush.mockResolvedValue(undefined)

      const response = await PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({ id: ruleId, ruleName: 'Renamed rule' }),
      }))

      expect(response.status).toBe(200)
      expect(mockAssertActorCanGrantRoles).toHaveBeenCalledTimes(1)
    })

    test.each(['/api/auth/login', '/api/business_rules/execute'])('PUT refuses to retain %s and allows disabling or removing the action', async (endpoint) => {
      const excludedAction = {
        ...privilegedAction,
        config: { ...privilegedAction.config, endpoint, method: 'POST' },
      }
      const rule = storedRule({ enabled: true, successActions: [excludedAction] })
      mockEm.findOne.mockImplementation(async (Entity: { name?: string }) => (Entity?.name === 'ApiKey' ? privilegedKey : rule))
      mockEm.flush.mockResolvedValue(undefined)

      const update = (changes: Record<string, unknown>) => PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({ id: ruleId, ...changes }),
      }))

      const renameResponse = await update({ ruleName: 'Renamed rule' })
      expect(renameResponse.status).toBe(400)
      expect((await renameResponse.json()).error).toContain('selected OpenMercato endpoint is not available')
      expect(mockEm.flush).not.toHaveBeenCalled()

      expect((await update({ enabled: false, successActions: [excludedAction] })).status).toBe(200)
      expect((await update({ successActions: [] })).status).toBe(200)
    })

    test('PUT records the saving user as the rule author', async () => {
      const rule = storedRule({ updatedBy: 'previous-editor' })
      mockEm.findOne.mockImplementation(async (Entity: any) => (Entity?.name === 'ApiKey' ? privilegedKey : rule))
      mockEm.flush.mockResolvedValue(undefined)

      const response = await PUT(new Request('http://localhost:3000/api/business_rules/rules', {
        method: 'PUT',
        body: JSON.stringify({ id: ruleId, priority: 5 }),
      }))

      expect(response.status).toBe(200)
      expect(rule.updatedBy).toBe('user-1')
      expect(mockAssertActorCanGrantRoles).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: 'user-1' }))
    })
  })
})
