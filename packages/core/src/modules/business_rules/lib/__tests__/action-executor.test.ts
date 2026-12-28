import { afterEach, beforeEach, jest } from '@jest/globals'
import {
  executeAction,
  executeActions,
  interpolateMessage,
  type Action,
  type ActionContext,
  type AllowTransitionResult,
  type BlockTransitionResult,
  type LogResult,
  type ShowErrorResult,
  type ShowWarningResult,
  type ShowInfoResult,
  type NotifyResult,
  type SetFieldResult,
  type CallWebhookResult,
  type CallOpenMercatoResult,
  type EmitEventResult,
} from '../action-executor'
import { createTransactionalEntityManagerDouble } from '../../../../test-utils/transactionalEntityManagerDouble'
import type { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'

const mockAssertActorCanGrantRoles = jest.fn(async (_input: unknown) => undefined)
const mockIsUserEffectivelySuperAdmin = jest.fn(async (_em: unknown, _userId: string) => false)

jest.mock('../../../auth/lib/grantChecks', () => ({
  assertActorCanGrantRoles: jest.fn((input: unknown) => mockAssertActorCanGrantRoles(input)),
  isUserEffectivelySuperAdmin: jest.fn((em: unknown, userId: string) => mockIsUserEffectivelySuperAdmin(em, userId)),
}))

describe('Action Executor', () => {
  // Type-safe result extractors
  const asAllowTransition = (result: any) => result.result as AllowTransitionResult
  const asBlockTransition = (result: any) => result.result as BlockTransitionResult
  const asLog = (result: any) => result.result as LogResult
  const asShowError = (result: any) => result.result as ShowErrorResult
  const asShowWarning = (result: any) => result.result as ShowWarningResult
  const asShowInfo = (result: any) => result.result as ShowInfoResult
  const asNotify = (result: any) => result.result as NotifyResult
  const asSetField = (result: any) => result.result as SetFieldResult
  const asCallWebhook = (result: any) => result.result as CallWebhookResult
  const asCallOpenMercato = (result: any) => result.result as CallOpenMercatoResult
  const asEmitEvent = (result: any) => result.result as EmitEventResult

  const baseContext: ActionContext = {
    user: {
      id: 'user-123',
      email: 'test@example.com',
      role: 'admin',
    },
    tenant: {
      id: 'tenant-456',
    },
    organization: {
      id: 'org-789',
    },
    entityType: 'WorkOrder',
    entityId: 'wo-001',
    eventType: 'beforeStatusChange',
    data: {
      status: 'RELEASED',
      priority: 'HIGH',
      workOrderNumber: 'WO-12345',
    },
    ruleId: 'RULE-001',
    ruleName: 'Work Order Guard',
  }

  describe('executeAction', () => {
    describe('ALLOW_TRANSITION', () => {
      it('should execute ALLOW_TRANSITION action', async () => {
        const action: Action = {
          type: 'ALLOW_TRANSITION',
          config: {
            message: 'Transition allowed',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'ALLOW_TRANSITION',
          allowed: true,
          message: 'Transition allowed',
        })
        expect(result.executionTime).toBeGreaterThanOrEqual(0)
      })

      it('should use default message if not provided', async () => {
        const action: Action = {
          type: 'ALLOW_TRANSITION',
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect((result.result as AllowTransitionResult).message).toBe('Transition allowed')
      })

      it('should interpolate message with context', async () => {
        const action: Action = {
          type: 'ALLOW_TRANSITION',
          config: {
            message: 'Work order {{data.workOrderNumber}} can proceed',
          },
        }

        const result = await executeAction(action, baseContext)

        expect((result.result as AllowTransitionResult).message).toBe('Work order WO-12345 can proceed')
      })
    })

    describe('BLOCK_TRANSITION', () => {
      it('should execute BLOCK_TRANSITION action', async () => {
        const action: Action = {
          type: 'BLOCK_TRANSITION',
          config: {
            message: 'Transition blocked',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'BLOCK_TRANSITION',
          allowed: false,
          message: 'Transition blocked',
        })
      })

      it('should use default message if not provided', async () => {
        const action: Action = {
          type: 'BLOCK_TRANSITION',
        }

        const result = await executeAction(action, baseContext)

        expect((result.result as BlockTransitionResult)!.message).toBe('Transition blocked')
      })
    })

    describe('LOG', () => {
      it('should execute LOG action with info level', async () => {
        const action: Action = {
          type: 'LOG',
          config: {
            level: 'info',
            message: 'Rule executed successfully',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result!.type).toBe('LOG')
        expect((result.result as LogResult)!.level).toBe('info')
        expect((result.result as LogResult)!.message).toBe('Rule executed successfully')
        expect((result.result as LogResult)!.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      })

      it('should default to info level', async () => {
        const action: Action = {
          type: 'LOG',
          config: {
            message: 'Log message',
          },
        }

        const result = await executeAction(action, baseContext)

        expect((result.result as LogResult)!.level).toBe('info')
      })

      it('should support different log levels', async () => {
        const levels = ['debug', 'info', 'warn', 'error']

        for (const level of levels) {
          const action: Action = {
            type: 'LOG',
            config: {
              level,
              message: `Log at ${level} level`,
            },
          }

          const result = await executeAction(action, baseContext)

          expect(result.success).toBe(true)
          expect((result.result as LogResult)!.level).toBe(level)
        }
      })
    })

    describe('SHOW_ERROR', () => {
      it('should execute SHOW_ERROR action', async () => {
        const action: Action = {
          type: 'SHOW_ERROR',
          config: {
            message: 'An error occurred',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'SHOW_ERROR',
          severity: 'error',
          message: 'An error occurred',
        })
      })
    })

    describe('SHOW_WARNING', () => {
      it('should execute SHOW_WARNING action', async () => {
        const action: Action = {
          type: 'SHOW_WARNING',
          config: {
            message: 'Warning message',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'SHOW_WARNING',
          severity: 'warning',
          message: 'Warning message',
        })
      })
    })

    describe('SHOW_INFO', () => {
      it('should execute SHOW_INFO action', async () => {
        const action: Action = {
          type: 'SHOW_INFO',
          config: {
            message: 'Info message',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'SHOW_INFO',
          severity: 'info',
          message: 'Info message',
        })
      })
    })

    describe('NOTIFY', () => {
      it('should execute NOTIFY action', async () => {
        const action: Action = {
          type: 'NOTIFY',
          config: {
            recipients: ['supervisor@example.com', 'manager@example.com'],
            subject: 'Work Order Update',
            message: 'Work order status changed',
            template: 'work_order_notification',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'NOTIFY',
          recipients: ['supervisor@example.com', 'manager@example.com'],
          subject: 'Work Order Update',
          message: 'Work order status changed',
          template: 'work_order_notification',
        })
      })

      it('should interpolate subject and message', async () => {
        const action: Action = {
          type: 'NOTIFY',
          config: {
            recipients: ['supervisor@example.com'],
            subject: 'Work Order {{data.workOrderNumber}}',
            message: 'Status changed to {{data.status}}',
          },
        }

        const result = await executeAction(action, baseContext)

        expect((result.result as NotifyResult)!.subject).toBe('Work Order WO-12345')
        expect((result.result as NotifyResult)!.message).toBe('Status changed to RELEASED')
      })

      it('should throw error if recipients array is empty', async () => {
        const action: Action = {
          type: 'NOTIFY',
          config: {
            message: 'Notification',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('at least one recipient')
      })

      it('should throw error if recipients is not an array', async () => {
        const action: Action = {
          type: 'NOTIFY',
          config: {
            recipients: 'not-an-array',
            message: 'Notification',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('recipients to be an array')
      })
    })

    describe('SET_FIELD', () => {
      it('should execute SET_FIELD action', async () => {
        const action: Action = {
          type: 'SET_FIELD',
          config: {
            field: 'assignedTo',
            value: 'user-456',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'SET_FIELD',
          field: 'assignedTo',
          value: 'user-456',
        })
      })

      it('should resolve special values', async () => {
        const action: Action = {
          type: 'SET_FIELD',
          config: {
            field: 'assignedAt',
            value: '{{now}}',
          },
        }

        const result = await executeAction(action, baseContext)

        expect((result.result as SetFieldResult)!.field).toBe('assignedAt')
        expect((result.result as SetFieldResult)!.value).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      })

      it('should throw error if field is not provided', async () => {
        const action: Action = {
          type: 'SET_FIELD',
          config: {
            value: 'some-value',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('requires a field name')
      })

      it('should throw error if field is empty string', async () => {
        const action: Action = {
          type: 'SET_FIELD',
          config: {
            field: '   ',
            value: 'some-value',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('non-empty field name')
      })
    })

    describe('CALL_WEBHOOK', () => {
      it('should execute CALL_WEBHOOK action', async () => {
        const action: Action = {
          type: 'CALL_WEBHOOK',
          config: {
            url: 'https://api.example.com/webhook',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: {
              event: 'work_order_updated',
            },
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'CALL_WEBHOOK',
          url: 'https://api.example.com/webhook',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: {
            event: 'work_order_updated',
          },
          status: 'pending',
        })
      })

      it('should default to POST method', async () => {
        const action: Action = {
          type: 'CALL_WEBHOOK',
          config: {
            url: 'https://api.example.com/webhook',
          },
        }

        const result = await executeAction(action, baseContext)

        expect((result.result as CallWebhookResult)!.method).toBe('POST')
      })

      it('should interpolate URL', async () => {
        const action: Action = {
          type: 'CALL_WEBHOOK',
          config: {
            url: 'https://api.example.com/webhook/{{entityId}}',
          },
        }

        const result = await executeAction(action, baseContext)

        expect((result.result as CallWebhookResult)!.url).toBe('https://api.example.com/webhook/wo-001')
      })

      it('should throw error if URL is empty', async () => {
        const action: Action = {
          type: 'CALL_WEBHOOK',
          config: {
            url: '',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('non-empty URL')
      })

      it('should throw error if HTTP method is invalid', async () => {
        const action: Action = {
          type: 'CALL_WEBHOOK',
          config: {
            url: 'https://api.example.com/webhook',
            method: 'INVALID',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('valid HTTP method')
      })

      it('should normalize HTTP method to uppercase', async () => {
        const action: Action = {
          type: 'CALL_WEBHOOK',
          config: {
            url: 'https://api.example.com/webhook',
            method: 'get',
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect((result.result as CallWebhookResult)!.method).toBe('GET')
      })
    })

    describe('CALL_OPEN_MERCATO', () => {
      const originalFetch = global.fetch
      const originalAppUrl = process.env.APP_URL
      const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>
      const apiKeyProfileId = '123e4567-e89b-42d3-a456-426614174010'
      const ruleAuthorId = '123e4567-e89b-42d3-a456-426614174020'
      const authorApiKeyId = '123e4567-e89b-42d3-a456-426614174030'

      function createOpenMercatoContext(
        overrides: Partial<ActionContext> = {},
        users: Record<string, { id: string; tenantId: string | null; isConfirmed?: boolean; anonymizedAt?: Date | null }> = {
          [ruleAuthorId]: { id: ruleAuthorId, tenantId: 'tenant-456' },
        },
        profileOverrides: Partial<ApiKey> = {},
      ) {
        const createdApiKeys: any[] = []
        const apiKeyProfile = {
          id: apiKeyProfileId,
          name: 'Automation profile',
          tenantId: 'tenant-456',
          organizationId: 'org-789',
          rolesJson: ['role-1'],
          expiresAt: null,
          deletedAt: null,
          ...profileOverrides,
        }
        const authorApiKey = {
          id: authorApiKeyId,
          name: 'Rule author key',
          tenantId: 'tenant-456',
          organizationId: 'org-789',
          rolesJson: ['role-1'],
          expiresAt: null,
          deletedAt: null,
        }
        const em = createTransactionalEntityManagerDouble({
          findOne: jest.fn(async (Entity: any, query: any) => {
            if (Entity?.name === 'ApiKey') {
              if (query.id === authorApiKeyId) return authorApiKey
              return createdApiKeys.find((record) => record.id === query.id) ?? apiKeyProfile
            }
            if (Entity?.name === 'Tenant') return { id: query.id }
            if (Entity?.name === 'User') {
              const user = users[query.id]
              return user ? { isConfirmed: true, anonymizedAt: null, ...user } : null
            }
            return null
          }),
          create: jest.fn((Entity: any, data: any) => {
            const record = { ...data, id: `onetime-${createdApiKeys.length + 1}` }
            createdApiKeys.push(record)
            return record
          }),
          persist: jest.fn(function persist(this: any) { return this }),
          flush: jest.fn(async () => undefined),
          find: jest.fn(async (Entity: any, query: any) => {
            if (Entity?.name === 'ApiKey' && Array.isArray(query?.id?.$in)) {
              return createdApiKeys.filter((record) => query.id.$in.includes(record.id))
            }
            if (Entity?.name === 'Role' && Array.isArray(query?.id?.$in)) {
              return query.id.$in.map((id: string) => ({ id, tenantId: 'tenant-456' }))
            }
            return []
          }),
        })

        return {
          context: {
            ...baseContext,
            tenantId: 'tenant-456',
            organizationId: 'org-789',
            executedBy: 'user-123',
            em: em as any,
            ruleAuthorId,
            rbacService: {} as any,
            openMercatoEndpointOptions: [
              {
                id: 'POST /api/business_rules/rules',
                path: '/api/business_rules/rules',
                method: 'POST',
                label: 'POST /api/business_rules/rules',
                summary: null,
                operationId: null,
              },
              {
                id: 'GET /api/business_rules/rules',
                path: '/api/business_rules/rules',
                method: 'GET',
                label: 'GET /api/business_rules/rules',
                summary: null,
                operationId: null,
              },
            ],
            ...overrides,
          } as ActionContext,
          em,
          createdApiKeys,
          apiKeyProfile,
        }
      }

      beforeEach(() => {
        process.env.APP_URL = 'http://localhost:3000'
        global.fetch = mockFetch as any
        mockFetch.mockReset()
        mockAssertActorCanGrantRoles.mockReset()
        mockAssertActorCanGrantRoles.mockResolvedValue(undefined)
        mockIsUserEffectivelySuperAdmin.mockReset()
        mockIsUserEffectivelySuperAdmin.mockResolvedValue(false)
      })

      function mockSuccessfulResponse() {
        mockFetch.mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ ok: true }),
        } as any)
      }

      const getAction: Action = {
        type: 'CALL_OPEN_MERCATO',
        config: {
          endpoint: '/api/business_rules/rules',
          method: 'GET',
          apiKeyId: apiKeyProfileId,
        },
      }

      it.each(['/api/auth/login', '/api/business_rules/execute', '/api/business_rules/execute/'])(
        'refuses %s before creating a key or dispatching a request',
        async (endpoint) => {
          const { context, createdApiKeys } = createOpenMercatoContext({
            openMercatoEndpointOptions: [{
              id: `POST ${endpoint}`,
              path: endpoint,
              method: 'POST',
              label: `POST ${endpoint}`,
              summary: null,
              operationId: null,
            }],
          })

          const result = await executeAction({
            type: 'CALL_OPEN_MERCATO',
            config: { endpoint, method: 'POST', apiKeyId: apiKeyProfileId },
          }, context)

          expect(result.success).toBe(false)
          expect(result.error).toContain('currently available /api/* endpoint')
          expect(createdApiKeys).toHaveLength(0)
          expect(mockFetch).not.toHaveBeenCalled()
        },
      )

      it('should refuse to mint a key when the rule author cannot grant the profile roles', async () => {
        mockSuccessfulResponse()
        mockAssertActorCanGrantRoles.mockImplementation(async () => {
          const { forbidden } = jest.requireActual('@open-mercato/shared/lib/crud/errors') as typeof import('@open-mercato/shared/lib/crud/errors')
          throw forbidden('Not allowed to grant')
        })
        const { context, createdApiKeys } = createOpenMercatoContext()

        const result = await executeAction(getAction, context)

        expect(result.success).toBe(false)
        expect(result.error).toContain('cannot grant every role')
        expect(result.error).not.toContain('[internal]')
        expect(createdApiKeys).toHaveLength(0)
        expect(mockFetch).not.toHaveBeenCalled()
        expect(mockAssertActorCanGrantRoles).toHaveBeenCalledWith(expect.objectContaining({
          actorUserId: ruleAuthorId,
          tenantId: 'tenant-456',
          organizationId: 'org-789',
          requireBoundRbac: true,
          roles: [expect.objectContaining({ id: 'role-1' })],
        }))
      })

      it.each([{ isConfirmed: false }, { anonymizedAt: new Date() }])('refuses an ineligible author %p', async (state) => {
        const { context, createdApiKeys } = createOpenMercatoContext({}, {
          [ruleAuthorId]: { id: ruleAuthorId, tenantId: 'tenant-456', ...state },
        })
        expect(await executeAction(getAction, context)).toMatchObject({ success: false })
        expect(createdApiKeys).toHaveLength(0)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('should fail closed when the rule has no author', async () => {
        mockSuccessfulResponse()
        const { context, createdApiKeys } = createOpenMercatoContext({ ruleAuthorId: null })

        const result = await executeAction(getAction, context)

        expect(result.success).toBe(false)
        expect(result.error).toContain('the rule has no active author')
        expect(createdApiKeys).toHaveLength(0)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('should fail closed when the rule author was deleted', async () => {
        mockSuccessfulResponse()
        const { context, createdApiKeys } = createOpenMercatoContext({}, {})

        const result = await executeAction(getAction, context)

        expect(result.success).toBe(false)
        expect(result.error).toContain('the rule has no active author')
        expect(createdApiKeys).toHaveLength(0)
        expect(mockAssertActorCanGrantRoles).not.toHaveBeenCalled()
      })

      it('should fail closed for an author from another tenant unless they are a super administrator', async () => {
        mockSuccessfulResponse()
        const foreignUsers = { [ruleAuthorId]: { id: ruleAuthorId, tenantId: 'tenant-other' } }
        const refused = createOpenMercatoContext({}, foreignUsers)

        const refusedResult = await executeAction(getAction, refused.context)

        expect(refusedResult.success).toBe(false)
        expect(refused.createdApiKeys).toHaveLength(0)

        mockIsUserEffectivelySuperAdmin.mockResolvedValue(true)
        const allowed = createOpenMercatoContext({}, foreignUsers)

        const allowedResult = await executeAction(getAction, allowed.context)

        expect(allowedResult.success).toBe(true)
        expect(allowed.createdApiKeys).toHaveLength(1)
      })

      it('should accept a live API key as the rule author', async () => {
        mockSuccessfulResponse()
        const { context, createdApiKeys } = createOpenMercatoContext({ ruleAuthorId: `api_key:${authorApiKeyId}` }, {})

        const result = await executeAction(getAction, context)

        expect(result.success).toBe(true)
        expect(createdApiKeys).toHaveLength(1)
        expect(mockAssertActorCanGrantRoles).toHaveBeenCalledWith(expect.objectContaining({
          actorUserId: `api_key:${authorApiKeyId}`,
        }))
      })

      afterEach(() => {
        global.fetch = originalFetch
        if (originalAppUrl === undefined) {
          delete process.env.APP_URL
        } else {
          process.env.APP_URL = originalAppUrl
        }
      })

      it('should create a one-time API key, call the internal API, and delete the key', async () => {
        mockFetch.mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ ok: true }),
        } as any)
        const { context, createdApiKeys } = createOpenMercatoContext()
        const action: Action = {
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: { entityId: '{{entityId}}' },
          },
        }

        const result = await executeAction(action, context)

        expect(result.success).toBe(true)
        expect(asCallOpenMercato(result)).toEqual({
          type: 'CALL_OPEN_MERCATO',
          endpoint: '/api/business_rules/rules',
          method: 'POST',
          apiKeyId: apiKeyProfileId,
          status: 200,
          statusText: 'OK',
          body: { ok: true },
          authenticated: true,
          tenantId: 'tenant-456',
          organizationId: 'org-789',
        })
        expect(createdApiKeys).toHaveLength(1)
        expect(createdApiKeys[0].rolesJson).toEqual(['role-1'])
        expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
      })

      it('keeps one temporary key alive while retrying a marked authentication rejection', async () => {
        const { context, createdApiKeys } = createOpenMercatoContext()
        mockFetch.mockImplementationOnce(async () => {
          expect(createdApiKeys[0].deletedAt).toBeFalsy()
          return new Response(null, { status: 429, headers: { 'retry-after': '1', 'x-om-api-key-verification-throttled': '1' } })
        }).mockImplementationOnce(async () => {
          expect(createdApiKeys[0].deletedAt).toBeFalsy()
          return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
        })
        const result = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: { endpoint: '/api/business_rules/rules', method: 'POST', apiKeyId: apiKeyProfileId, body: { value: 1 } },
        }, context)
        expect(result.success).toBe(true)
        expect(mockFetch).toHaveBeenCalledTimes(2)
        expect(mockFetch.mock.calls[0]).toEqual(mockFetch.mock.calls[1])
        expect((mockFetch.mock.calls[0][1] as RequestInit).redirect).toBe('manual')
        expect(createdApiKeys).toHaveLength(1)
        expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
      })

      it.each([429, 302])('does not replay a domain response or redirect with status %s', async (status) => {
        const { context, createdApiKeys } = createOpenMercatoContext()
        mockFetch.mockResolvedValue(new Response(null, { status, headers: { 'retry-after': '1', location: 'https://external.example.test/api/action' } }))
        const result = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: { endpoint: '/api/business_rules/rules', method: 'POST', apiKeyId: apiKeyProfileId },
        }, context)
        expect(result.success).toBe(false)
        expect(mockFetch).toHaveBeenCalledTimes(1)
        expect((mockFetch.mock.calls[0][1] as RequestInit).redirect).toBe('manual')
        expect(createdApiKeys).toHaveLength(1)
        expect(createdApiKeys[0].deletedAt).toBeInstanceOf(Date)
      })

      it.each([
        { kind: 'session', sessionUserId: 'user-123', expectedSuccess: false },
        { kind: 'independent', sessionUserId: null, expectedSuccess: true },
      ])('enforces current profile eligibility for a $kind profile', async ({ sessionUserId, expectedSuccess }) => {
        mockFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }))
        const { context, createdApiKeys, apiKeyProfile } = createOpenMercatoContext({}, undefined, {
          rolesJson: ['role-1', 'role-revoked'],
          sessionUserId,
        })

        const result = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: { endpoint: '/api/business_rules/rules', method: 'GET', apiKeyId: apiKeyProfileId },
        }, context)

        expect(result.success).toBe(expectedSuccess)
        if (expectedSuccess) {
          expect(createdApiKeys).toHaveLength(1)
          expect(createdApiKeys[0].rolesJson).toEqual(['role-1', 'role-revoked'])
        } else {
          expect(result.error).toContain('active API key profile in scope')
          expect(createdApiKeys).toHaveLength(0)
          expect(mockFetch).not.toHaveBeenCalled()
        }
        expect(apiKeyProfile.rolesJson).toEqual(['role-1', 'role-revoked'])
      })

      it('refuses to mint a one-time key for a session profile', async () => {
        mockFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }))
        const { context, createdApiKeys } = createOpenMercatoContext({}, undefined, {
          sessionUserId: 'user-123',
        })

        const result = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: { endpoint: '/api/business_rules/rules', method: 'GET', apiKeyId: apiKeyProfileId },
        }, context)

        expect(result.success).toBe(false)
        expect(result.error).toContain('active API key profile in scope')
        expect(createdApiKeys).toHaveLength(0)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('should mint the one-time key without createdBy so a cross-org trigger still authenticates', async () => {
        mockFetch.mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ ok: true }),
        } as any)
        const { context, createdApiKeys } = createOpenMercatoContext({
          executedBy: 'user-from-other-org',
          user: { id: 'user-from-other-org', organizationId: 'org-other' },
        } as Partial<ActionContext>)
        const action: Action = {
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'GET',
            apiKeyId: apiKeyProfileId,
          },
        }

        const result = await executeAction(action, context)

        expect(result.success).toBe(true)
        expect(createdApiKeys).toHaveLength(1)
        expect(createdApiKeys[0].createdBy).toBeNull()
        expect(createdApiKeys[0].tenantId).toBe('tenant-456')
        expect(createdApiKeys[0].organizationId).toBe('org-789')
      })

      it('should send auth, tenant, organization, trace headers, and interpolated body', async () => {
        mockFetch.mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ ok: true }),
        } as any)
        const { context } = createOpenMercatoContext()
        const action: Action = {
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: '{"entityId":"{{entityId}}","priority":"{{data.priority}}"}',
          },
        }

        await executeAction(action, context)

        const [url, options] = mockFetch.mock.calls[0] as any
        expect(url).toBe('http://localhost:3000/api/business_rules/rules')
        expect(options.headers.Authorization).toMatch(/^apikey omk_/)
        expect(options.headers['X-Tenant-Id']).toBe('tenant-456')
        expect(options.headers['X-Organization-Id']).toBe('org-789')
        expect(options.headers['X-Business-Rule-Id']).toBe('RULE-001')
        expect(options.headers['X-Business-Rule-Name']).toBe('Work Order Guard')
        expect(options.headers['X-Business-Rule-Entity-Type']).toBe('WorkOrder')
        expect(options.headers['X-Business-Rule-Entity-Id']).toBe('wo-001')
        expect(JSON.parse(options.body)).toEqual({ entityId: 'wo-001', priority: 'HIGH' })
      })

      it('preserves quotes in a JSON string and serializes bare placeholders as typed values', async () => {
        mockFetch.mockResolvedValue(new Response('{}', { headers: { 'content-type': 'application/json' } }))
        const displayName = 'Marta "MJ" Nowak'
        const options = { weekdays: ['Monday'], retries: 2 }
        const { context } = createOpenMercatoContext({
          data: { displayName, options, enabled: true },
        })
        await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: '{"displayName":"{{data.displayName}}","options":{{data.options}},"enabled":{{data.enabled}}}',
          },
        }, context)

        const requestBody = mockFetch.mock.calls[0]?.[1]?.body
        expect(typeof requestBody).toBe('string')
        expect(JSON.parse(String(requestBody))).toEqual({ displayName, options, enabled: true })
      })

      it('should mark the action as failed on non-2xx responses', async () => {
        mockFetch.mockResolvedValue({
          ok: false,
          status: 403,
          statusText: 'Forbidden',
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: 'Forbidden' }),
        } as any)
        const { context } = createOpenMercatoContext()

        const result = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'GET',
            apiKeyId: apiKeyProfileId,
          },
        }, context)

        expect(result.success).toBe(false)
        expect(result.error).toContain('CALL_OPEN_MERCATO request failed with status 403')
      })

      it('should refuse endpoints that are not in the current OpenMercato options', async () => {
        const { context } = createOpenMercatoContext()

        const result = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: 'https://example.com/api/business_rules/rules',
            method: 'GET',
            apiKeyId: apiKeyProfileId,
          },
        }, context)

        expect(result.success).toBe(false)
        expect(result.error).toContain('currently available /api/* endpoint')
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('resolves the endpoint from registered API route manifests when openMercatoEndpointOptions is omitted', async () => {
        const { registerApiRouteManifests } = await import('@open-mercato/shared/modules/registry')
        const { registerModules } = await import('@open-mercato/shared/lib/modules/registry')
        const loadTarget = jest.fn(async () => ({
          openApi: { methods: { GET: { summary: 'List people' } } },
        }))
        const loadOther = jest.fn(async () => ({}))
        registerModules([{ id: 'customers' }])
        registerApiRouteManifests([
          { moduleId: 'customers', kind: 'route-file', path: '/customers/people', methods: ['GET'], load: loadTarget },
          { moduleId: 'sales', kind: 'route-file', path: '/sales/orders', methods: ['GET'], load: loadOther },
        ])
        mockSuccessfulResponse()
        const { context, createdApiKeys } = createOpenMercatoContext({
          openMercatoEndpointOptions: undefined,
        })

        try {
          const result = await executeAction({
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: '/api/customers/people',
              method: 'GET',
              apiKeyId: apiKeyProfileId,
            },
          }, context)

          expect(result.success).toBe(true)
          expect(loadTarget).toHaveBeenCalledTimes(1)
          expect(loadOther).not.toHaveBeenCalled()
          expect(createdApiKeys).toHaveLength(1)
          expect(mockFetch).toHaveBeenCalledTimes(1)
          expect(mockFetch.mock.calls[0]?.[0]).toBe('http://localhost:3000/api/customers/people')
        } finally {
          registerApiRouteManifests([])
        }
      })

      it('fails closed when route.load() throws or endpoint is excluded with openMercatoEndpointOptions omitted', async () => {
        const { registerApiRouteManifests } = await import('@open-mercato/shared/modules/registry')
        const { registerModules } = await import('@open-mercato/shared/lib/modules/registry')
        const loadExcluded = jest.fn(async () => ({}))
        registerModules([{ id: 'customers' }])
        registerApiRouteManifests([
          {
            moduleId: 'customers',
            kind: 'route-file',
            path: '/customers/broken',
            methods: ['GET'],
            load: async () => {
              throw new Error('broken route')
            },
          },
          {
            moduleId: 'business_rules',
            kind: 'route-file',
            path: '/business_rules/execute',
            methods: ['POST'],
            load: loadExcluded,
          },
        ])
        mockSuccessfulResponse()
        const { context, createdApiKeys } = createOpenMercatoContext({
          openMercatoEndpointOptions: undefined,
        })

        try {
          const brokenResult = await executeAction({
            type: 'CALL_OPEN_MERCATO',
            config: { endpoint: '/api/customers/broken', method: 'GET', apiKeyId: apiKeyProfileId },
          }, context)
          expect(brokenResult.success).toBe(false)
          expect(brokenResult.error).toContain('currently available /api/* endpoint')

          const excludedResult = await executeAction({
            type: 'CALL_OPEN_MERCATO',
            config: { endpoint: '/api/business_rules/execute', method: 'POST', apiKeyId: apiKeyProfileId },
          }, context)
          expect(excludedResult.success).toBe(false)
          expect(excludedResult.error).toContain('currently available /api/* endpoint')
          expect(loadExcluded).not.toHaveBeenCalled()
          expect(createdApiKeys).toHaveLength(0)
          expect(mockFetch).not.toHaveBeenCalled()
        } finally {
          registerApiRouteManifests([])
        }
      })

      it('interpolates JSON string bodies with quoted and unquoted tokens and handles adversarial open-brace and open-quote payloads in linear time', async () => {
        mockSuccessfulResponse()
        const { context } = createOpenMercatoContext({
          data: {
            ...baseContext.data,
            quantity: 7,
          },
        })

        const normalResult = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: '{"message":"Hello \\"{{user.email}}\\"","quantity":{{data.quantity}}}',
          },
        }, context)

        expect(normalResult.success).toBe(true)
        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:3000/api/business_rules/rules',
          expect.objectContaining({
            body: JSON.stringify({
              message: 'Hello "test@example.com"',
              quantity: 7,
            }),
          }),
        )

        mockFetch.mockClear()
        const adversarialBraces = '{'.repeat(80_000)
        const braceStart = performance.now()
        const braceResult = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: adversarialBraces,
          },
        }, context)
        expect(performance.now() - braceStart).toBeLessThan(1_000)
        expect(braceResult.success).toBe(true)
        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:3000/api/business_rules/rules',
          expect.objectContaining({
            body: JSON.stringify(adversarialBraces),
          }),
        )

        mockFetch.mockClear()
        const adversarialQuotes = '"' + '\\"'.repeat(40_000)
        const quoteStart = performance.now()
        const quoteResult = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: adversarialQuotes,
          },
        }, context)
        expect(performance.now() - quoteStart).toBeLessThan(1_000)
        expect(quoteResult.success).toBe(true)
        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:3000/api/business_rules/rules',
          expect.objectContaining({
            body: JSON.stringify(adversarialQuotes),
          }),
        )

        mockFetch.mockClear()
        const escapedBackslashResult = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: '{"path":"C:\\\\","quantity":{{data.quantity}}}',
          },
        }, context)
        expect(escapedBackslashResult.success).toBe(true)
        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:3000/api/business_rules/rules',
          expect.objectContaining({
            body: JSON.stringify({ path: 'C:\\', quantity: 7 }),
          }),
        )

        mockFetch.mockClear()
        const trailingBackslashResult = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: '"abc\\',
          },
        }, context)
        expect(trailingBackslashResult.success).toBe(true)
        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:3000/api/business_rules/rules',
          expect.objectContaining({
            body: JSON.stringify('"abc\\'),
          }),
        )

        mockFetch.mockClear()
        const unresolvedTokenResult = await executeAction({
          type: 'CALL_OPEN_MERCATO',
          config: {
            endpoint: '/api/business_rules/rules',
            method: 'POST',
            apiKeyId: apiKeyProfileId,
            body: '{"quantity":{{data.missing}}}',
          },
        }, context)
        expect(unresolvedTokenResult.success).toBe(true)
        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:3000/api/business_rules/rules',
          expect.objectContaining({
            body: JSON.stringify('{"quantity":{{data.missing}}}'),
          }),
        )
      })
    })

    describe('EMIT_EVENT', () => {
      it('should execute EMIT_EVENT action', async () => {
        const action: Action = {
          type: 'EMIT_EVENT',
          config: {
            event: 'work_order.status_changed',
            payload: {
              workOrderId: 'wo-001',
              newStatus: 'RELEASED',
            },
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(true)
        expect(result.result).toEqual({
          type: 'EMIT_EVENT',
          event: 'work_order.status_changed',
          payload: {
            workOrderId: 'wo-001',
            newStatus: 'RELEASED',
          },
        })
      })

      it('should throw error if event name is not provided', async () => {
        const action: Action = {
          type: 'EMIT_EVENT',
          config: {
            payload: {},
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('requires an event name')
      })

      it('should throw error if event name is empty string', async () => {
        const action: Action = {
          type: 'EMIT_EVENT',
          config: {
            event: '   ',
            payload: {},
          },
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('non-empty event name')
      })
    })

    describe('Unknown action type', () => {
      it('should handle unknown action type', async () => {
        const action: Action = {
          type: 'UNKNOWN_ACTION',
        }

        const result = await executeAction(action, baseContext)

        expect(result.success).toBe(false)
        expect(result.error).toContain('Unknown action type')
      })
    })
  })

  describe('executeActions', () => {
    it('should execute multiple actions in sequence', async () => {
      const actions: Action[] = [
        {
          type: 'LOG',
          config: {
            message: 'First action',
          },
        },
        {
          type: 'ALLOW_TRANSITION',
          config: {
            message: 'Allowed',
          },
        },
        {
          type: 'NOTIFY',
          config: {
            recipients: ['user@example.com'],
            message: 'Notification',
          },
        },
      ]

      const outcome = await executeActions(actions, baseContext)

      expect(outcome.success).toBe(true)
      expect(outcome.results).toHaveLength(3)
      expect(outcome.results.every((r) => r.success)).toBe(true)
      expect(outcome.totalTime).toBeGreaterThanOrEqual(0)
      expect(outcome.errors).toBeUndefined()
    })

    it('should continue execution even if one action fails', async () => {
      const actions: Action[] = [
        {
          type: 'LOG',
          config: {
            message: 'First action',
          },
        },
        {
          type: 'SET_FIELD',
          config: {
            // Missing field - will fail
            value: 'some-value',
          },
        },
        {
          type: 'LOG',
          config: {
            message: 'Third action',
          },
        },
      ]

      const outcome = await executeActions(actions, baseContext)

      expect(outcome.success).toBe(false)
      expect(outcome.results).toHaveLength(3)
      expect(outcome.results[0].success).toBe(true)
      expect(outcome.results[1].success).toBe(false)
      expect(outcome.results[2].success).toBe(true)
      expect(outcome.errors).toBeDefined()
      expect(outcome.errors).toHaveLength(1)
    })

    it('should collect errors from all failed actions', async () => {
      const actions: Action[] = [
        {
          type: 'UNKNOWN_ACTION_1',
        },
        {
          type: 'UNKNOWN_ACTION_2',
        },
      ]

      const outcome = await executeActions(actions, baseContext)

      expect(outcome.success).toBe(false)
      expect(outcome.errors).toHaveLength(2)
      expect(outcome.errors?.[0]).toContain('UNKNOWN_ACTION_1')
      expect(outcome.errors?.[1]).toContain('UNKNOWN_ACTION_2')
    })

    it('should handle empty actions array', async () => {
      const outcome = await executeActions([], baseContext)

      expect(outcome.success).toBe(true)
      expect(outcome.results).toHaveLength(0)
      expect(outcome.totalTime).toBeGreaterThanOrEqual(0)
    })
  })

  describe('interpolateMessage', () => {
    it('should interpolate single variable', () => {
      const result = interpolateMessage('Hello {{user.email}}', baseContext)
      expect(result).toBe('Hello test@example.com')
    })

    it('should interpolate multiple variables', () => {
      const result = interpolateMessage(
        'User {{user.email}} updated {{data.workOrderNumber}}',
        baseContext
      )
      expect(result).toBe('User test@example.com updated WO-12345')
    })

    it('should interpolate nested paths', () => {
      const result = interpolateMessage('Work order status: {{data.status}}', baseContext)
      expect(result).toBe('Work order status: RELEASED')
    })

    it('should handle special values', () => {
      const result = interpolateMessage('Today is {{today}}', baseContext)
      expect(result).toMatch(/^Today is \d{4}-\d{2}-\d{2}$/)
    })

    it('should preserve template if value not found', () => {
      const result = interpolateMessage('Value: {{nonexistent.field}}', baseContext)
      expect(result).toBe('Value: {{nonexistent.field}}')
    })

    it('should handle multiple occurrences of same variable', () => {
      const result = interpolateMessage(
        '{{user.email}} - {{user.email}}',
        baseContext
      )
      expect(result).toBe('test@example.com - test@example.com')
    })

    it('should handle empty template', () => {
      const result = interpolateMessage('', baseContext)
      expect(result).toBe('')
    })

    it('should handle template with no variables', () => {
      const result = interpolateMessage('Static message', baseContext)
      expect(result).toBe('Static message')
    })

    it('should handle whitespace in variable names', () => {
      const result = interpolateMessage('User: {{ user.email }}', baseContext)
      expect(result).toBe('User: test@example.com')
    })

    it('should convert non-string values to strings', () => {
      const contextWithNumbers = {
        ...baseContext,
        data: {
          ...baseContext.data,
          quantity: 42,
        },
      }

      const result = interpolateMessage('Quantity: {{data.quantity}}', contextWithNumbers)
      expect(result).toBe('Quantity: 42')
    })

    it('should handle null and undefined gracefully', () => {
      const contextWithNulls = {
        ...baseContext,
        data: {
          nullValue: null,
          undefinedValue: undefined,
        },
      }

      const result1 = interpolateMessage('Value: {{data.nullValue}}', contextWithNulls)
      expect(result1).toBe('Value: {{data.nullValue}}')

      const result2 = interpolateMessage('Value: {{data.undefinedValue}}', contextWithNulls)
      expect(result2).toBe('Value: {{data.undefinedValue}}')
    })

    it('should preserve braced-token edge cases', () => {
      expect(interpolateMessage('{{{user.email}}}', baseContext)).toBe('{{{user.email}}}')
      expect(interpolateMessage('{{}}', baseContext)).toBe('{{}}')
      expect(interpolateMessage('{{user.email}x}}', baseContext)).toBe('{{user.email}x}}')
      expect(interpolateMessage('{{x}{{user.email}}', baseContext)).toBe('{{x}test@example.com')
    })

    it('should handle large open-brace payloads in linear time without blocking', () => {
      const adversarial = '{'.repeat(80_000)
      const start = performance.now()
      const result = interpolateMessage(adversarial, baseContext)
      const elapsedMs = performance.now() - start

      expect(result).toBe(adversarial)
      expect(elapsedMs).toBeLessThan(1_000)
    })
  })
})
