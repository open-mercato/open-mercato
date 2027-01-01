import { afterEach, beforeEach, describe, test, expect, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { BusinessRule } from '../../data/entities'
import type { RbacService } from '../../../auth/services/rbacService'
import { createTransactionalEntityManagerDouble } from '../../../../test-utils/transactionalEntityManagerDouble'
import {
  buildSafeTemplateContext,
  executeAction,
  interpolateMessage,
  type ActionContext,
  type AllowTransitionResult,
  type BlockTransitionResult,
  type CallWebhookResult,
  type LogResult,
  type NotifyResult,
  type SetFieldResult,
  type ShowErrorResult,
  type ShowInfoResult,
  type ShowWarningResult,
} from '../action-executor'
import { evaluateExpression, type EvaluationContext } from '../expression-evaluator'
import { executeRuleById, executeRuleByRuleId, executeRules } from '../rule-engine'

const mockAssertActorCanGrantRoles = jest.fn(async (_input: unknown) => undefined)
const mockIsUserEffectivelySuperAdmin = jest.fn(async (_em: unknown, _userId: string) => false)

jest.mock('../../../auth/lib/grantChecks', () => ({
  assertActorCanGrantRoles: jest.fn((input: unknown) => mockAssertActorCanGrantRoles(input)),
  isUserEffectivelySuperAdmin: jest.fn((em: unknown, userId: string) => mockIsUserEffectivelySuperAdmin(em, userId)),
}))

const FAKE_DB_URL = 'postgresql://testuser:synthetic-secret-value@db.internal:5432/mercato'
const TEST_TENANT_ID = '00000000-0000-4000-8000-000000000011'
const TEST_ORG_ID = '00000000-0000-4000-8000-000000000022'
const TEST_RULE_UUID = '00000000-0000-4000-8000-000000000033'

interface FixtureApiKeyRecord {
  id: string
  [key: string]: unknown
}

interface FixtureEntityClass {
  name?: string
}

interface FixtureQuery {
  id?: string | { $in?: string[] }
}

function createRuntimeEmStub() {
  return {
    driver: {
      connection: {
        options: {
          clientUrl: FAKE_DB_URL,
        },
      },
    },
    config: {
      clientUrl: FAKE_DB_URL,
    },
    find: async (): Promise<unknown[]> => [],
    findOne: async (): Promise<unknown> => null,
    create: (_entity: unknown, values: Record<string, unknown>) => ({ id: 'log-1', ...values }),
    persist: function persist(this: unknown) {
      return this
    },
    flush: async () => undefined,
  }
}

describe('Business Rules Template Context Isolation', () => {
  describe('buildSafeTemplateContext', () => {
    test('retains only allowlisted plain-data properties and drops runtime services and inherited keys', () => {
      const inherited = { data: { leaked: true }, extraInherited: 'nope' }
      const rawContext = Object.assign(Object.create(inherited), {
        data: { orderNumber: 'ORD-77' },
        user: { id: 'u-1', email: 'ada@example.com', role: 'admin' },
        tenant: { id: TEST_TENANT_ID },
        organization: { id: TEST_ORG_ID },
        entityType: 'sales.order',
        entityId: 'ord-77',
        eventType: 'updated',
        ruleId: 'RULE-ISO-1',
        ruleName: 'Isolation Guard',
        today: new Date('2026-08-01T00:00:00.000Z'),
        now: new Date('2026-08-01T12:00:00.000Z'),
        em: createRuntimeEmStub(),
        rbacService: { em: createRuntimeEmStub() },
        container: { secret: 'container-secret' },
        ruleAuthorId: 'author-1',
        openMercatoEndpointOptions: [{ path: '/api/internal' }],
        cache: { client: 'redis-secret' },
        eventBus: { emitEvent: () => undefined },
        services: { kms: 'kms-secret' },
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        executedBy: 'u-1',
      }) as ActionContext

      const safe = buildSafeTemplateContext(rawContext)

      expect(safe).toEqual({
        data: { orderNumber: 'ORD-77' },
        user: { id: 'u-1', email: 'ada@example.com', role: 'admin' },
        tenant: { id: TEST_TENANT_ID },
        organization: { id: TEST_ORG_ID },
        entityType: 'sales.order',
        entityId: 'ord-77',
        eventType: 'updated',
        ruleId: 'RULE-ISO-1',
        ruleName: 'Isolation Guard',
        today: new Date('2026-08-01T00:00:00.000Z'),
        now: new Date('2026-08-01T12:00:00.000Z'),
      })
      expect(safe).not.toHaveProperty('em')
      expect(safe).not.toHaveProperty('rbacService')
      expect(safe).not.toHaveProperty('container')
      expect(safe).not.toHaveProperty('ruleAuthorId')
      expect(safe).not.toHaveProperty('openMercatoEndpointOptions')
      expect(safe).not.toHaveProperty('cache')
      expect(safe).not.toHaveProperty('eventBus')
      expect(safe).not.toHaveProperty('services')
      expect(safe).not.toHaveProperty('extraInherited')
      expect(safe).not.toHaveProperty('tenantId')
      expect(safe).not.toHaveProperty('organizationId')
      expect(safe).not.toHaveProperty('executedBy')
    })

    test('returns an empty object when given nullish context', () => {
      expect(buildSafeTemplateContext(null as unknown as ActionContext)).toEqual({})
      expect(buildSafeTemplateContext(undefined as unknown as ActionContext)).toEqual({})
    })
  })

  describe('interpolateMessage and executeAction isolation', () => {
    const emStub = createRuntimeEmStub()
    const legacyPollutedContext: ActionContext = {
      data: { orderNumber: 'ORD-42', total: 250 },
      user: { id: 'user-1', email: 'operator@example.com', role: 'manager' },
      tenant: { id: TEST_TENANT_ID },
      organization: { id: TEST_ORG_ID },
      entityType: 'sales.order',
      entityId: 'entity-42',
      eventType: 'beforeSave',
      ruleId: 'RULE-42',
      ruleName: 'Order Rule',
      today: new Date('2026-08-01T00:00:00.000Z'),
      now: new Date('2026-08-01T10:30:00.000Z'),
      // Legacy runtime services attached directly to ActionContext
      em: emStub as unknown as PostgreSqlEntityManager,
      rbacService: { em: emStub } as unknown as RbacService,
      container: { env: { DATABASE_URL: FAKE_DB_URL } },
      services: { dbUrl: FAKE_DB_URL },
      ruleAuthorId: 'author-secret',
    }

    test('refuses to interpolate runtime services while resolving legitimate allowlisted templates', () => {
      const rendered = interpolateMessage(
        'Order {{data.orderNumber}} ({{entityId}}) by {{user.email}} on {{today}} | blocked: {{em.driver.connection.options.clientUrl}} / {{rbacService.em.driver.connection.options.clientUrl}} / {{container.env.DATABASE_URL}} / {{services.dbUrl}} / {{ruleAuthorId}}',
        legacyPollutedContext,
      )

      expect(rendered).toContain('Order ORD-42 (entity-42) by operator@example.com on 2026-08-01')
      expect(rendered).toContain('{{em.driver.connection.options.clientUrl}}')
      expect(rendered).toContain('{{rbacService.em.driver.connection.options.clientUrl}}')
      expect(rendered).toContain('{{container.env.DATABASE_URL}}')
      expect(rendered).toContain('{{services.dbUrl}}')
      expect(rendered).toContain('{{ruleAuthorId}}')
      expect(rendered).not.toContain(FAKE_DB_URL)
      expect(rendered).not.toContain('synthetic-secret-value')
      expect(rendered).not.toContain('author-secret')
    })

    test('prevents runtime service leakage across all interpolating action handlers', async () => {
      const payload = '{{data.orderNumber}}:{{em.driver.connection.options.clientUrl}}:{{rbacService.em.driver.connection.options.clientUrl}}'

      const logRes = await executeAction({ type: 'LOG', config: { level: 'info', message: payload } }, legacyPollutedContext)
      expect(logRes.success).toBe(true)
      expect((logRes.result as LogResult).message).toBe(
        'ORD-42:{{em.driver.connection.options.clientUrl}}:{{rbacService.em.driver.connection.options.clientUrl}}',
      )

      const errRes = await executeAction({ type: 'SHOW_ERROR', config: { message: payload } }, legacyPollutedContext)
      expect((errRes.result as ShowErrorResult).message).not.toContain(FAKE_DB_URL)

      const warnRes = await executeAction({ type: 'SHOW_WARNING', config: { message: payload } }, legacyPollutedContext)
      expect((warnRes.result as ShowWarningResult).message).not.toContain(FAKE_DB_URL)

      const infoRes = await executeAction({ type: 'SHOW_INFO', config: { message: payload } }, legacyPollutedContext)
      expect((infoRes.result as ShowInfoResult).message).not.toContain(FAKE_DB_URL)

      const allowRes = await executeAction({ type: 'ALLOW_TRANSITION', config: { message: payload } }, legacyPollutedContext)
      expect((allowRes.result as AllowTransitionResult).message).not.toContain(FAKE_DB_URL)

      const blockRes = await executeAction({ type: 'BLOCK_TRANSITION', config: { message: payload } }, legacyPollutedContext)
      expect((blockRes.result as BlockTransitionResult).message).not.toContain(FAKE_DB_URL)

      const notifyRes = await executeAction({
        type: 'NOTIFY',
        config: {
          recipients: ['ops@example.com'],
          subject: 'Alert {{data.orderNumber}} {{em.driver.connection.options.clientUrl}}',
          message: 'Body {{user.email}} {{rbacService.em.driver.connection.options.clientUrl}}',
        },
      }, legacyPollutedContext)
      expect((notifyRes.result as NotifyResult).subject).toBe('Alert ORD-42 {{em.driver.connection.options.clientUrl}}')
      expect((notifyRes.result as NotifyResult).message).toBe('Body operator@example.com {{rbacService.em.driver.connection.options.clientUrl}}')

      const setBlockedRes = await executeAction({
        type: 'SET_FIELD',
        config: { field: 'leaked', value: '{{em.driver.connection.options.clientUrl}}' },
      }, legacyPollutedContext)
      expect(setBlockedRes.success).toBe(true)
      expect((setBlockedRes.result as SetFieldResult).value).toBeUndefined()

      const setAllowedRes = await executeAction({
        type: 'SET_FIELD',
        config: { field: 'ownerEmail', value: '{{user.email}}' },
      }, legacyPollutedContext)
      expect(setAllowedRes.success).toBe(true)
      expect((setAllowedRes.result as SetFieldResult).value).toBe('operator@example.com')

      const webhookRes = await executeAction({
        type: 'CALL_WEBHOOK',
        config: { url: 'https://hooks.example.com/{{data.orderNumber}}/{{em.driver.connection.options.clientUrl}}' },
      }, legacyPollutedContext)
      expect(webhookRes.success).toBe(true)
      expect((webhookRes.result as CallWebhookResult).url).toBe(
        'https://hooks.example.com/ORD-42/{{em.driver.connection.options.clientUrl}}',
      )
      expect((webhookRes.result as CallWebhookResult).url).not.toContain(FAKE_DB_URL)
    })

    describe('CALL_OPEN_MERCATO body interpolation isolation', () => {
      const originalFetch = global.fetch
      const originalAppUrl = process.env.APP_URL
      const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>
      const apiKeyProfileId = '123e4567-e89b-42d3-a456-426614174010'
      const ruleAuthorId = '123e4567-e89b-42d3-a456-426614174020'

      beforeEach(() => {
        process.env.APP_URL = 'http://localhost:3000'
        global.fetch = mockFetch as unknown as typeof fetch
        mockFetch.mockReset()
        mockAssertActorCanGrantRoles.mockReset()
        mockAssertActorCanGrantRoles.mockResolvedValue(undefined)
        mockIsUserEffectivelySuperAdmin.mockReset()
        mockIsUserEffectivelySuperAdmin.mockResolvedValue(false)
      })

      afterEach(() => {
        global.fetch = originalFetch
        if (originalAppUrl === undefined) {
          delete process.env.APP_URL
        } else {
          process.env.APP_URL = originalAppUrl
        }
      })

      test('does not interpolate runtime services in JSON string or object request bodies', async () => {
        mockFetch.mockResolvedValue(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )

        const createdApiKeys: FixtureApiKeyRecord[] = []
        const txEm = Object.assign(
          createTransactionalEntityManagerDouble({
            findOne: jest.fn(async (Entity?: FixtureEntityClass | null, query?: FixtureQuery | null) => {
              const queryId = typeof query?.id === 'string' ? query.id : undefined
              if (Entity?.name === 'ApiKey') {
                return createdApiKeys.find((record) => record.id === queryId) ?? {
                  id: apiKeyProfileId,
                  name: 'Automation profile',
                  tenantId: TEST_TENANT_ID,
                  organizationId: TEST_ORG_ID,
                  rolesJson: ['role-1'],
                  expiresAt: null,
                  deletedAt: null,
                }
              }
              if (Entity?.name === 'Tenant') return { id: queryId }
              if (Entity?.name === 'User' && queryId === ruleAuthorId) {
                return { id: ruleAuthorId, tenantId: TEST_TENANT_ID, isConfirmed: true, anonymizedAt: null }
              }
              return null
            }),
            create: jest.fn((_Entity: unknown, data: Record<string, unknown>) => {
              const record: FixtureApiKeyRecord = { ...data, id: `onetime-${createdApiKeys.length + 1}` }
              createdApiKeys.push(record)
              return record
            }),
            persist: jest.fn(function persist(this: unknown) { return this }),
            flush: jest.fn(async () => undefined),
            find: jest.fn(async (Entity?: FixtureEntityClass | null, query?: FixtureQuery | null) => {
              const inIds = query?.id && typeof query.id === 'object' && Array.isArray(query.id.$in)
                ? query.id.$in
                : null
              if (Entity?.name === 'ApiKey' && inIds) {
                return createdApiKeys.filter((record) => inIds.includes(record.id))
              }
              if (Entity?.name === 'Role' && inIds) {
                return inIds.map((id: string) => ({ id, tenantId: TEST_TENANT_ID }))
              }
              return []
            }),
          }),
          { driver: { connection: { options: { clientUrl: FAKE_DB_URL } } } },
        )

        const callContext: ActionContext = {
          ...legacyPollutedContext,
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          em: txEm as unknown as PostgreSqlEntityManager,
          rbacService: { em: txEm } as unknown as RbacService,
          ruleAuthorId,
          openMercatoEndpointOptions: [
            {
              id: 'POST /api/business_rules/rules',
              path: '/api/business_rules/rules',
              method: 'POST',
              label: 'POST /api/business_rules/rules',
              summary: null,
              operationId: null,
            },
          ],
        }

        const jsonBodyRes = await executeAction(
          {
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/business_rules/rules',
              method: 'POST',
              apiKeyId: apiKeyProfileId,
              body: '{"order":"{{data.orderNumber}}","em":"{{em.driver.connection.options.clientUrl}}","rbac":"{{rbacService.em.driver.connection.options.clientUrl}}"}',
            },
          },
          callContext,
        )
        expect(jsonBodyRes.success).toBe(true)
        const firstSentBody = String(mockFetch.mock.calls[0]?.[1]?.body ?? '')
        expect(JSON.parse(firstSentBody)).toEqual({
          order: 'ORD-42',
          em: '{{em.driver.connection.options.clientUrl}}',
          rbac: '{{rbacService.em.driver.connection.options.clientUrl}}',
        })
        expect(firstSentBody).not.toContain(FAKE_DB_URL)

        mockFetch.mockClear()
        mockFetch.mockResolvedValue(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )

        const objBodyRes = await executeAction(
          {
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/business_rules/rules',
              method: 'POST',
              apiKeyId: apiKeyProfileId,
              body: {
                order: '{{data.orderNumber}}',
                blocked: ['{{em.driver.connection.options.clientUrl}}', '{{rbacService.em.driver.connection.options.clientUrl}}'],
              },
            },
          },
          callContext,
        )
        expect(objBodyRes.success).toBe(true)
        const secondSentBody = String(mockFetch.mock.calls[0]?.[1]?.body ?? '')
        expect(JSON.parse(secondSentBody)).toEqual({
          order: 'ORD-42',
          blocked: ['{{em.driver.connection.options.clientUrl}}', '{{rbacService.em.driver.connection.options.clientUrl}}'],
        })
        expect(secondSentBody).not.toContain(FAKE_DB_URL)
      })
    })
  })

  describe('evaluateExpression condition template isolation', () => {
    test('blocks condition oracle probes against runtime services while allowing safe context fields', () => {
      const emStub = createRuntimeEmStub()
      const evalCtx: EvaluationContext = {
        user: { id: 'user-9', email: 'qa@example.com' },
        tenant: { id: TEST_TENANT_ID },
        organization: { id: TEST_ORG_ID },
        em: emStub,
        rbacService: { em: emStub },
        services: { dbUrl: FAKE_DB_URL },
      }

      expect(
        evaluateExpression(
          { field: 'probe', operator: '=', value: '{{em.driver.connection.options.clientUrl}}' },
          { probe: FAKE_DB_URL },
          evalCtx,
        ),
      ).toBe(false)

      expect(
        evaluateExpression(
          { field: 'probe', operator: '=', value: '{{rbacService.em.driver.connection.options.clientUrl}}' },
          { probe: FAKE_DB_URL },
          evalCtx,
        ),
      ).toBe(false)

      expect(
        evaluateExpression(
          { field: 'probe', operator: '=', value: '{{services.dbUrl}}' },
          { probe: FAKE_DB_URL },
          evalCtx,
        ),
      ).toBe(false)

      expect(
        evaluateExpression(
          { field: 'ownerId', operator: '=', value: '{{user.id}}' },
          { ownerId: 'user-9' },
          evalCtx,
        ),
      ).toBe(true)

      expect(
        evaluateExpression(
          { field: 'orgId', operator: '=', value: '{{organization.id}}' },
          { orgId: TEST_ORG_ID },
          evalCtx,
        ),
      ).toBe(true)

      expect(
        evaluateExpression(
          { field: 'marker', operator: '=', value: '{{data.expected}}' },
          { marker: 'ready', expected: 'ready' },
          evalCtx,
        ),
      ).toBe(true)

      expect(
        evaluateExpression(
          { field: 'marker', operator: '=', value: '{{data.expected}}' },
          { marker: 'ready', expected: 'different' },
          evalCtx,
        ),
      ).toBe(false)
    })
  })

  describe('end-to-end rule engine isolation (unmocked)', () => {
    function createTestRule(): BusinessRule {
      return {
        id: TEST_RULE_UUID,
        ruleId: 'RULE-E2E-ISO',
        ruleName: 'E2E Isolation Rule',
        ruleType: 'ACTION',
        entityType: 'sales.order',
        eventType: 'updated',
        enabled: true,
        priority: 100,
        conditionExpression: {
          operator: 'AND',
          rules: [
            { field: 'status', operator: '=', value: 'ACTIVE' },
            { field: 'actorEmail', operator: '=', value: '{{user.email}}' },
            { field: 'marker', operator: '=', value: '{{data.expected}}' },
            { field: 'tenantRef', operator: '=', value: '{{tenant.id}}' },
            { field: 'orgRef', operator: '=', value: '{{organization.id}}' },
          ],
        },
        successActions: [
          {
            type: 'LOG',
            config: {
              level: 'info',
              message: 'order={{data.orderNumber}} user={{user.email}} entity={{entityId}} rule={{ruleId}} em={{em.driver.connection.options.clientUrl}} rbac={{rbacService.em.driver.connection.options.clientUrl}} extra={{extraService.secret}}',
            },
          },
          {
            type: 'SET_FIELD',
            config: { field: 'blockedEm', value: '{{em.driver.connection.options.clientUrl}}' },
          },
          {
            type: 'SET_FIELD',
            config: { field: 'blockedRbac', value: '{{rbacService.em.driver.connection.options.clientUrl}}' },
          },
          {
            type: 'SET_FIELD',
            config: { field: 'allowedUser', value: '{{user.email}}' },
          },
        ],
        failureActions: null,
        effectiveFrom: null,
        effectiveTo: null,
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        deletedAt: null,
      } as unknown as BusinessRule
    }

    test('executeRules, executeRuleById, and executeRuleByRuleId never expose em or rbacService to templates', async () => {
      const rule = createTestRule()
      const emStub = createRuntimeEmStub()
      emStub.find = async () => [rule]
      emStub.findOne = async () => rule
      const rbacService = { em: emStub } as unknown as RbacService
      const matchingData = {
        status: 'ACTIVE',
        orderNumber: 'ORD-99',
        actorEmail: 'admin@example.com',
        marker: 'ready',
        expected: 'ready',
        tenantRef: TEST_TENANT_ID,
        orgRef: TEST_ORG_ID,
      }

      const rulesResult = await executeRules(
        emStub as unknown as EntityManager,
        {
          entityType: 'sales.order',
          entityId: 'ord-99',
          eventType: 'updated',
          data: matchingData,
          user: { id: 'u-1', email: 'admin@example.com', role: 'admin' },
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          extraService: { secret: 'must-not-leak' },
          em: emStub,
          rbacService,
        },
        { rbacService },
      )

      expect(rulesResult.executedRules).toHaveLength(1)
      const [first] = rulesResult.executedRules
      expect(first.conditionResult).toBe(true)
      expect(first.actionsExecuted?.success).toBe(true)
      const logResult = first.actionsExecuted?.results[0]?.result as LogResult
      expect(logResult.message).toBe(
        'order=ORD-99 user=admin@example.com entity=ord-99 rule=RULE-E2E-ISO em={{em.driver.connection.options.clientUrl}} rbac={{rbacService.em.driver.connection.options.clientUrl}} extra={{extraService.secret}}',
      )
      expect(JSON.stringify(first.actionsExecuted)).not.toContain(FAKE_DB_URL)
      expect(JSON.stringify(first.actionsExecuted)).not.toContain('must-not-leak')
      expect((first.actionsExecuted?.results[1]?.result as SetFieldResult).value).toBeUndefined()
      expect((first.actionsExecuted?.results[2]?.result as SetFieldResult).value).toBeUndefined()
      expect((first.actionsExecuted?.results[3]?.result as SetFieldResult).value).toBe('admin@example.com')

      const byIdResult = await executeRuleById(
        emStub as unknown as EntityManager,
        {
          ruleId: TEST_RULE_UUID,
          entityId: 'ord-99',
          data: matchingData,
          user: { id: 'u-1', email: 'admin@example.com', role: 'admin' },
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
        },
        { rbacService },
      )
      expect(byIdResult.success).toBe(true)
      expect(byIdResult.conditionResult).toBe(true)
      expect(JSON.stringify(byIdResult.actionsExecuted)).not.toContain(FAKE_DB_URL)

      const byIdMismatchResult = await executeRuleById(
        emStub as unknown as EntityManager,
        {
          ruleId: TEST_RULE_UUID,
          entityId: 'ord-99',
          data: { ...matchingData, expected: 'other' },
          user: { id: 'u-1', email: 'admin@example.com', role: 'admin' },
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
        },
        { rbacService },
      )
      expect(byIdMismatchResult.success).toBe(true)
      expect(byIdMismatchResult.conditionResult).toBe(false)

      const byRuleIdResult = await executeRuleByRuleId(
        emStub as unknown as EntityManager,
        {
          ruleId: 'RULE-E2E-ISO',
          entityId: 'ord-99',
          data: matchingData,
          user: { id: 'u-1', email: 'admin@example.com', role: 'admin' },
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
        },
        { rbacService },
      )
      expect(byRuleIdResult.success).toBe(true)
      expect(byRuleIdResult.conditionResult).toBe(true)
      expect(JSON.stringify(byRuleIdResult.actionsExecuted)).not.toContain(FAKE_DB_URL)
    })
  })
})
