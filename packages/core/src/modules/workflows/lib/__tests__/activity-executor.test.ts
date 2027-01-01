/**
 * Activity Executor Unit Tests
 */

const mockLoggerInstance = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  child: jest.fn(),
}
mockLoggerInstance.child.mockImplementation(() => mockLoggerInstance)

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => mockLoggerInstance),
}))

import { EntityManager } from '@mikro-orm/core'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AwilixContainer } from 'awilix'
import { createModuleEvents } from '@open-mercato/shared/modules/events'
import '../../events'
import '../../../payment_gateways/events'
import '../../../query_index/events'
import '../../../sales/events'
import { WorkflowInstance } from '../../data/entities'
import * as activityExecutor from '../activity-executor'
import type { ActivityDefinition, ActivityContext } from '../activity-executor'
import {
  clearWorkflowSafeCommandsForTests,
  registerWorkflowSafeCommands,
} from '../workflow-safe-commands'

const realFetch = global.fetch

// Mock global fetch
global.fetch = jest.fn()

createModuleEvents({
  moduleId: 'workflow_emit_security_test',
  events: [
    { id: 'test.event', label: 'Test event', workflowEmittable: true },
    {
      id: 'workflow_emit_security_test.private_coordination',
      label: 'Private coordination',
      crossProcessBroadcast: true,
    },
  ] as const,
})

describe('Activity Executor (Unit Tests)', () => {
  let mockEm: jest.Mocked<EntityManager>
  let mockContainer: jest.Mocked<AwilixContainer>
  let mockInstance: WorkflowInstance
  let mockContext: ActivityContext

  const testInstanceId = 'test-instance-id'
  const testTenantId = 'test-tenant-id'
  const testOrgId = 'test-org-id'

  beforeEach(() => {
    clearWorkflowSafeCommandsForTests()

    // Create mock EntityManager
    mockEm = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn(),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn(),
    } as any

    // Create mock DI container
    mockContainer = {
      resolve: jest.fn(),
    } as any

    // Create mock workflow instance
    mockInstance = {
      id: testInstanceId,
      definitionId: 'test-definition-id',
      workflowId: 'test-workflow',
      version: 1,
      currentStepId: 'step-1',
      status: 'RUNNING',
      context: {
        user: { email: 'user@example.com', name: 'John Doe' },
        orderId: 'order-123',
      },
      startedAt: new Date(),
      retryCount: 0,
      tenantId: testTenantId,
      organizationId: testOrgId,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as WorkflowInstance

    // Create mock context
    mockContext = {
      workflowInstance: mockInstance,
      workflowContext: mockInstance.context,
      userId: 'user-123',
    }

    // Reset mocks
    jest.clearAllMocks()
    ;(global.fetch as jest.Mock).mockClear()
  })

  // ============================================================================
  // SEND_EMAIL Activity Tests
  // ============================================================================

  describe('SEND_EMAIL activity', () => {
    test('should report sent:false with simulated:true and reason when no email service is registered', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-1',
        activityName: 'Welcome Email',
        activityType: 'SEND_EMAIL',
        config: {
          to: 'user@example.com',
          subject: 'Welcome!',
          body: 'Welcome to our service',
        },
      }

      // No email service available
      mockContainer.resolve.mockImplementation(() => {
        throw new Error('emailService not registered')
      })

      mockLoggerInstance.info.mockClear()
      mockLoggerInstance.warn.mockClear()

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.sent).toBe(false)
      expect(result.output.simulated).toBe(true)
      expect(result.output.reason).toBe('no-email-service')
      expect(result.output.to).toBe('user@example.com')
      expect(result.output.via).toBe('console')
      expect(mockLoggerInstance.info).toHaveBeenCalledWith(
        'Send email activity invoked',
        expect.objectContaining({ subject: 'Welcome!' }),
      )
      expect(mockLoggerInstance.warn).toHaveBeenCalledWith(
        expect.stringContaining('no registered email service'),
        expect.objectContaining({ subject: 'Welcome!' }),
      )
    })

    test('should execute SEND_EMAIL with email service if available', async () => {
      const mockEmailService = {
        send: jest.fn().mockResolvedValue({ messageId: 'msg-123' }),
      }

      mockContainer.resolve.mockReturnValue(mockEmailService)

      const activity: ActivityDefinition = {
        activityId: 'activity-2',
        activityName: 'Welcome Email',
        activityType: 'SEND_EMAIL',
        config: {
          to: 'user@example.com',
          subject: 'Welcome!',
          template: 'welcome',
          templateData: { name: 'John' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.via).toBe('emailService')
      expect(result.output.sent).toBe(true)
      expect(result.output.simulated).toBeUndefined()
      expect(mockEmailService.send).toHaveBeenCalledWith({
        to: 'user@example.com',
        subject: 'Welcome!',
        template: 'welcome',
        templateData: { name: 'John' },
        body: undefined,
        signal: undefined,
      })
    })

    test('should propagate a real send failure instead of reporting sent:true', async () => {
      const mockEmailService = {
        send: jest.fn().mockRejectedValue(new Error('SMTP connection refused')),
      }

      mockContainer.resolve.mockReturnValue(mockEmailService)

      await expect(
        activityExecutor.executeSendEmail(
          { to: 'user@example.com', subject: 'Welcome!' },
          mockContext,
          mockContainer
        )
      ).rejects.toThrow('SMTP connection refused')
    })

    test('should surface send failures through the activity retry loop', async () => {
      const mockEmailService = {
        send: jest.fn().mockRejectedValue(new Error('SMTP connection refused')),
      }

      mockContainer.resolve.mockReturnValue(mockEmailService)

      const activity: ActivityDefinition = {
        activityId: 'activity-2b',
        activityName: 'Failing Email',
        activityType: 'SEND_EMAIL',
        config: {
          to: 'user@example.com',
          subject: 'Welcome!',
        },
        retryPolicy: {
          maxAttempts: 2,
          initialIntervalMs: 1,
          backoffCoefficient: 1,
          maxIntervalMs: 10,
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('SMTP connection refused')
      expect(mockEmailService.send).toHaveBeenCalledTimes(2)
    })

    test('should fail SEND_EMAIL if missing required fields', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-3',
        activityName: 'Invalid Email',
        activityType: 'SEND_EMAIL',
        config: {
          to: 'user@example.com',
          // Missing subject
        },
      }

      mockContainer.resolve.mockImplementation(() => {
        throw new Error('emailService not registered')
      })

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('requires "to" and "subject"')
    })

    test('should interpolate variables in SEND_EMAIL config', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-4',
        activityName: 'Dynamic Email',
        activityType: 'SEND_EMAIL',
        config: {
          to: '{{user.email}}',
          subject: 'Hello {{user.name}}',
          body: 'Your order {{orderId}} is ready',
        },
      }

      mockContainer.resolve.mockImplementation(() => {
        throw new Error('emailService not registered')
      })

      mockLoggerInstance.info.mockClear()

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.to).toBe('user@example.com')
      expect(result.output.subject).toBe('Hello John Doe')
      expect(mockLoggerInstance.info).toHaveBeenCalledWith(
        'Send email activity invoked',
        expect.objectContaining({ subject: 'Hello John Doe' }),
      )
    })
  })

  // ============================================================================
  // EMIT_EVENT Activity Tests
  // ============================================================================

  describe('EMIT_EVENT activity', () => {
    test('should execute EMIT_EVENT activity successfully', async () => {
      const mockEventBus = {
        emitEvent: jest.fn().mockResolvedValue(undefined),
      }

      mockContainer.resolve.mockReturnValue(mockEventBus)

      const activity: ActivityDefinition = {
        activityId: 'activity-5',
        activityName: 'Order Created Event',
        activityType: 'EMIT_EVENT',
        config: {
          eventName: 'workflows.example.order_created',
          payload: {
            orderId: 'order-123',
            status: 'pending',
            tenantId: 'untrusted-tenant',
            organizationId: 'untrusted-org',
            organizationIds: ['untrusted-org'],
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.emitted).toBe(true)
      expect(result.output.eventName).toBe('workflows.example.order_created')
      expect(result.output.payload).not.toHaveProperty('organizationIds')
      expect(mockEventBus.emitEvent).toHaveBeenCalledWith(
        'workflows.example.order_created',
        expect.objectContaining({
          orderId: 'order-123',
          status: 'pending',
          tenantId: testTenantId,
          organizationId: testOrgId,
          _workflow: expect.objectContaining({
            workflowInstanceId: testInstanceId,
            tenantId: testTenantId,
          }),
        }),
        {
          organizationId: testOrgId,
          tenantId: testTenantId,
          signal: undefined,
        },
      )
    })

    test('should not interpolate non-allowlisted env vars into event payloads', async () => {
      const originalSecret = process.env.OM_WORKFLOWS_TEST_EVENT_SECRET
      process.env.OM_WORKFLOWS_TEST_EVENT_SECRET = 'event-secret-value'

      const mockEventBus = {
        emitEvent: jest.fn().mockResolvedValue(undefined),
      }

      mockContainer.resolve.mockReturnValue(mockEventBus)

      const activity: ActivityDefinition = {
        activityId: 'activity-event-secret',
        activityName: 'Sensitive Event',
        activityType: 'EMIT_EVENT',
        config: {
          eventName: 'test.event',
          payload: {
            secret: '{{env.OM_WORKFLOWS_TEST_EVENT_SECRET}}',
            message: 'prefix {{env.OM_WORKFLOWS_TEST_EVENT_SECRET}} suffix',
          },
        },
      }

      try {
        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(true)
        expect(mockEventBus.emitEvent).toHaveBeenCalledWith(
          'test.event',
          expect.objectContaining({
            secret: '',
            message: 'prefix  suffix',
          }),
          {
            organizationId: testOrgId,
            tenantId: testTenantId,
            signal: undefined,
          },
        )
      } finally {
        if (originalSecret === undefined) {
          delete process.env.OM_WORKFLOWS_TEST_EVENT_SECRET
        } else {
          process.env.OM_WORKFLOWS_TEST_EVENT_SECRET = originalSecret
        }
      }
    })

    test('rejects private cross-process coordination events', async () => {
      const mockEventBus = {
        emitEvent: jest.fn().mockResolvedValue(undefined),
      }
      mockContainer.resolve.mockReturnValue(mockEventBus)

      const activity: ActivityDefinition = {
        activityId: 'activity-private-event',
        activityName: 'Spoof private coordination event',
        activityType: 'EMIT_EVENT',
        config: {
          eventName: 'workflow_emit_security_test.private_coordination',
          payload: {
            id: 'foreign-record-id',
            tenantId: 'foreign-tenant-id',
            organizationId: 'foreign-organization-id',
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext,
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('cannot emit private cross-process event')
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
    })

    test.each(['unknown.event', 'query_index.purge', 'payment_gateways.payment.captured'])(
      'refuses event %s without emission permission',
      async (eventName) => {
        const emitEvent = jest.fn()
        mockContainer.resolve.mockReturnValue({ emitEvent })
        await expect(activityExecutor.executeEmitEvent({ eventName }, mockContext, mockContainer))
          .rejects.toThrow('cannot emit event')
        expect(emitEvent).not.toHaveBeenCalled()
      },
    )

    test('should fail EMIT_EVENT when a payload value stays unresolved', async () => {
      // The original bug was invisible because nothing objected. On the emit path
      // that is worse than on the command path: the emission is fire-and-forget and
      // no subscriber validates the shape, so a literal '{{context.orderId}}' would
      // reach every consumer silently (issue #4334).
      const mockEventBus = {
        emitEvent: jest.fn().mockResolvedValue(undefined),
      }

      mockContainer.resolve.mockReturnValue(mockEventBus)

      const activity: ActivityDefinition = {
        activityId: 'activity-5d',
        activityName: 'Approval Event With Missing Context Key',
        activityType: 'EMIT_EVENT',
        config: {
          eventName: 'sales.order.approval.approved',
          payload: { orderId: '{{context.id}}', decidedBy: 'user-1' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('unresolved template variables')
      expect(result.error).toContain('orderId')
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
    })

    test('should fail EMIT_EVENT when a nested payload value stays unresolved', async () => {
      const mockEventBus = {
        emitEvent: jest.fn().mockResolvedValue(undefined),
      }

      mockContainer.resolve.mockReturnValue(mockEventBus)

      const activity: ActivityDefinition = {
        activityId: 'activity-5e',
        activityName: 'Approval Event With Nested Missing Key',
        activityType: 'EMIT_EVENT',
        config: {
          eventName: 'sales.order.approval.approved',
          payload: { order: { id: '{{context.missing}}' }, decidedBy: 'user-1' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('order.id')
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
    })

    test('should fail EMIT_EVENT if event bus not available', async () => {
      mockContainer.resolve.mockImplementation(() => {
        throw new Error('eventBus not registered')
      })

      const activity: ActivityDefinition = {
        activityId: 'activity-6',
        activityName: 'Test Event',
        activityType: 'EMIT_EVENT',
        config: {
          eventName: 'test.event',
          payload: {},
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('eventBus not registered')
    })

    test('should fail EMIT_EVENT if missing eventName', async () => {
      const mockEventBus = {
        emitEvent: jest.fn().mockResolvedValue(undefined),
      }

      mockContainer.resolve.mockReturnValue(mockEventBus)

      const activity: ActivityDefinition = {
        activityId: 'activity-7',
        activityName: 'Invalid Event',
        activityType: 'EMIT_EVENT',
        config: {
          // Missing eventName
          payload: {},
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('requires "eventName"')
    })
  })

  // ============================================================================
  // UPDATE_ENTITY Activity Tests
  // ============================================================================

  describe('UPDATE_ENTITY activity', () => {
    test('should execute UPDATE_ENTITY activity successfully', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({
          result: { id: 'order-123', status: 'confirmed' },
          logEntry: { id: 'log-123' },
        }),
      }
      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(true),
      }

      registerWorkflowSafeCommands([
        // `defaultEnabled` mirrors the real sales registration: this is the one
        // command that predates the tenant enablement gate, so it stays
        // reachable for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])

      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'rbacService') return mockRbacService as any
        if (name === 'commandBus') return mockCommandBus as any
        throw new Error(`Unexpected service: ${name}`)
      })

      const activity: ActivityDefinition = {
        activityId: 'activity-8',
        activityName: 'Update Order Status',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'sales.orders.update',
          input: {
            id: 'order-123',
            statusEntryId: 'status-confirmed-id',
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.executed).toBe(true)
      expect(result.output.commandId).toBe('sales.orders.update')
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        'user-123',
        ['sales.orders.manage'],
        { tenantId: testTenantId, organizationId: testOrgId },
      )
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'sales.orders.update',
        expect.objectContaining({
          input: expect.objectContaining({
            id: 'order-123',
            statusEntryId: 'status-confirmed-id',
          }),
          ctx: expect.objectContaining({
            auth: expect.objectContaining({
              sub: 'user-123',
              isSuperAdmin: false,
            }),
          }),
        })
      )
    })

    test('should fail UPDATE_ENTITY when a template variable stays unresolved', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({ result: {}, logEntry: { id: 'log-1' } }),
      }

      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(true),
      }

      registerWorkflowSafeCommands([
        // Grandfathered: this command was reachable before the tenant
        // enablement gate, so it stays on for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])

      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'rbacService') return mockRbacService as any
        if (name === 'commandBus') return mockCommandBus as any
        throw new Error(`Unexpected service: ${name}`)
      })

      const activity: ActivityDefinition = {
        activityId: 'activity-8b',
        activityName: 'Update Order With Missing Context Key',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'sales.orders.update',
          input: { id: '{{context.id}}', statusEntryId: 'status-approved-id' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('unresolved template variables')
      expect(result.error).toContain('id')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    test('should execute UPDATE_ENTITY when the context provides the templated id', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({
          result: { id: 'order-456' },
          logEntry: { id: 'log-456' },
        }),
      }

      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(true),
      }

      registerWorkflowSafeCommands([
        // Grandfathered: this command was reachable before the tenant
        // enablement gate, so it stays on for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])

      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'rbacService') return mockRbacService as any
        if (name === 'commandBus') return mockCommandBus as any
        throw new Error(`Unexpected service: ${name}`)
      })
      mockContext.workflowContext.orderId = 'order-456'

      const activity: ActivityDefinition = {
        activityId: 'activity-8c',
        activityName: 'Update Order From Context',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'sales.orders.update',
          input: { id: '{{context.orderId}}', statusEntryId: 'status-approved-id' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'sales.orders.update',
        expect.objectContaining({
          input: expect.objectContaining({ id: 'order-456' }),
        })
      )
    })

    test('should fail UPDATE_ENTITY when a nested input value stays unresolved', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({ result: {}, logEntry: { id: 'log-2' } }),
      }

      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(true),
      }

      registerWorkflowSafeCommands([
        // Grandfathered: this command was reachable before the tenant
        // enablement gate, so it stays on for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])

      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'rbacService') return mockRbacService as any
        if (name === 'commandBus') return mockCommandBus as any
        throw new Error(`Unexpected service: ${name}`)
      })

      const activity: ActivityDefinition = {
        activityId: 'activity-8d',
        activityName: 'Update Order With Nested Missing Key',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'sales.orders.update',
          input: {
            id: '{{context.orderId}}',
            metadata: { approvedBy: '{{context.completedBy}}' },
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('metadata.approvedBy')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    describe('audit correlation', () => {
      const instanceUuid = '11111111-1111-4111-8111-111111111111'
      const proposalUuid = '22222222-2222-4222-8222-222222222222'

      type BridgeStub = { verifyProposalForInstance?: jest.Mock } | 'absent'

      function runUpdateEntity(workflowContext: Record<string, unknown>, bridge: BridgeStub = 'absent') {
        const execute = jest.fn().mockResolvedValue({ result: { id: 'order-123' }, logEntry: { id: 'log-1' } })
        registerWorkflowSafeCommands([
          { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
        ])
        mockContainer.resolve.mockImplementation((name: string) => {
          if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) } as never
          if (name === 'commandBus') return { execute } as never
          if (name === 'agentWorkflowBridge' && bridge !== 'absent') return bridge as never
          throw new Error(`Unexpected service: ${name}`)
        })
        const activity: ActivityDefinition = {
          activityId: 'activity-correlation',
          activityName: 'Apply Proposal',
          activityType: 'UPDATE_ENTITY',
          config: { commandId: 'sales.orders.update', input: { id: 'order-123' } },
        }
        return activityExecutor
          .executeActivity(mockEm, mockContainer, activity, { ...mockContext, workflowContext })
          .then((result) => ({ result, execute }))
      }

      function executedCtx(execute: jest.Mock): Record<string, unknown> {
        const [, options] = execute.mock.calls[0] as [string, { ctx: Record<string, unknown> }]
        return options.ctx
      }

      beforeEach(() => {
        mockInstance.id = instanceUuid as WorkflowInstance['id']
      })

      test('stamps the disposed proposal id once the peer verifies it belongs to this instance', async () => {
        const verifyProposalForInstance = jest.fn().mockResolvedValue(true)
        const { result, execute } = await runUpdateEntity(
          { proposalId: proposalUuid, disposition: 'approved' },
          { verifyProposalForInstance },
        )
        expect(result.success).toBe(true)
        expect(verifyProposalForInstance).toHaveBeenCalledWith({
          proposalId: proposalUuid,
          workflowInstanceId: instanceUuid,
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
        expect(executedCtx(execute).auditCorrelation).toEqual({
          workflowInstanceId: instanceUuid,
          proposalId: proposalUuid,
        })
      })

      test('falls back to the inline agentProposalId key', async () => {
        const verifyProposalForInstance = jest.fn().mockResolvedValue(true)
        const { execute } = await runUpdateEntity({ agentProposalId: proposalUuid }, { verifyProposalForInstance })
        expect(executedCtx(execute).auditCorrelation).toEqual({
          workflowInstanceId: instanceUuid,
          proposalId: proposalUuid,
        })
      })

      test('drops a proposal id the peer does not verify for this instance', async () => {
        const verifyProposalForInstance = jest.fn().mockResolvedValue(false)
        const { result, execute } = await runUpdateEntity({ proposalId: proposalUuid }, { verifyProposalForInstance })
        expect(result.success).toBe(true)
        expect(executedCtx(execute).auditCorrelation).toEqual({ workflowInstanceId: instanceUuid })
      })

      test('drops the proposal id when the agent_orchestrator peer is absent', async () => {
        const { execute } = await runUpdateEntity({ proposalId: proposalUuid })
        expect(executedCtx(execute).auditCorrelation).toEqual({ workflowInstanceId: instanceUuid })
      })

      test('drops the proposal id when the peer bridge has no verification method', async () => {
        const { execute } = await runUpdateEntity({ proposalId: proposalUuid }, {})
        expect(executedCtx(execute).auditCorrelation).toEqual({ workflowInstanceId: instanceUuid })
      })

      test('drops the proposal id and still writes when verification throws', async () => {
        const verifyProposalForInstance = jest.fn().mockRejectedValue(new Error('db down'))
        const { result, execute } = await runUpdateEntity({ proposalId: proposalUuid }, { verifyProposalForInstance })
        expect(result.success).toBe(true)
        expect(executedCtx(execute).auditCorrelation).toEqual({ workflowInstanceId: instanceUuid })
      })

      test('never asks the peer about a proposal id that is not a uuid', async () => {
        const verifyProposalForInstance = jest.fn().mockResolvedValue(true)
        const { execute } = await runUpdateEntity({ proposalId: 'not-a-uuid' }, { verifyProposalForInstance })
        expect(verifyProposalForInstance).not.toHaveBeenCalled()
        expect(executedCtx(execute).auditCorrelation).toEqual({ workflowInstanceId: instanceUuid })
      })

      test('stamps only the instance when no proposal is in the context', async () => {
        const verifyProposalForInstance = jest.fn().mockResolvedValue(true)
        const { execute } = await runUpdateEntity({ proposalId: 42, agentProposalId: '' }, { verifyProposalForInstance })
        expect(verifyProposalForInstance).not.toHaveBeenCalled()
        expect(executedCtx(execute).auditCorrelation).toEqual({ workflowInstanceId: instanceUuid })
      })

      test('stamps nothing when the instance has no id, even with a proposal in the context', async () => {
        mockInstance.id = '' as WorkflowInstance['id']
        const verifyProposalForInstance = jest.fn().mockResolvedValue(true)
        const { execute } = await runUpdateEntity({ proposalId: proposalUuid }, { verifyProposalForInstance })
        expect(verifyProposalForInstance).not.toHaveBeenCalled()
        expect(executedCtx(execute)).not.toHaveProperty('auditCorrelation')
      })
    })

    test('should fail UPDATE_ENTITY if command is not workflow-safe', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({ result: {} }),
      }

      mockContainer.resolve.mockReturnValue(mockCommandBus as any)

      const activity: ActivityDefinition = {
        activityId: 'activity-8b',
        activityName: 'Delete User',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'auth.users.delete',
          input: { id: 'user-456' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('command is not allowed')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    test('should fail UPDATE_ENTITY if workflow has no real user context', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({ result: {} }),
      }

      registerWorkflowSafeCommands([
        // `defaultEnabled` mirrors the real sales registration: this is the one
        // command that predates the tenant enablement gate, so it stays
        // reachable for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])
      mockContainer.resolve.mockReturnValue(mockCommandBus as any)

      const activity: ActivityDefinition = {
        activityId: 'activity-8c',
        activityName: 'Update Order Status',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'sales.orders.update',
          input: { id: 'order-123' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        { ...mockContext, userId: undefined }
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('authenticated workflow user')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    test('should fail UPDATE_ENTITY if actor lacks the required command feature', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({ result: {} }),
      }
      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(false),
      }

      registerWorkflowSafeCommands([
        // `defaultEnabled` mirrors the real sales registration: this is the one
        // command that predates the tenant enablement gate, so it stays
        // reachable for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])
      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'rbacService') return mockRbacService as any
        if (name === 'commandBus') return mockCommandBus as any
        throw new Error(`Unexpected service: ${name}`)
      })

      const activity: ActivityDefinition = {
        activityId: 'activity-8d',
        activityName: 'Update Order Status',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'sales.orders.update',
          input: { id: 'order-123' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('command is not authorized')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    describe('refusals that no retry can change (#11272)', () => {
      const salesOrderApprovalRetryPolicy = {
        maxAttempts: 3,
        initialIntervalMs: 1000,
        backoffCoefficient: 2,
        maxIntervalMs: 10000,
      }

      afterEach(() => {
        jest.useRealTimers()
      })

      async function runWithoutBackoff(
        activity: ActivityDefinition,
        context: ActivityContext,
      ) {
        jest.useFakeTimers()
        const pending = activityExecutor.executeActivity(mockEm, mockContainer, activity, context)
        const settled = jest.fn()
        pending.then(settled, settled)
        for (let tick = 0; tick < 50 && !settled.mock.calls.length; tick += 1) {
          await Promise.resolve()
        }
        expect(settled).toHaveBeenCalled()
        expect(jest.getTimerCount()).toBe(0)
        return pending
      }

      test('fails an event-triggered UPDATE_ENTITY on the first attempt without sleeping through the backoff', async () => {
        const mockCommandBus = { execute: jest.fn().mockResolvedValue({ result: {} }) }
        registerWorkflowSafeCommands([
          { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
        ])
        mockContainer.resolve.mockReturnValue(mockCommandBus)

        const result = await runWithoutBackoff(
          {
            activityId: 'set_pending_status',
            activityName: 'Set Order to Pending Approval',
            activityType: 'UPDATE_ENTITY',
            config: { commandId: 'sales.orders.update', input: { id: 'order-123' } },
            retryPolicy: salesOrderApprovalRetryPolicy,
          },
          { ...mockContext, userId: undefined },
        )

        expect(result.success).toBe(false)
        expect(result.retryCount).toBe(1)
        expect(result.error).toBe('Activity failed after 1 attempts: UPDATE_ENTITY requires an authenticated workflow user')
        expect(mockLoggerInstance.error).not.toHaveBeenCalledWith('Activity failed; will retry', expect.anything())
        expect(mockCommandBus.execute).not.toHaveBeenCalled()
      })

      test('fails an UPDATE_ENTITY for an undeclared command on the first attempt', async () => {
        const mockCommandBus = { execute: jest.fn().mockResolvedValue({ result: {} }) }
        mockContainer.resolve.mockReturnValue(mockCommandBus)

        const result = await runWithoutBackoff(
          {
            activityId: 'set_pending_status',
            activityName: 'Set Order to Pending Approval',
            activityType: 'UPDATE_ENTITY',
            config: { commandId: 'sales.orders.update', input: { id: 'order-123' } },
            retryPolicy: salesOrderApprovalRetryPolicy,
          },
          mockContext,
        )

        expect(result.success).toBe(false)
        expect(result.retryCount).toBe(1)
        expect(result.error).toContain('command is not allowed')
        expect(mockCommandBus.execute).not.toHaveBeenCalled()
      })

      test('keeps retrying a permission denial, which a transient RBAC lookup failure also produces', async () => {
        const mockCommandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true }, logEntry: null }) }
        const mockRbacService = {
          userHasAllFeatures: jest.fn()
            .mockRejectedValueOnce(new Error('timeout exceeded when trying to connect'))
            .mockResolvedValueOnce(true),
        }
        registerWorkflowSafeCommands([
          { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
        ])
        mockContainer.resolve.mockImplementation((name: string) => {
          if (name === 'rbacService') return mockRbacService
          if (name === 'commandBus') return mockCommandBus
          throw new Error(`Unexpected service: ${name}`)
        })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          {
            activityId: 'set_pending_status',
            activityName: 'Set Order to Pending Approval',
            activityType: 'UPDATE_ENTITY',
            config: { commandId: 'sales.orders.update', input: { id: 'order-123' } },
            retryPolicy: { maxAttempts: 2, initialIntervalMs: 1, backoffCoefficient: 1, maxIntervalMs: 1 },
          },
          mockContext,
        )

        expect(result.success).toBe(true)
        expect(result.retryCount).toBe(1)
        expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledTimes(2)
        expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
      })

      test('still retries a command failure that a later attempt can recover from', async () => {
        const mockCommandBus = {
          execute: jest.fn()
            .mockRejectedValueOnce(new Error('deadlock detected'))
            .mockResolvedValueOnce({ result: { ok: true }, logEntry: null }),
        }
        const mockRbacService = { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        registerWorkflowSafeCommands([
          { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
        ])
        mockContainer.resolve.mockImplementation((name: string) => {
          if (name === 'rbacService') return mockRbacService
          if (name === 'commandBus') return mockCommandBus
          throw new Error(`Unexpected service: ${name}`)
        })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          {
            activityId: 'set_pending_status',
            activityName: 'Set Order to Pending Approval',
            activityType: 'UPDATE_ENTITY',
            config: { commandId: 'sales.orders.update', input: { id: 'order-123' } },
            retryPolicy: { maxAttempts: 2, initialIntervalMs: 1, backoffCoefficient: 1, maxIntervalMs: 1 },
          },
          mockContext,
        )

        expect(result.success).toBe(true)
        expect(result.retryCount).toBe(1)
        expect(mockCommandBus.execute).toHaveBeenCalledTimes(2)
      })
    })

    // ------------------------------------------------------------------
    // Tenant enablement gate (tier 2)
    // ------------------------------------------------------------------

    describe('tenant enablement gate', () => {
      const buildActivity = (commandId: string): ActivityDefinition => ({
        activityId: 'activity-enablement',
        activityName: 'Update Entity',
        activityType: 'UPDATE_ENTITY',
        config: { commandId, input: { id: 'record-1' } },
      })

      /**
       * `getValue` returns `undefined` for a tenant with no stored row, which is
       * exactly what `ModuleConfigService` answers when neither a tenant-scoped
       * nor a global row exists.
       */
      const useTenantSettings = (options: {
        storedByTenant?: Record<string, unknown>
        grantedFeatures?: string[]
        commandBus?: unknown
      }) => {
        const getValue = jest.fn(async (_moduleId: string, _name: string, opts?: any) => {
          const tenantId = opts?.scope?.tenantId ?? null
          return options.storedByTenant?.[String(tenantId)]
        })
        const commandBus = options.commandBus ?? {
          execute: jest.fn().mockResolvedValue({ result: { ok: true }, logEntry: { id: 'log-1' } }),
        }
        mockContainer.resolve.mockImplementation((name: string) => {
          if (name === 'moduleConfigService') return { getValue, setValue: jest.fn() } as any
          if (name === 'rbacService') {
            // The executor asks the realm service the question directly
            // (`userHasAllFeatures`) rather than matching a raw grant array
            // itself, and fails closed when the method is absent — so the mock
            // MUST answer that shape, not `getGrantedFeatures`.
            const granted = options.grantedFeatures ?? ['sales.orders.manage', 'customers.deals.manage']
            return {
              userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) =>
                required.every((feature) => granted.includes(feature))
              ),
            } as any
          }
          if (name === 'commandBus') return commandBus as any
          throw new Error(`Unexpected service: ${name}`)
        })
        return { getValue, commandBus: commandBus as { execute: jest.Mock } }
      }

      test('an absent tenant setting keeps today behaviour: the grandfathered command still runs', async () => {
        registerWorkflowSafeCommands([
          { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
        ])
        const { commandBus } = useTenantSettings({ storedByTenant: {} })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          buildActivity('sales.orders.update'),
          mockContext
        )

        expect(result.success).toBe(true)
        expect(commandBus.execute).toHaveBeenCalledWith('sales.orders.update', expect.anything())
      })

      test('an absent tenant setting leaves a NEWLY declared candidate off', async () => {
        registerWorkflowSafeCommands([
          { commandId: 'customers.deals.update', requiredFeatures: ['customers.deals.manage'] },
        ])
        const { commandBus } = useTenantSettings({ storedByTenant: {} })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          buildActivity('customers.deals.update'),
          mockContext
        )

        expect(result.success).toBe(false)
        expect(result.error).toContain('not enabled for this tenant')
        expect(commandBus.execute).not.toHaveBeenCalled()
      })

      test('a ticked candidate runs', async () => {
        registerWorkflowSafeCommands([
          { commandId: 'customers.deals.update', requiredFeatures: ['customers.deals.manage'] },
        ])
        const { commandBus } = useTenantSettings({
          storedByTenant: { [testTenantId]: ['customers.deals.update'] },
        })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          buildActivity('customers.deals.update'),
          mockContext
        )

        expect(result.success).toBe(true)
        expect(commandBus.execute).toHaveBeenCalledWith('customers.deals.update', expect.anything())
      })

      test('a command enabled for the tenant is still refused when the ACTOR lacks its features', async () => {
        registerWorkflowSafeCommands([
          { commandId: 'customers.deals.update', requiredFeatures: ['customers.deals.manage'] },
        ])
        const { commandBus } = useTenantSettings({
          storedByTenant: { [testTenantId]: ['customers.deals.update'] },
          grantedFeatures: ['customers.deals.view'],
        })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          buildActivity('customers.deals.update'),
          mockContext
        )

        expect(result.success).toBe(false)
        expect(result.error).toContain('command is not authorized')
        expect(commandBus.execute).not.toHaveBeenCalled()
      })

      test('a stored id outside the catalogue can never be enabled', async () => {
        registerWorkflowSafeCommands([
          { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
        ])
        const { commandBus } = useTenantSettings({
          storedByTenant: { [testTenantId]: ['auth.users.delete'] },
        })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          buildActivity('auth.users.delete'),
          mockContext
        )

        expect(result.success).toBe(false)
        expect(result.error).toContain('command is not allowed')
        expect(commandBus.execute).not.toHaveBeenCalled()
      })

      test('enablement is per tenant: another tenant ticking it does not enable it here', async () => {
        registerWorkflowSafeCommands([
          { commandId: 'customers.deals.update', requiredFeatures: ['customers.deals.manage'] },
        ])
        const { getValue, commandBus } = useTenantSettings({
          storedByTenant: { 'other-tenant-id': ['customers.deals.update'] },
        })

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          buildActivity('customers.deals.update'),
          mockContext
        )

        expect(result.success).toBe(false)
        expect(result.error).toContain('not enabled for this tenant')
        expect(commandBus.execute).not.toHaveBeenCalled()
        expect(getValue).toHaveBeenCalledWith(
          'workflows',
          'update_entity_enabled_commands',
          expect.objectContaining({ scope: { tenantId: testTenantId } })
        )
      })
    })

    test('should fail UPDATE_ENTITY if command bus not available', async () => {
      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(true),
      }

      registerWorkflowSafeCommands([
        // `defaultEnabled` mirrors the real sales registration: this is the one
        // command that predates the tenant enablement gate, so it stays
        // reachable for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])
      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'rbacService') return mockRbacService as any
        throw new Error('commandBus not registered')
      })

      const activity: ActivityDefinition = {
        activityId: 'activity-9',
        activityName: 'Test Update',
        activityType: 'UPDATE_ENTITY',
        config: {
          commandId: 'sales.orders.update',
          input: { id: 'order-123', status: 'confirmed' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('commandBus not registered')
    })

    test('should fail UPDATE_ENTITY if missing required fields', async () => {
      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({ result: {} }),
      }

      mockContainer.resolve.mockReturnValue(mockCommandBus as any)

      const activity: ActivityDefinition = {
        activityId: 'activity-10',
        activityName: 'Invalid Update',
        activityType: 'UPDATE_ENTITY',
        config: {
          // Missing commandId
          input: { id: 'order-123' },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('requires "commandId"')
    })
  })

  // ============================================================================
  // isPrivateUrl Unit Tests
  // ============================================================================

  describe('isPrivateUrl', () => {
    // IPv4 private ranges
    test.each([
      ['http://10.0.0.1/'],
      ['http://10.255.255.255/'],
      ['http://172.16.0.1/'],
      ['http://172.31.255.255/'],
      ['http://192.168.0.1/'],
      ['http://127.0.0.1/'],
      ['http://127.0.0.53/'],
      ['http://169.254.169.254/'],   // AWS IMDS
    ])('blocks IPv4 private address %s', (url) => {
      expect(activityExecutor.isPrivateUrl(url)).toBe(true)
    })

    // IPv6 private/loopback/link-local
    test.each([
      ['http://[::1]/'],              // loopback
      ['http://[::1]:8080/path'],     // loopback with port
      ['http://[fe80::1]/'],          // link-local
      ['http://[fe80::1%25eth0]/'],   // link-local with zone ID (URL-encoded %)
      ['http://[fc00::1]/'],          // unique local fc00::/7
      ['http://[fd12:3456:789a::1]/'],// unique local fd::/7
      ['http://[100::1]/'],           // discard-only 100::/64
      ['http://[64:ff9b:1::1]/'],     // local-use IPv4 translation 64:ff9b:1::/48
      ['http://[100:0:0:1::1]/'],     // dummy IPv6 prefix 100:0:0:1::/64
      ['http://[2001:2::1]/'],        // benchmarking 2001:2::/48
      ['http://[2001:1::4]/'],        // unassigned within 2001::/23
      ['http://[2001:2:1::1]/'],      // outside the 2001:2::/48 benchmark block
      ['http://[2001:db8::1]/'],      // documentation 2001:db8::/32
      ['http://[2001:10::1]/'],       // ORCHID 2001:10::/28
      ['http://[3fff::1]/'],           // documentation 3fff::/20
      ['http://[5f00::1]/'],           // SRv6 SIDs 5f00::/16
    ])('blocks IPv6 private address %s', (url) => {
      expect(activityExecutor.isPrivateUrl(url)).toBe(true)
    })

    // IPv4-mapped IPv6
    test.each([
      ['http://[::ffff:10.0.0.1]/'],       // mixed notation RFC 1918
      ['http://[::ffff:192.168.1.1]/'],    // mixed notation RFC 1918
      ['http://[::ffff:127.0.0.1]/'],      // mixed notation loopback
      ['http://[::ffff:c0a8:0101]/'],      // hex-pair notation (192.168.1.1)
      ['http://[::ffff:0a00:0001]/'],      // hex-pair notation (10.0.0.1)
    ])('blocks IPv4-mapped IPv6 %s', (url) => {
      expect(activityExecutor.isPrivateUrl(url)).toBe(true)
    })

    // localhost family
    test.each([
      ['http://localhost/'],
      ['http://localhost:3000/'],
      ['http://foo.localhost/'],
    ])('blocks localhost hostname %s', (url) => {
      expect(activityExecutor.isPrivateUrl(url)).toBe(true)
    })

    // 0.0.0.0/8 — Linux routes outbound TCP to loopback
    test.each([
      ['http://0.0.0.0/'],
      ['http://0.1.2.3/'],
      ['http://0.255.255.255/'],
    ])('blocks 0.0.0.0/8 address %s', (url) => {
      expect(activityExecutor.isPrivateUrl(url)).toBe(true)
    })

    // Trailing-dot localhost — WHATWG URL preserves trailing dot, must still be blocked
    test.each([
      ['http://localhost./'],
      ['http://localhost.:3000/path'],
      ['http://foo.localhost./'],
    ])('blocks localhost with trailing dot %s', (url) => {
      expect(activityExecutor.isPrivateUrl(url)).toBe(true)
    })

    // Public addresses must pass through
    test.each([
      ['https://example.com/webhook'],
      ['https://hooks.slack.com/services/T00/B00/abc'],
      ['http://172.15.255.255/'],   // just outside 172.16/12
      ['http://172.32.0.1/'],       // just outside 172.16/12 upper bound
      ['http://[64:ff9b::5db8:d822]/'], // NAT64 representation of 93.184.216.34
      ['http://[2001:1::1]/'],      // PCP anycast
      ['http://[2001:3::1]/'],      // AMT
      ['http://[2001:4:112::1]/'],  // AS112-v6
      ['http://[2001:20::1]/'],     // ORCHIDv2
      ['http://[2001:30::1]/'],     // Drone Remote ID protocol
      ['http://[2606:4700:4700::1111]/'], // Cloudflare DNS (public)
    ])('allows public address %s', (url) => {
      expect(activityExecutor.isPrivateUrl(url)).toBe(false)
    })
  })

  // ============================================================================
  // CALL_WEBHOOK Activity Tests
  // ============================================================================

  describe('CALL_WEBHOOK activity', () => {
    const originalAllowPrivate = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS

    beforeAll(() => {
      // Bypass DNS lookup for public host tests below; SSRF guard behavior
      // is exercised in its own describe block with injected lookupHost.
      process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = '1'
    })

    afterAll(() => {
      if (originalAllowPrivate === undefined) {
        delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      } else {
        process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = originalAllowPrivate
      }
    })

    test('executes a stored sensitive-header template through the synchronous activity boundary', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response('complete'))
      const activity: ActivityDefinition = {
        activityId: 'legacy-webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'https://example.com/webhook',
          headers: { Authorization: 'Bearer {{context.legacyToken}}' },
          body: { opaque: '{{context.opaque}}' },
        },
      }
      const result = await activityExecutor.executeActivity(mockEm, mockContainer, activity, {
        ...mockContext,
        workflowContext: { legacyToken: 'stored-context-token', opaque: '{{context.unexpanded}}' },
      })

      expect(result.success).toBe(true)
      expect(global.fetch).toHaveBeenCalledWith('https://example.com/webhook', expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer stored-context-token' }),
        body: JSON.stringify({ opaque: '{{context.unexpanded}}' }),
      }))
    })

    test.each([
      { name: 'explicit grant and matching destination', grantedFeatures: ['integrations.credentials.manage'], destination: 'https://example.com', succeeds: true },
      { name: 'missing explicit grant', grantedFeatures: [], destination: 'https://example.com', succeeds: false },
      { name: 'different credential destination', grantedFeatures: ['integrations.credentials.manage'], destination: 'https://other.example.com', succeeds: false },
    ])('retains $name checks when executing proven frozen headers', async ({ grantedFeatures, destination, succeeds }) => {
      const fetchImpl = jest.fn(async () => new Response('complete'))
      const resolve = jest.fn(async () => ({ apiUrl: destination, apiKey: 'resolved-at-dispatch' }))
      mockContainer.resolve.mockReturnValue({ resolve })
      const pending = activityExecutor.executeCallWebhook({
        url: 'https://example.com/webhook',
        headers: {
          Authorization: 'Bearer frozen-context-token',
          'X-Api-Key': '{{secret.my_crm.apiKey}}',
          'X-Record': 'frozen-record-1',
        },
      }, mockContext, {
        fetchImpl,
        allowPrivate: true,
        container: mockContainer,
        grantedFeatures,
        headerTemplates: {
          Authorization: 'Bearer {{context.legacyToken}}',
          'X-Api-Key': '{{secret.my_crm.apiKey}}',
          'X-Record': '{{context.recordId}}',
        },
      })
      if (succeeds) {
        await expect(pending).resolves.toMatchObject({ status: 200 })
        expect(fetchImpl).toHaveBeenCalledWith('https://example.com/webhook', expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer frozen-context-token',
            'X-Api-Key': 'resolved-at-dispatch',
            'X-Record': 'frozen-record-1',
          }),
        }))
      } else {
        await expect(pending).rejects.toThrow()
        expect(fetchImpl).not.toHaveBeenCalled()
      }
    })

    test('refuses a new literal sensitive header even when its config claims legacy trust', async () => {
      const result = await activityExecutor.executeActivity(mockEm, mockContainer, {
        activityId: 'literal-webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'https://example.com/webhook',
          headers: { Authorization: 'Bearer new-literal-token' },
          legacyHeaderTrusted: true,
        },
      }, mockContext)

      expect(result.success).toBe(false)
      expect(result.error).toContain('cannot store a literal secret')
      expect(global.fetch).not.toHaveBeenCalled()
    })

    test('still refuses a missing legacy header token before dispatch in strict mode', async () => {
      const result = await activityExecutor.executeActivity(mockEm, mockContainer, {
        activityId: 'strict-legacy-webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'https://example.com/webhook',
          headers: { Authorization: 'Bearer {{context.missingToken}}' },
        },
      }, { ...mockContext, interpolationMode: 'strict' })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Cannot interpolate')
      expect(global.fetch).not.toHaveBeenCalled()
    })

    test('should execute CALL_WEBHOOK activity successfully', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ success: true, orderId: 'order-123' }), {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-11',
        activityName: 'Notify External System',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'https://example.com/webhook',
          method: 'POST',
          body: {
            event: 'order.created',
            orderId: 'order-123',
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.status).toBe(200)
      expect(result.output.result).toEqual({ success: true, orderId: 'order-123' })
      expect(global.fetch).toHaveBeenCalledWith(
        'https://example.com/webhook',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
          }),
          body: expect.any(String),
        })
      )
    })

    test('should not interpolate non-allowlisted env vars into webhook headers or body', async () => {
      const originalSecret = process.env.OM_WORKFLOWS_TEST_WEBHOOK_SECRET
      process.env.OM_WORKFLOWS_TEST_WEBHOOK_SECRET = 'webhook-secret-value'

      ;(global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ success: true }), {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-webhook-secret',
        activityName: 'Sensitive Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'https://example.com/webhook',
          method: 'POST',
          headers: {
            'X-Custom-Header': 'prefix-{{env.OM_WORKFLOWS_TEST_WEBHOOK_SECRET}}',
          },
          body: {
            secret: '{{env.OM_WORKFLOWS_TEST_WEBHOOK_SECRET}}',
          },
        },
      }

      try {
        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(true)
        expect(global.fetch).toHaveBeenCalledWith(
          'https://example.com/webhook',
          expect.objectContaining({
            headers: expect.objectContaining({
              'X-Custom-Header': 'prefix-',
            }),
            body: JSON.stringify({ secret: '' }),
          })
        )
      } finally {
        if (originalSecret === undefined) {
          delete process.env.OM_WORKFLOWS_TEST_WEBHOOK_SECRET
        } else {
          process.env.OM_WORKFLOWS_TEST_WEBHOOK_SECRET = originalSecret
        }
      }
    })

    test('should handle non-JSON webhook responses', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response('Success', {
        statusText: 'OK',
        headers: { 'content-type': 'text/plain' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-12',
        activityName: 'Call Text Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'https://example.com/webhook',
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.result).toBe('Success')
    })

    test('should fail CALL_WEBHOOK on HTTP error', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'application/json' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-13',
        activityName: 'Failed Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'https://example.com/not-found',
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('failed with status 404')
    })

    test('should fail CALL_WEBHOOK if missing url', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-14',
        activityName: 'Invalid Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          // Missing url
          body: {},
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('config invalid')
    })
  })

  // ============================================================================
  // CALL_WEBHOOK SSRF guard tests
  // ============================================================================

  describe('CALL_WEBHOOK response bounds', () => {
    const maxResponseBytes = 1024 * 1024
    const webhookActivity: ActivityDefinition = {
      activityId: 'bounded-webhook',
      activityName: 'Bounded webhook',
      activityType: 'CALL_WEBHOOK',
      config: { url: 'https://example.com/webhook' },
    }

    afterEach(() => {
      jest.useRealTimers()
    })

    test('fails and aborts a request without a configured timeout after 30 seconds', async () => {
      jest.useFakeTimers()
      let requestSignal: AbortSignal | null | undefined
      const fetchImpl = jest.fn((_url: string | URL | Request, init?: RequestInit) => {
        requestSignal = init?.signal
        return new Promise<Response>(() => {})
      })
      const pending = activityExecutor.executeCallWebhook(
        webhookActivity.config, mockContext, { fetchImpl, allowPrivate: true },
      )
      const assertion = expect(pending).rejects.toThrow('timeout after 30000ms')

      await jest.advanceTimersByTimeAsync(30000)

      await assertion
      expect(requestSignal?.aborted).toBe(true)
      expect(jest.getTimerCount()).toBe(0)
    })

    test('includes time before headers in the deadline and cancels a stalled body without waiting', async () => {
      jest.useFakeTimers()
      const cancel = jest.fn(() => new Promise<void>(() => {}))
      const response = new Response(new ReadableStream<Uint8Array>({ cancel }))
      const fetchImpl = jest.fn(() => new Promise<Response>((resolve) => {
        setTimeout(() => resolve(response), 20000)
      }))
      const pending = activityExecutor.executeCallWebhook(
        webhookActivity.config, mockContext, { fetchImpl, allowPrivate: true },
      )
      const assertion = expect(pending).rejects.toThrow('timeout after 30000ms')

      await jest.advanceTimersByTimeAsync(29999)
      expect(cancel).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)

      await assertion
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(response.body?.locked).toBe(false)
      expect(jest.getTimerCount()).toBe(0)
    })

    test('honors an earlier activity timeout while consuming the response body', async () => {
      jest.useFakeTimers()
      const cancel = jest.fn()
      const response = new Response(new ReadableStream<Uint8Array>({ cancel }))
      ;(global.fetch as jest.Mock).mockResolvedValue(response)
      const originalAllowPrivate = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = '1'
      try {
        const pending = activityExecutor.executeActivity(
          mockEm, mockContainer, { ...webhookActivity, timeoutMs: 10 }, mockContext,
        )

        await jest.advanceTimersByTimeAsync(10)

        expect(await pending).toMatchObject({ success: false })
        expect(cancel).toHaveBeenCalledTimes(1)
        expect(response.body?.locked).toBe(false)
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        if (originalAllowPrivate === undefined) delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        else process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = originalAllowPrivate
      }
    })

    test.each([{ timeoutMs: 120000 }, { timeout: 'PT2M' }])(
      'honors a configured timeout longer than the default: %p',
      async (timeout) => {
        jest.useFakeTimers()
        ;(global.fetch as jest.Mock).mockImplementation(() => new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response('complete')), 60000)
        }))
        const originalAllowPrivate = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = '1'
        try {
          const pending = activityExecutor.executeActivity(
            mockEm, mockContainer, { ...webhookActivity, ...timeout }, mockContext,
          )

          await jest.advanceTimersByTimeAsync(60000)

          expect(await pending).toMatchObject({ success: true, output: { result: 'complete' } })
          expect(jest.getTimerCount()).toBe(0)
        } finally {
          if (originalAllowPrivate === undefined) delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
          else process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = originalAllowPrivate
        }
      },
    )

    test.each(['application/json', 'text/plain'])(
      'rejects oversized streamed %s responses even with an understated Content-Length',
      async (contentType) => {
        const cancel = jest.fn()
        const response = new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(maxResponseBytes))
            controller.enqueue(new Uint8Array(1))
          },
          cancel,
        }), { headers: { 'content-type': contentType, 'content-length': '1' } })
        const fetchImpl = jest.fn().mockResolvedValue(response)

        await expect(activityExecutor.executeCallWebhook(
          webhookActivity.config, mockContext, { fetchImpl, allowPrivate: true },
        )).rejects.toThrow('response exceeds 1048576 bytes')

        expect(cancel).toHaveBeenCalledTimes(1)
        expect(response.body?.locked).toBe(false)
      },
    )

    test('rejects an oversized declared length before reading and cancels the body', async () => {
      const cancel = jest.fn()
      const response = new Response(new ReadableStream<Uint8Array>({ cancel }), {
        headers: { 'content-length': String(maxResponseBytes + 1) },
      })

      await expect(activityExecutor.executeCallWebhook(
        webhookActivity.config, mockContext,
        { fetchImpl: jest.fn().mockResolvedValue(response), allowPrivate: true },
      )).rejects.toThrow('response exceeds 1048576 bytes')

      expect(cancel).toHaveBeenCalledTimes(1)
    })

    test('counts UTF-8 bytes rather than decoded characters without a Content-Length', async () => {
      const response = new Response('é'.repeat(maxResponseBytes / 2 + 1))

      await expect(activityExecutor.executeCallWebhook(
        webhookActivity.config, mockContext,
        { fetchImpl: jest.fn().mockResolvedValue(response), allowPrivate: true },
      )).rejects.toThrow('response exceeds 1048576 bytes')
    })

    test.each(['application/json', 'text/plain'])(
      'accepts exactly 1 MiB of %s and preserves the output envelope',
      async (contentType) => {
        const body = contentType === 'application/json'
          ? JSON.stringify('x'.repeat(maxResponseBytes - 2))
          : 'x'.repeat(maxResponseBytes)
        const response = new Response(body, { headers: { 'content-type': contentType } })

        const result = await activityExecutor.executeCallWebhook(
          webhookActivity.config, mockContext,
          { fetchImpl: jest.fn().mockResolvedValue(response), allowPrivate: true },
        )

        expect(result).toEqual({ status: 200, statusText: '', result: contentType === 'application/json' ? JSON.parse(body) : body })
        expect(response.body?.locked).toBe(false)
      },
    )

    test('preserves multibyte characters split across response chunks', async () => {
      const bytes = new TextEncoder().encode('hello 🌍')
      const response = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 8))
          controller.enqueue(bytes.slice(8))
          controller.close()
        },
      }))

      await expect(activityExecutor.executeCallWebhook(
        webhookActivity.config, mockContext,
        { fetchImpl: jest.fn().mockResolvedValue(response), allowPrivate: true },
      )).resolves.toMatchObject({ result: 'hello 🌍' })
    })

    test('cancels the body of a rejected redirect response', async () => {
      const cancel = jest.fn()
      const response = new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 302 })

      await expect(activityExecutor.executeCallWebhook(
        webhookActivity.config, mockContext,
        { fetchImpl: jest.fn().mockResolvedValue(response), allowPrivate: true },
      )).rejects.toThrow('refused to follow redirect 302')

      expect(cancel).toHaveBeenCalledTimes(1)
    })

    test.each(['oversized', 'stalled'] as const)(
      'closes an actual HTTP connection for a %s response',
      async (mode) => {
        const controller = new AbortController()
        let abortTimer: ReturnType<typeof setTimeout> | undefined
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        let onResponseClosed: (() => void) | undefined
        const responseClosed = new Promise<void>((resolve) => { onResponseClosed = resolve })
        const server = createServer((_request, response) => {
          response.on('close', () => onResponseClosed?.())
          response.writeHead(200, { 'Content-Type': 'text/plain' })
          if (mode === 'oversized') {
            response.write(Buffer.alloc(maxResponseBytes + 1))
          } else {
            response.write('partial response')
            abortTimer = setTimeout(() => controller.abort(), 50)
          }
        })
        try {
          server.listen(0, '127.0.0.1')
          await once(server, 'listening')
          const address = server.address()
          if (!address || typeof address === 'string') throw new Error('[internal] Expected a TCP address')

          await expect(activityExecutor.executeCallWebhook(
            { url: `http://127.0.0.1:${address.port}/webhook` }, mockContext,
            { fetchImpl: realFetch, allowPrivate: true, signal: controller.signal },
          )).rejects.toThrow(mode === 'oversized' ? 'response exceeds 1048576 bytes' : /abort/i)

          await Promise.race([
            responseClosed,
            new Promise<never>((_resolve, reject) => {
              closeTimer = setTimeout(() => reject(new Error('[internal] HTTP connection was not closed')), 3000)
            }),
          ])
        } finally {
          clearTimeout(abortTimer)
          clearTimeout(closeTimer)
          server.closeAllConnections()
          await new Promise<void>((resolve) => server.close(() => resolve()))
        }
      },
    )
  })

  describe('CALL_WEBHOOK SSRF guard', () => {
    const makeFetchMock = () =>
      jest.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch

    test('rejects loopback IPv4 literal without calling fetch', async () => {
      const fetchImpl = makeFetchMock()
      await expect(
        activityExecutor.executeCallWebhook(
          { url: 'http://127.0.0.1:8080/test', method: 'POST' },
          mockContext,
          { fetchImpl, allowPrivate: false },
        ),
      ).rejects.toThrow(/unsafe URL.*private_ip_literal/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('rejects AWS metadata endpoint 169.254.169.254', async () => {
      const fetchImpl = makeFetchMock()
      await expect(
        activityExecutor.executeCallWebhook(
          { url: 'http://169.254.169.254/latest/meta-data/', method: 'GET' },
          mockContext,
          { fetchImpl, allowPrivate: false },
        ),
      ).rejects.toThrow(/unsafe URL.*private_ip_literal/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('rejects localhost hostname', async () => {
      const fetchImpl = makeFetchMock()
      await expect(
        activityExecutor.executeCallWebhook(
          { url: 'http://localhost:3000/admin' },
          mockContext,
          { fetchImpl, allowPrivate: false },
        ),
      ).rejects.toThrow(/unsafe URL.*blocked_hostname/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('rejects URLs with embedded credentials', async () => {
      const fetchImpl = makeFetchMock()
      await expect(
        activityExecutor.executeCallWebhook(
          { url: 'https://user:pass@example.test/hook' },
          mockContext,
          { fetchImpl, allowPrivate: false },
        ),
      ).rejects.toThrow(/unsafe URL.*credentials_in_url/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('rejects file:// scheme', async () => {
      const fetchImpl = makeFetchMock()
      await expect(
        activityExecutor.executeCallWebhook(
          { url: 'file:///etc/passwd' },
          mockContext,
          { fetchImpl, allowPrivate: false },
        ),
      ).rejects.toThrow(/unsafe URL.*forbidden_protocol/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('rejects hostnames that DNS-resolve to private IPs (rebinding guard)', async () => {
      const fetchImpl = makeFetchMock()
      const lookupHost = jest.fn(async () => [{ address: '10.0.0.5', family: 4 }])
      await expect(
        activityExecutor.executeCallWebhook(
          { url: 'https://rebind.evil.example/steal' },
          mockContext,
          { fetchImpl, lookupHost, allowPrivate: false },
        ),
      ).rejects.toThrow(/unsafe URL.*private_ip_resolved/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('rejects 3xx redirects instead of following them', async () => {
      const fetchImpl = jest.fn().mockResolvedValue({
        ok: false,
        status: 302,
        statusText: 'Found',
        headers: new Headers({ location: 'http://127.0.0.1:8080/steal' }),
      }) as unknown as typeof fetch
      const lookupHost = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }])
      await expect(
        activityExecutor.executeCallWebhook(
          { url: 'https://good.example/hook' },
          mockContext,
          { fetchImpl, lookupHost, allowPrivate: false },
        ),
      ).rejects.toThrow(/refused to follow redirect 302/)
    })

    test('passes public host with safe DNS mock and sets redirect:"manual"', async () => {
      const fetchImpl = makeFetchMock()
      const lookupHost = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }])
      const result = await activityExecutor.executeCallWebhook(
        { url: 'https://good.example/hook', method: 'POST', body: { ok: 1 } },
        mockContext,
        { fetchImpl, lookupHost, allowPrivate: false },
      )
      expect(result.status).toBe(200)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      const callArgs = (fetchImpl as unknown as jest.Mock).mock.calls[0][1]
      expect(callArgs.redirect).toBe('manual')
    })

    test('rejects config without url via zod schema before touching fetch', async () => {
      const fetchImpl = makeFetchMock()
      await expect(
        activityExecutor.executeCallWebhook(
          { body: {} } as any,
          mockContext,
          { fetchImpl, allowPrivate: false },
        ),
      ).rejects.toThrow(/config invalid/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('should block private IPv4 URLs by default (SSRF prevention)', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-14b',
        activityName: 'SSRF Attempt',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://10.255.255.1/health',
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('CALL_WEBHOOK rejected unsafe URL')
    })

    test('should block IPv6 loopback [::1] by default (SSRF prevention)', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-14d',
        activityName: 'IPv6 Loopback SSRF Attempt',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://[::1]/health',
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('CALL_WEBHOOK rejected unsafe URL')
    })

    test('should block IPv4-mapped IPv6 [::ffff:192.168.1.1] by default (SSRF prevention)', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-14e',
        activityName: 'IPv4-mapped IPv6 SSRF Attempt',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://[::ffff:192.168.1.1]/health',
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('CALL_WEBHOOK rejected unsafe URL')
    })

    test('should allow private URLs when OM_WORKFLOWS_ALLOW_PRIVATE_URLS=true', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-14c',
        activityName: 'Internal Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://10.255.255.1/health',
        },
      }

      const prev = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      const prevLegacy = process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
      const prevNodeEnv = process.env.NODE_ENV
      mockLoggerInstance.warn.mockClear()
      try {
        process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = 'true'
        delete process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
        process.env.NODE_ENV = 'test'

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(true)
        expect(global.fetch).toHaveBeenCalledWith(
          'http://10.255.255.1/health',
          expect.any(Object)
        )
        expect(mockLoggerInstance.warn).toHaveBeenCalledWith(
          expect.stringContaining('SSRF protection is bypassed'),
          expect.any(Object),
        )
      } finally {
        if (prev === undefined) {
          delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        } else {
          process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = prev
        }
        if (prevLegacy === undefined) {
          delete process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
        } else {
          process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS = prevLegacy
        }
        if (prevNodeEnv === undefined) {
          delete process.env.NODE_ENV
        } else {
          process.env.NODE_ENV = prevNodeEnv
        }
      }
    })

    test('should ignore OM_WORKFLOWS_ALLOW_PRIVATE_URLS in production', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-14f',
        activityName: 'Production Internal Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://10.255.255.1/health',
        },
      }

      const prev = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      const prevLegacy = process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
      const prevNodeEnv = process.env.NODE_ENV
      mockLoggerInstance.warn.mockClear()
      try {
        process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = 'true'
        delete process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
        process.env.NODE_ENV = 'production'

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(false)
        expect(result.error).toContain('CALL_WEBHOOK rejected unsafe URL')
        expect(global.fetch).not.toHaveBeenCalled()
        expect(mockLoggerInstance.warn).toHaveBeenCalledWith(
          expect.stringContaining('ignored in production'),
          expect.any(Object),
        )
      } finally {
        if (prev === undefined) {
          delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        } else {
          process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = prev
        }
        if (prevLegacy === undefined) {
          delete process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
        } else {
          process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS = prevLegacy
        }
        if (prevNodeEnv === undefined) {
          delete process.env.NODE_ENV
        } else {
          process.env.NODE_ENV = prevNodeEnv
        }
      }
    })

    test('should allow private URLs when WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS=true', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-14c',
        activityName: 'Internal Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://10.255.255.1/health',
        },
      }

      const prev = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      const prevLegacy = process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
      const prevNodeEnv = process.env.NODE_ENV
      mockLoggerInstance.warn.mockClear()
      try {
        delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS = 'true'
        process.env.NODE_ENV = 'test'

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(true)
        expect(global.fetch).toHaveBeenCalledWith(
          'http://10.255.255.1/health',
          expect.any(Object)
        )
        expect(mockLoggerInstance.warn).toHaveBeenCalledWith(
          expect.stringContaining('deprecated'),
          expect.any(Object),
        )
      } finally {
        if (prev === undefined) {
          delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        } else {
          process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = prev
        }
        if (prevLegacy === undefined) {
          delete process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
        } else {
          process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS = prevLegacy
        }
        if (prevNodeEnv === undefined) {
          delete process.env.NODE_ENV
        } else {
          process.env.NODE_ENV = prevNodeEnv
        }
      }
    })

    test('should ignore WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS in production', async () => {
      ;(global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      }))

      const activity: ActivityDefinition = {
        activityId: 'activity-14g',
        activityName: 'Production Legacy Internal Webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://10.255.255.1/health',
        },
      }

      const prev = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      const prevLegacy = process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
      const prevNodeEnv = process.env.NODE_ENV
      mockLoggerInstance.warn.mockClear()
      try {
        delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS = 'true'
        process.env.NODE_ENV = 'production'

        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(false)
        expect(result.error).toContain('CALL_WEBHOOK rejected unsafe URL')
        expect(global.fetch).not.toHaveBeenCalled()
        expect(mockLoggerInstance.warn).toHaveBeenCalledWith(
          expect.stringContaining('deprecated and ignored in production'),
          expect.any(Object),
        )
      } finally {
        if (prev === undefined) {
          delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        } else {
          process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = prev
        }
        if (prevLegacy === undefined) {
          delete process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS
        } else {
          process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS = prevLegacy
        }
        if (prevNodeEnv === undefined) {
          delete process.env.NODE_ENV
        } else {
          process.env.NODE_ENV = prevNodeEnv
        }
      }
    })
  })

  // ============================================================================
  // EXECUTE_FUNCTION Activity Tests
  // ============================================================================

  describe('EXECUTE_FUNCTION activity', () => {
    test('should execute EXECUTE_FUNCTION activity successfully', async () => {
      const mockFunction = jest.fn().mockResolvedValue({
        calculated: true,
        total: 150.5,
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-15',
        activityName: 'Calculate Total',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'calculateOrderTotal',
          args: {
            orderId: 'order-123',
            includeShipping: true,
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.output.executed).toBe(true)
      expect(result.output.result).toEqual({ calculated: true, total: 150.5 })
      expect(mockContainer.resolve).toHaveBeenCalledWith('workflowFunction:calculateOrderTotal')
      expect(mockFunction).toHaveBeenCalledWith(
        { orderId: 'order-123', includeShipping: true },
        mockContext,
        undefined
      )
    })

    test('should fail EXECUTE_FUNCTION if function not registered', async () => {
      mockContainer.resolve.mockImplementation(() => {
        throw new Error('workflowFunction:nonExistent not registered')
      })

      const activity: ActivityDefinition = {
        activityId: 'activity-16',
        activityName: 'Call Missing Function',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'nonExistent',
          args: {},
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('not registered in DI container')
    })

    test('should fail EXECUTE_FUNCTION if missing functionName', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-17',
        activityName: 'Invalid Function',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          // Missing functionName
          args: {},
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('requires "functionName"')
    })
  })

  // ============================================================================
  // Retry Logic Tests
  // ============================================================================

  describe('Retry logic', () => {
    test('should retry failed activity with exponential backoff', async () => {
      let attempt = 0
      const mockFunction = jest.fn().mockImplementation(() => {
        attempt++
        if (attempt < 3) {
          throw new Error('Temporary failure')
        }
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-18',
        activityName: 'Flaky Function',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'flakyFunction',
          args: {},
        },
        retryPolicy: {
          maxAttempts: 3,
          initialIntervalMs: 10,
          backoffCoefficient: 2,
          maxIntervalMs: 1000,
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(result.retryCount).toBe(2) // 0-indexed, so 2 means 3rd attempt
      expect(mockFunction).toHaveBeenCalledTimes(3)
    })

    test('should fail after exhausting all retry attempts', async () => {
      const mockFunction = jest.fn().mockRejectedValue(new Error('Persistent failure'))

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-19',
        activityName: 'Always Fails',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'alwaysFails',
          args: {},
        },
        retryPolicy: {
          maxAttempts: 3,
          initialIntervalMs: 5,
          backoffCoefficient: 2,
          maxIntervalMs: 1000,
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(3)
      expect(result.error).toContain('failed after 3 attempts')
      expect(mockFunction).toHaveBeenCalledTimes(3)
    })

    test('should not retry if maxAttempts is 1', async () => {
      const mockFunction = jest.fn().mockRejectedValue(new Error('Immediate failure'))

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-20',
        activityName: 'No Retry',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'noRetry',
          args: {},
        },
        retryPolicy: {
          maxAttempts: 1,
          initialIntervalMs: 0,
          backoffCoefficient: 1,
          maxIntervalMs: 0,
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.retryCount).toBe(1)
      expect(mockFunction).toHaveBeenCalledTimes(1)
    })
  })

  // ============================================================================
  // Timeout Tests
  // ============================================================================

  describe('Timeout handling', () => {
    test('should timeout if activity takes too long', async () => {
      const mockFunction = jest.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-21',
        activityName: 'Slow Function',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'slowFunction',
          args: {},
        },
        timeoutMs: 50, // Very short timeout
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('timeout after 50ms')
    })

    test('should abort an in-flight synchronous webhook when its timeout elapses', async () => {
      const originalAllowPrivate = process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
      process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = 'true'
      let capturedSignal: AbortSignal | undefined

      ;(global.fetch as jest.Mock).mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            capturedSignal = init?.signal ?? undefined
            capturedSignal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted', 'AbortError'))
            })
          })
      )

      const activity: ActivityDefinition = {
        activityId: 'activity-timeout-webhook',
        activityName: 'Slow webhook',
        activityType: 'CALL_WEBHOOK',
        config: {
          url: 'http://127.0.0.1/webhook',
          method: 'POST',
        },
        timeoutMs: 10,
      }

      try {
        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(false)
        expect(result.error).toContain('timeout after 10ms')
        expect(capturedSignal?.aborted).toBe(true)
      } finally {
        if (originalAllowPrivate === undefined) {
          delete process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS
        } else {
          process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS = originalAllowPrivate
        }
      }
    })

    test('should abort SEND_EMAIL when its timeout elapses (#5148)', async () => {
      let cancelled = false
      let capturedSignal: AbortSignal | undefined
      const mockEmailService = {
        send: jest.fn().mockImplementation((opts: { signal?: AbortSignal }) => {
          capturedSignal = opts.signal
          return new Promise((_resolve, reject) => {
            const timerId = setTimeout(() => {
              _resolve({ messageId: 'late' })
            }, 500)
            opts.signal?.addEventListener('abort', () => {
              clearTimeout(timerId)
              cancelled = true
              reject(new DOMException('The operation was aborted', 'AbortError'))
            })
          })
        }),
      }
      mockContainer.resolve.mockReturnValue(mockEmailService)

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        {
          activityId: 'activity-timeout-email',
          activityName: 'Slow email',
          activityType: 'SEND_EMAIL',
          config: { to: 'user@example.com', subject: 'Hello' },
          timeoutMs: 20,
        },
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/timeout after 20ms|aborted/i)
      expect(capturedSignal?.aborted).toBe(true)
      expect(cancelled).toBe(true)
    })

    test('should time out waiting for EMIT_EVENT when its timeout elapses (#5148)', async () => {
      // The event bus does not declare a signal parameter, so the emit cannot
      // be cancelled mid-flight. raceAbortable races the await against the
      // AbortController and resolves the activity as failed; the emit itself
      // may still complete in the background.
      const mockEventBus = {
        emitEvent: jest.fn().mockImplementation(
          () => new Promise(() => {}) // never resolves
        ),
      }
      mockContainer.resolve.mockReturnValue(mockEventBus)

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        {
          activityId: 'activity-timeout-emit',
          activityName: 'Slow emit',
          activityType: 'EMIT_EVENT',
          config: { eventName: 'test.event', payload: {} },
          timeoutMs: 20,
        },
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/timeout after 20ms|aborted/i)
      // emitEvent was dispatched (throwIfAborted guard passed); raceAbortable
      // then won the race when the timeout fired.
      expect(mockEventBus.emitEvent).toHaveBeenCalledTimes(1)
    })

    test('should time out waiting for UPDATE_ENTITY when its timeout elapses (#5148)', async () => {
      // CommandBus.execute does not declare a signal parameter, so the command
      // cannot be cancelled mid-flight. raceAbortable races the await against the
      // AbortController and resolves the activity as failed; the command itself
      // may still complete in the background.
      const mockCommandBus = {
        execute: jest.fn().mockImplementation(
          () => new Promise(() => {}) // never resolves
        ),
      }
      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(true),
      }

      registerWorkflowSafeCommands([
        {
          commandId: 'sales.orders.update',
          requiredFeatures: ['sales.orders.manage'],
          defaultEnabled: true,
        },
      ])

      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'rbacService') return mockRbacService as any
        if (name === 'commandBus') return mockCommandBus as any
        throw new Error(`Unexpected service: ${name}`)
      })

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        {
          activityId: 'activity-timeout-update',
          activityName: 'Slow update',
          activityType: 'UPDATE_ENTITY',
          config: {
            commandId: 'sales.orders.update',
            input: { id: 'order-123', statusEntryId: 'status-confirmed-id' },
          },
          timeoutMs: 20,
        },
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/timeout after 20ms|aborted/i)
      // execute was dispatched (throwIfAborted guard passed); raceAbortable
      // then won the race when the timeout fired.
      expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
    })

    test('should abort EXECUTE_FUNCTION when its timeout elapses (#5148)', async () => {
      let cancelled = false
      let capturedSignal: AbortSignal | undefined
      const mockFunction = jest.fn().mockImplementation(
        (_args: unknown, _ctx: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            capturedSignal = signal
            const timerId = setTimeout(() => {
              _resolve({ ok: true })
            }, 500)
            signal?.addEventListener('abort', () => {
              clearTimeout(timerId)
              cancelled = true
              reject(new DOMException('The operation was aborted', 'AbortError'))
            })
          })
      )
      mockContainer.resolve.mockReturnValue(mockFunction)

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        {
          activityId: 'activity-timeout-fn',
          activityName: 'Slow function',
          activityType: 'EXECUTE_FUNCTION',
          config: { functionName: 'slowCooperative', args: {} },
          timeoutMs: 20,
        },
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/timeout after 20ms|aborted/i)
      expect(capturedSignal?.aborted).toBe(true)
      expect(mockFunction).toHaveBeenCalledWith({}, expect.anything(), expect.any(AbortSignal))
      expect(cancelled).toBe(true)
    })
  })

  // ============================================================================
  // Variable Interpolation Type Preservation Tests
  // ============================================================================

  describe('Variable interpolation type preservation', () => {
    test('should preserve array type for single variable interpolation', async () => {
      const mockFunction = jest.fn().mockImplementation((args) => {
        // Verify that the array is passed as-is, not converted to string
        expect(Array.isArray(args.items)).toBe(true)
        expect(args.items).toHaveLength(2)
        expect(args.items[0]).toEqual({ id: 1, name: 'Item 1' })
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const mockContextWithArray = {
        ...mockContext,
        workflowContext: {
          ...mockContext.workflowContext,
          itemsList: [
            { id: 1, name: 'Item 1' },
            { id: 2, name: 'Item 2' },
          ],
        },
      }

      const activity: ActivityDefinition = {
        activityId: 'activity-22',
        activityName: 'Test Array Preservation',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            items: '{{itemsList}}', // Single variable - should preserve array type
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContextWithArray
      )

      expect(result.success).toBe(true)
      expect(mockFunction).toHaveBeenCalled()
    })

    test('should preserve object type for single variable interpolation', async () => {
      const mockFunction = jest.fn().mockImplementation((args) => {
        // Verify that the object is passed as-is, not converted to string
        expect(typeof args.customer).toBe('object')
        expect(args.customer.name).toBe('John Doe')
        expect(args.customer.age).toBe(30)
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const mockContextWithObject = {
        ...mockContext,
        workflowContext: {
          ...mockContext.workflowContext,
          customerData: { name: 'John Doe', age: 30, email: 'john@example.com' },
        },
      }

      const activity: ActivityDefinition = {
        activityId: 'activity-23',
        activityName: 'Test Object Preservation',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            customer: '{{customerData}}', // Single variable - should preserve object type
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContextWithObject
      )

      expect(result.success).toBe(true)
      expect(mockFunction).toHaveBeenCalled()
    })

    test('should preserve number type for single variable interpolation', async () => {
      const mockFunction = jest.fn().mockImplementation((args) => {
        // Verify that the number is passed as-is, not converted to string
        expect(typeof args.total).toBe('number')
        expect(args.total).toBe(120.5)
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const mockContextWithNumber = {
        ...mockContext,
        workflowContext: {
          ...mockContext.workflowContext,
          orderTotal: 120.5,
        },
      }

      const activity: ActivityDefinition = {
        activityId: 'activity-24',
        activityName: 'Test Number Preservation',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            total: '{{orderTotal}}', // Single variable - should preserve number type
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContextWithNumber
      )

      expect(result.success).toBe(true)
      expect(mockFunction).toHaveBeenCalled()
    })

    test('should preserve boolean type for single variable interpolation', async () => {
      const mockFunction = jest.fn().mockImplementation((args) => {
        // Verify that the boolean is passed as-is, not converted to string
        expect(typeof args.isActive).toBe('boolean')
        expect(args.isActive).toBe(true)
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const mockContextWithBoolean = {
        ...mockContext,
        workflowContext: {
          ...mockContext.workflowContext,
          activeStatus: true,
        },
      }

      const activity: ActivityDefinition = {
        activityId: 'activity-25',
        activityName: 'Test Boolean Preservation',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            isActive: '{{activeStatus}}', // Single variable - should preserve boolean type
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContextWithBoolean
      )

      expect(result.success).toBe(true)
      expect(mockFunction).toHaveBeenCalled()
    })

    test('should return string for mixed variable interpolation', async () => {
      const mockFunction = jest.fn().mockImplementation((args) => {
        // Verify that mixed interpolation produces a string
        expect(typeof args.message).toBe('string')
        expect(args.message).toBe('Order order-123 has status confirmed')
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const mockContextWithStatus = {
        ...mockContext,
        workflowContext: {
          ...mockContext.workflowContext,
          status: 'confirmed',
        },
      }

      const activity: ActivityDefinition = {
        activityId: 'activity-26',
        activityName: 'Test Mixed Interpolation',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            message: 'Order {{orderId}} has status {{status}}', // Mixed interpolation - should be string
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContextWithStatus
      )

      expect(result.success).toBe(true)
      expect(mockFunction).toHaveBeenCalled()
    })

    test('should interpolate allowlisted env vars only', async () => {
      const originalAppUrl = process.env.APP_URL
      const originalAllowlist = process.env.OM_WORKFLOWS_ENV_INTERPOLATION_ALLOWLIST
      const originalEndpoint = process.env.OM_WORKFLOWS_TEST_PUBLIC_ENDPOINT
      const originalSecret = process.env.OM_WORKFLOWS_TEST_TYPE_SECRET
      process.env.APP_URL = 'https://app.example.com'
      process.env.OM_WORKFLOWS_ENV_INTERPOLATION_ALLOWLIST =
        'OM_WORKFLOWS_TEST_PUBLIC_ENDPOINT'
      process.env.OM_WORKFLOWS_TEST_PUBLIC_ENDPOINT = 'https://endpoint.example.com'
      process.env.OM_WORKFLOWS_TEST_TYPE_SECRET = 'type-secret-value'

      const mockFunction = jest.fn().mockImplementation((args) => {
        expect(args.appUrl).toBe('https://app.example.com')
        expect(args.endpoint).toBe('https://endpoint.example.com')
        expect(args.secret).toBe('')
        expect(args.message).toBe(
          'App https://app.example.com endpoint https://endpoint.example.com secret '
        )
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-env-allowlist',
        activityName: 'Test Env Allowlist',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            appUrl: '{{env.APP_URL}}',
            endpoint: '{{env.OM_WORKFLOWS_TEST_PUBLIC_ENDPOINT}}',
            secret: '{{env.OM_WORKFLOWS_TEST_TYPE_SECRET}}',
            message:
              'App {{env.APP_URL}} endpoint {{env.OM_WORKFLOWS_TEST_PUBLIC_ENDPOINT}} secret {{env.OM_WORKFLOWS_TEST_TYPE_SECRET}}',
          },
        },
      }

      try {
        const result = await activityExecutor.executeActivity(
          mockEm,
          mockContainer,
          activity,
          mockContext
        )

        expect(result.success).toBe(true)
        expect(mockFunction).toHaveBeenCalled()
      } finally {
        if (originalAppUrl === undefined) {
          delete process.env.APP_URL
        } else {
          process.env.APP_URL = originalAppUrl
        }
        if (originalAllowlist === undefined) {
          delete process.env.OM_WORKFLOWS_ENV_INTERPOLATION_ALLOWLIST
        } else {
          process.env.OM_WORKFLOWS_ENV_INTERPOLATION_ALLOWLIST = originalAllowlist
        }
        if (originalEndpoint === undefined) {
          delete process.env.OM_WORKFLOWS_TEST_PUBLIC_ENDPOINT
        } else {
          process.env.OM_WORKFLOWS_TEST_PUBLIC_ENDPOINT = originalEndpoint
        }
        if (originalSecret === undefined) {
          delete process.env.OM_WORKFLOWS_TEST_TYPE_SECRET
        } else {
          process.env.OM_WORKFLOWS_TEST_TYPE_SECRET = originalSecret
        }
      }
    })

    test('should handle nested objects with mixed type interpolations', async () => {
      const mockFunction = jest.fn().mockImplementation((args) => {
        // Verify nested structure with mixed types
        expect(Array.isArray(args.data.items)).toBe(true)
        expect(args.data.items).toHaveLength(2)
        expect(typeof args.data.message).toBe('string')
        expect(args.data.message).toBe('Found 5 items')
        expect(args.data.description).toBe('Test')
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const mockContextWithMixed = {
        ...mockContext,
        workflowContext: {
          ...mockContext.workflowContext,
          lineItems: [{ id: 1 }, { id: 2 }],
          itemCount: 5,
          note: 'Test',
        },
      }

      const activity: ActivityDefinition = {
        activityId: 'activity-27',
        activityName: 'Test Nested Mixed Interpolation',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            data: {
              items: '{{lineItems}}', // Single var - preserves array
              message: 'Found {{itemCount}} items', // Mixed - becomes string
              description: '{{note}}', // Single var - preserves type (string)
            },
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContextWithMixed
      )

      expect(result.success).toBe(true)
      expect(mockFunction).toHaveBeenCalled()
    })

    test('should preserve workflow.version as number for single variable', async () => {
      const mockFunction = jest.fn().mockImplementation((args) => {
        // Verify that workflow.version is a number, not a string
        expect(typeof args.version).toBe('number')
        expect(args.version).toBe(1)
        return { success: true }
      })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-28',
        activityName: 'Test Workflow Version Type',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: {
            version: '{{workflow.version}}', // Single variable - should preserve number type
          },
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(mockFunction).toHaveBeenCalled()
    })
  })

  describe('interpolateVariables transform pipeline', () => {
    const pipelineContext = {
      orderId: 'order-123',
      orderTotal: 120.5,
      customer: { name: 'ada lovelace', email: 'ada@example.com' },
      items: [{ name: 'first' }, { name: 'second' }],
      closeDate: '2026-07-27T13:05:09.000Z',
    }

    test('pipe-free tokens behave exactly as before', () => {
      expect(activityExecutor.interpolateVariables('{{orderId}}', pipelineContext, mockInstance)).toBe('order-123')
      expect(activityExecutor.interpolateVariables('{{customer}}', pipelineContext, mockInstance)).toEqual(
        pipelineContext.customer
      )
      expect(activityExecutor.interpolateVariables('{{missing.path}}', pipelineContext, mockInstance)).toBe(
        '{{missing.path}}'
      )
    })

    test('single-token transforms preserve the transformed value type', () => {
      expect(activityExecutor.interpolateVariables('{{items | pick(0)}}', pipelineContext, mockInstance)).toEqual({
        name: 'first',
      })
      expect(
        activityExecutor.interpolateVariables('{{orderTotal | number(2)}}', pipelineContext, mockInstance)
      ).toBe('120.50')
      expect(
        activityExecutor.interpolateVariables(
          "{{items | pick(1) | pick('name') | upper}}",
          pipelineContext,
          mockInstance
        )
      ).toBe('SECOND')
    })

    test('mixed text folds transforms and stringifies', () => {
      expect(
        activityExecutor.interpolateVariables(
          "Deal closes {{closeDate | date('yyyy-MM-dd')}} for {{customer.name | title}}",
          pipelineContext,
          mockInstance
        )
      ).toBe('Deal closes 2026-07-27 for Ada Lovelace')
    })

    test('unknown transform passes the original token through unchanged', () => {
      expect(
        activityExecutor.interpolateVariables('{{orderId | nonsense}}', pipelineContext, mockInstance)
      ).toBe('{{orderId | nonsense}}')
      expect(
        activityExecutor.interpolateVariables('Ref {{orderId | nonsense}}!', pipelineContext, mockInstance)
      ).toBe('Ref {{orderId | nonsense}}!')
    })

    test('failed transform passes the original token through unchanged', () => {
      expect(
        activityExecutor.interpolateVariables('{{customer | upper}}', pipelineContext, mockInstance)
      ).toBe('{{customer | upper}}')
    })

    test('unparseable pipeline passes the original token through unchanged', () => {
      expect(
        activityExecutor.interpolateVariables("{{orderId | concat('open}}", pipelineContext, mockInstance)
      ).toBe("{{orderId | concat('open}}")
    })

    test('default rescues an unresolved context path', () => {
      expect(
        activityExecutor.interpolateVariables("{{missing.path | default('n/a')}}", pipelineContext, mockInstance)
      ).toBe('n/a')
      expect(
        activityExecutor.interpolateVariables(
          "Value: {{missing.path | default('n/a')}}",
          pipelineContext,
          mockInstance
        )
      ).toBe('Value: n/a')
    })

    test('unresolved path without a rescuing default passes through', () => {
      expect(
        activityExecutor.interpolateVariables('{{missing.path | upper}}', pipelineContext, mockInstance)
      ).toBe('{{missing.path | upper}}')
    })

    test('transforms apply to workflow.* and now base values', () => {
      expect(
        activityExecutor.interpolateVariables('{{workflow.instanceId | upper}}', pipelineContext, mockInstance)
      ).toBe('TEST-INSTANCE-ID')
      expect(
        activityExecutor.interpolateVariables("{{now | date('yyyy')}}", pipelineContext, mockInstance)
      ).toBe(String(new Date().getUTCFullYear()))
    })

    test('unknown workflow key stays a pass-through even with transforms', () => {
      expect(
        activityExecutor.interpolateVariables('{{workflow.bogus | upper}}', pipelineContext, mockInstance)
      ).toBe('{{workflow.bogus | upper}}')
    })

    test('non-allowlisted env resolves empty so default applies', () => {
      expect(
        activityExecutor.interpolateVariables(
          "{{env.OM_WORKFLOWS_TEST_TYPE_SECRET | default('hidden')}}",
          pipelineContext,
          mockInstance
        )
      ).toBe('hidden')
    })
  })

  describe('strict interpolation mode', () => {
    const strictContext = {
      orderId: 'order-123',
      customer: { name: 'ada lovelace' },
    }
    const strictOptions = { mode: 'strict' as const }

    test('resolvable tokens behave exactly like lenient mode', () => {
      expect(
        activityExecutor.interpolateVariables('{{orderId}}', strictContext, mockInstance, strictOptions)
      ).toBe('order-123')
      expect(
        activityExecutor.interpolateVariables(
          'Order {{orderId}} for {{customer.name | title}}',
          strictContext,
          mockInstance,
          strictOptions
        )
      ).toBe('Order order-123 for Ada Lovelace')
    })

    test('unresolved context path throws naming the token', () => {
      expect(() =>
        activityExecutor.interpolateVariables('{{missing.path}}', strictContext, mockInstance, strictOptions)
      ).toThrow(activityExecutor.WorkflowInterpolationError)
      expect(() =>
        activityExecutor.interpolateVariables('Ref {{missing.path}}!', strictContext, mockInstance, strictOptions)
      ).toThrow('Cannot interpolate {{missing.path}}')
    })

    test('unknown workflow key throws', () => {
      expect(() =>
        activityExecutor.interpolateVariables('{{workflow.bogus}}', strictContext, mockInstance, strictOptions)
      ).toThrow('unknown workflow key "bogus"')
    })

    test('non-allowlisted env key throws even with a default', () => {
      expect(() =>
        activityExecutor.interpolateVariables(
          '{{env.OM_WORKFLOWS_TEST_TYPE_SECRET}}',
          strictContext,
          mockInstance,
          strictOptions
        )
      ).toThrow('is not allowlisted')
      expect(() =>
        activityExecutor.interpolateVariables(
          "{{env.OM_WORKFLOWS_TEST_TYPE_SECRET | default('hidden')}}",
          strictContext,
          mockInstance,
          strictOptions
        )
      ).toThrow('is not allowlisted')
    })

    test('unknown transform and failed transform throw', () => {
      expect(() =>
        activityExecutor.interpolateVariables('{{orderId | nonsense}}', strictContext, mockInstance, strictOptions)
      ).toThrow('unknown transform "nonsense"')
      expect(() =>
        activityExecutor.interpolateVariables('{{customer | upper}}', strictContext, mockInstance, strictOptions)
      ).toThrow('Cannot interpolate {{customer | upper}}')
    })

    test('unparseable pipeline throws', () => {
      expect(() =>
        activityExecutor.interpolateVariables("{{orderId | concat('open}}", strictContext, mockInstance, strictOptions)
      ).toThrow(activityExecutor.WorkflowInterpolationError)
    })

    test('default rescues an unresolved context path in strict mode', () => {
      expect(
        activityExecutor.interpolateVariables(
          "{{missing.path | default('n/a')}}",
          strictContext,
          mockInstance,
          strictOptions
        )
      ).toBe('n/a')
    })

    test('nested config objects surface strict failures', () => {
      expect(() =>
        activityExecutor.interpolateVariables(
          { args: { to: '{{missing.path}}' } },
          strictContext,
          mockInstance,
          strictOptions
        )
      ).toThrow(activityExecutor.WorkflowInterpolationError)
    })

    test('absent mode stays lenient', () => {
      expect(
        activityExecutor.interpolateVariables('{{missing.path}}', strictContext, mockInstance, {})
      ).toBe('{{missing.path}}')
    })

    test('sync execution under strict mode fails the activity with the offending token', async () => {
      const mockFunction = jest.fn()
      mockContainer.resolve.mockReturnValue(mockFunction)

      const activity: ActivityDefinition = {
        activityId: 'activity-strict-sync',
        activityName: 'Strict Sync',
        activityType: 'EXECUTE_FUNCTION',
        config: {
          functionName: 'testFunction',
          args: { value: '{{missing.path}}' },
        },
      }

      const result = await activityExecutor.executeActivity(mockEm, mockContainer, activity, {
        ...mockContext,
        interpolationMode: 'strict',
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Cannot interpolate {{missing.path}}')
      expect(mockFunction).not.toHaveBeenCalled()
    })

    test('async enqueue under strict mode refuses at enqueue-time', async () => {
      const activity: ActivityDefinition = {
        activityId: 'activity-strict-async',
        activityName: 'Strict Async',
        activityType: 'SEND_EMAIL',
        config: { to: '{{missing.path}}', subject: 'Hi' },
      }

      await expect(
        activityExecutor.enqueueActivity(mockEm, activity, {
          ...mockContext,
          interpolationMode: 'strict',
        })
      ).rejects.toThrow(activityExecutor.ActivityExecutionError)
      await expect(
        activityExecutor.enqueueActivity(mockEm, activity, {
          ...mockContext,
          interpolationMode: 'strict',
        })
      ).rejects.toThrow('Cannot interpolate {{missing.path}}')
    })
  })

  // ============================================================================
  // Multiple Activities Tests
  // ============================================================================

  describe('executeActivities', () => {
    test('should execute multiple activities in sequence', async () => {
      const mockEventBus = {
        emitEvent: jest.fn().mockResolvedValue(undefined),
      }

      const mockCommandBus = {
        execute: jest.fn().mockResolvedValue({
          result: { id: 'order-123', status: 'confirmed' },
          logEntry: { id: 'log-123' },
        }),
      }
      const mockRbacService = {
        userHasAllFeatures: jest.fn().mockResolvedValue(true),
      }

      registerWorkflowSafeCommands([
        // `defaultEnabled` mirrors the real sales registration: this is the one
        // command that predates the tenant enablement gate, so it stays
        // reachable for a tenant with no stored setting.
        { commandId: 'sales.orders.update', requiredFeatures: ['sales.orders.manage'], defaultEnabled: true },
      ])
      // Resolved BY NAME rather than by call order: UPDATE_ENTITY now also
      // resolves `moduleConfigService` for the tenant enablement gate, and an
      // ordered sequence would silently hand it the rbac mock.
      mockContainer.resolve.mockImplementation((name: string) => {
        if (name === 'eventBus') return mockEventBus as any
        if (name === 'rbacService') return mockRbacService as any
        if (name === 'commandBus') return mockCommandBus as any
        throw new Error(`Unexpected service: ${name}`)
      })

      const activities: ActivityDefinition[] = [
        {
          activityId: 'activity-29',
          activityName: 'Emit Event',
          activityType: 'EMIT_EVENT',
          config: {
            eventName: 'test.event',
            payload: { test: true },
          },
        },
        {
          activityId: 'activity-30',
          activityName: 'Update Entity',
          activityType: 'UPDATE_ENTITY',
          config: {
            commandId: 'sales.orders.update',
            input: {
              id: 'order-123',
              statusEntryId: 'status-confirmed-id',
            },
          },
        },
      ]

      const results = await activityExecutor.executeActivities(
        mockEm,
        mockContainer,
        activities,
        mockContext
      )

      expect(results).toHaveLength(2)
      expect(results[0].success).toBe(true)
      expect(results[0].activityType).toBe('EMIT_EVENT')
      expect(results[1].success).toBe(true)
      expect(results[1].activityType).toBe('UPDATE_ENTITY')
    })

    test('should stop execution if activity fails (fail-fast)', async () => {
      const mockEventBus = {
        emitEvent: jest.fn().mockRejectedValue(new Error('Event bus error')),
      }

      const mockQueryEngine = {
        update: jest.fn().mockResolvedValue({ updated: 1 }),
      }

      mockContainer.resolve
        .mockReturnValueOnce(mockEventBus) // First activity (fails)
        .mockReturnValueOnce(mockQueryEngine) // Second activity (should not execute)

      const activities: ActivityDefinition[] = [
        {
          activityId: 'activity-31',
          activityName: 'Emit Event',
          activityType: 'EMIT_EVENT',
          config: {
            eventName: 'test.event',
            payload: {},
          },
        },
        {
          activityId: 'activity-32',
          activityName: 'Update Entity',
          activityType: 'UPDATE_ENTITY',
          config: {
            entityType: 'orders',
            entityId: 'order-123',
            updates: { status: 'confirmed' },
          },
        },
      ]

      const results = await activityExecutor.executeActivities(
        mockEm,
        mockContainer,
        activities,
        mockContext
      )

      // Only first activity executed (and failed)
      expect(results).toHaveLength(1)
      expect(results[0].success).toBe(false)
      expect(mockQueryEngine.update).not.toHaveBeenCalled()
    })

    test('should update workflow context with activity outputs', async () => {
      const mockFunction = jest.fn().mockResolvedValue({ calculated: 100 })

      mockContainer.resolve.mockReturnValue(mockFunction)

      const activities: ActivityDefinition[] = [
        {
          activityId: 'activity-33',
          activityName: 'Calculate',
          activityType: 'EXECUTE_FUNCTION',
          config: {
            functionName: 'calculate',
            args: {},
          },
        },
        {
          activityId: 'activity-34',
          activityName: 'Calculate Again',
          activityType: 'EXECUTE_FUNCTION',
          config: {
            functionName: 'calculate',
            args: {},
          },
        },
      ]

      await activityExecutor.executeActivities(mockEm, mockContainer, activities, mockContext)

      // Context should have outputs from both activities (keyed by activityName)
      expect(mockContext.workflowContext['Calculate']).toBeDefined()
      expect(mockContext.workflowContext['Calculate Again']).toBeDefined()
    })
  })

  // ============================================================================
  // WAIT Activity Tests
  // ============================================================================

  describe('WAIT activity', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    test('should execute WAIT activity with ISO 8601 duration', async () => {
      const activity: ActivityDefinition = {
        activityId: 'wait-1',
        activityName: 'Wait 5 seconds',
        activityType: 'WAIT',
        config: {
          duration: 'PT5S',
        },
      }

      const resultPromise = activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      jest.runAllTimers()

      const result = await resultPromise

      expect(result.success).toBe(true)
      expect(result.output.waited).toBe(true)
      expect(result.output.durationMs).toBe(5000)
    })

    test('should execute WAIT activity with simple duration format', async () => {
      const activity: ActivityDefinition = {
        activityId: 'wait-2',
        activityName: 'Wait 30 seconds',
        activityType: 'WAIT',
        config: {
          duration: '30s',
        },
      }

      const resultPromise = activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      jest.runAllTimers()

      const result = await resultPromise

      expect(result.success).toBe(true)
      expect(result.output.waited).toBe(true)
      expect(result.output.durationMs).toBe(30000)
    })

    test('should fail WAIT activity if duration is missing', async () => {
      const activity: ActivityDefinition = {
        activityId: 'wait-3',
        activityName: 'Invalid Wait',
        activityType: 'WAIT',
        config: {},
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('requires "duration"')
      expect(result.error).toContain('"until"')
    })

    test('should fail WAIT activity if duration format is invalid', async () => {
      const activity: ActivityDefinition = {
        activityId: 'wait-4',
        activityName: 'Bad Duration',
        activityType: 'WAIT',
        config: {
          duration: 'invalid',
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('Invalid duration format')
    })

    test('should execute WAIT activity with "until" datetime', async () => {
      // Set target 10 seconds in the future
      const futureDate = new Date(Date.now() + 10000).toISOString()

      const activity: ActivityDefinition = {
        activityId: 'wait-until-1',
        activityName: 'Wait Until',
        activityType: 'WAIT',
        config: {
          until: futureDate,
        },
      }

      const resultPromise = activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      jest.runAllTimers()

      const result = await resultPromise

      expect(result.success).toBe(true)
      expect(result.output.waited).toBe(true)
      expect(result.output.durationMs).toBeGreaterThanOrEqual(0)
      expect(result.output.durationMs).toBeLessThanOrEqual(10000)
    })

    test('should complete immediately if "until" datetime is in the past', async () => {
      const pastDate = new Date(Date.now() - 60000).toISOString()

      const activity: ActivityDefinition = {
        activityId: 'wait-until-2',
        activityName: 'Wait Until Past',
        activityType: 'WAIT',
        config: {
          until: pastDate,
        },
      }

      const resultPromise = activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      jest.runAllTimers()

      const result = await resultPromise

      expect(result.success).toBe(true)
      expect(result.output.waited).toBe(true)
      expect(result.output.durationMs).toBe(0)
    })

    test('should fail if "until" datetime is invalid', async () => {
      const activity: ActivityDefinition = {
        activityId: 'wait-until-3',
        activityName: 'Invalid Until',
        activityType: 'WAIT',
        config: {
          until: 'not-a-date',
        },
      }

      const result = await activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('invalid "until" datetime')
    })

    test('should interpolate variables in WAIT duration config', async () => {
      mockContext.workflowContext.waitTime = 'PT10S'

      const activity: ActivityDefinition = {
        activityId: 'wait-5',
        activityName: 'Dynamic Wait',
        activityType: 'WAIT',
        config: {
          duration: '{{context.waitTime}}',
        },
      }

      const resultPromise = activityExecutor.executeActivity(
        mockEm,
        mockContainer,
        activity,
        mockContext
      )

      jest.runAllTimers()

      const result = await resultPromise

      expect(result.success).toBe(true)
      expect(result.output.waited).toBe(true)
      expect(result.output.durationMs).toBe(10000)
    })
  })

  describe('enqueueActivity capability gate', () => {
    test('refuses to enqueue CALL_API async with the registry reason', async () => {
      const activity: ActivityDefinition = {
        activityId: 'call-api-async-1',
        activityName: 'Async Call API',
        activityType: 'CALL_API',
        config: { endpoint: '/api/example' },
        async: true,
      }

      await expect(
        activityExecutor.enqueueActivity(mockEm, activity, mockContext)
      ).rejects.toThrow(
        'Activity type CALL_API cannot run asynchronously (mintsPerRequestKey)'
      )
    })

    test('refuses to enqueue SET_VARIABLE async with the registry reason', async () => {
      const activity: ActivityDefinition = {
        activityId: 'set-variable-async-1',
        activityName: 'Async Set Variable',
        activityType: 'SET_VARIABLE',
        config: { assignments: [{ path: 'customer.priority', value: 'high' }] },
        async: true,
      }

      await expect(
        activityExecutor.enqueueActivity(mockEm, activity, mockContext)
      ).rejects.toThrow(
        'Activity type SET_VARIABLE cannot run asynchronously (asyncResumeMergeDoesNotApplyAssignments)'
      )
    })
  })
})

describe('resolveActivityTimeoutMs', () => {
  const resolve = activityExecutor.resolveActivityTimeoutMs

  test('prefers the canonical timeoutMs over the deprecated alias', () => {
    expect(resolve({ timeoutMs: 5000, timeout: 'PT30S' })).toBe(5000)
  })

  test('reads a plain millisecond string from the deprecated alias', () => {
    expect(resolve({ timeout: '30000' })).toBe(30000)
  })

  test('reads a duration string from the deprecated alias', () => {
    expect(resolve({ timeout: 'PT30S' })).toBe(30 * 1000)
    expect(resolve({ timeout: '5m' })).toBe(5 * 60 * 1000)
  })

  test('falls back to the alias when timeoutMs is not a usable value', () => {
    expect(resolve({ timeoutMs: 0, timeout: '30000' })).toBe(30000)
  })

  test('ignores a malformed alias rather than throwing mid-execution', () => {
    expect(resolve({ timeout: 'not-a-duration' })).toBeUndefined()
  })

  test('returns undefined when no timeout is configured', () => {
    expect(resolve({})).toBeUndefined()
  })
})
