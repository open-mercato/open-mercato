import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { LockMode, type EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import * as workflowExecutor from '../workflow-executor'
import { WORKFLOW_ENGINE_VERSION } from '../engine-version'
import { decryptEntitiesWithFallbackScope } from '@open-mercato/shared/lib/encryption/subscriber'
import { StepInstance, UserTask, WorkflowEvent, WorkflowInstance } from '../../data/entities'
import type { WorkflowDefinition } from '../../data/entities'

jest.mock('../transition-handler', () => ({
  findValidTransitions: jest.fn(),
  executeTransition: jest.fn(),
}))

jest.mock('../compensation-handler', () => ({
  compensateWorkflow: jest.fn(),
}))

jest.mock('../step-handler', () => ({
  executeStep: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/subscriber')>(
    '@open-mercato/shared/lib/encryption/subscriber'
  )
  return {
    ...actual,
    decryptEntitiesWithFallbackScope: jest.fn(actual.decryptEntitiesWithFallbackScope),
  }
})

describe('Workflow Executor (Unit Tests)', () => {
  let mockEm: jest.Mocked<EntityManager>
  let mockContainer: jest.Mocked<AwilixContainer>

  const testTenantId = '00000000-0000-4000-8000-000000000001'
  const testOrgId = '00000000-0000-4000-8000-000000000002'
  const testDefinitionId = '00000000-0000-4000-8000-000000000003'
  const testInstanceId = '00000000-0000-4000-8000-000000000004'

  describe('hasWorkflowStepReference', () => {
    const scope = { tenantId: testTenantId, organizationId: testOrgId }
    const stepInstanceId = '00000000-0000-4000-8000-000000000005'

    test('requires the exact step instance to belong to the scoped workflow instance', async () => {
      mockEm.findOne.mockResolvedValueOnce({ id: testInstanceId })
      mockEm.findOne.mockResolvedValueOnce({ id: stepInstanceId })
      const result = await workflowExecutor.hasWorkflowStepReference(
        mockEm as unknown as PostgreSqlEntityManager, scope, testInstanceId, 'review', stepInstanceId,
      )
      expect(result).toBe(true)
      expect(mockEm.findOne).toHaveBeenNthCalledWith(
        1, WorkflowInstance, { id: testInstanceId, ...scope, deletedAt: null }, { fields: ['id'] },
      )
      expect(mockEm.findOne).toHaveBeenNthCalledWith(
        2, StepInstance, { id: stepInstanceId, workflowInstanceId: testInstanceId, stepId: 'review', ...scope }, { fields: ['id'] },
      )
    })

    test('returns false without reading steps when the scoped instance is missing', async () => {
      mockEm.findOne.mockResolvedValueOnce(null)
      const result = await workflowExecutor.hasWorkflowStepReference(
        mockEm as unknown as PostgreSqlEntityManager, scope, testInstanceId, 'review', stepInstanceId,
      )
      expect(result).toBe(false)
      expect(mockEm.findOne).toHaveBeenCalledTimes(1)
    })

    test('rejects an invalid occurrence identifier before querying the database', async () => {
      const result = await workflowExecutor.hasWorkflowStepReference(
        mockEm as unknown as PostgreSqlEntityManager, scope, testInstanceId, 'review', 'invalid-id',
      )
      expect(result).toBe(false)
      expect(mockEm.findOne).not.toHaveBeenCalled()
    })
  })

  // Mock workflow definition with simple START -> END flow
  const mockDefinition: Partial<WorkflowDefinition> = {
    id: testDefinitionId,
    workflowId: 'simple-workflow',
    workflowName: 'Simple Workflow',
    version: 1,
    enabled: true,
    definition: {
      steps: [
        {
          stepId: 'start',
          stepName: 'Start',
          stepType: 'START',
        },
        {
          stepId: 'end',
          stepName: 'End',
          stepType: 'END',
        },
      ],
      transitions: [
        {
          transitionId: 'start-to-end',
          fromStepId: 'start',
          toStepId: 'end',
          trigger: 'auto',
          priority: 0,
        },
      ],
    },
    tenantId: testTenantId,
    organizationId: testOrgId,
  }

  beforeEach(() => {
    // Create mock EntityManager
    mockEm = {
      findOne: jest.fn(),
      find: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      create: jest.fn(),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn(),
      nativeDelete: jest.fn(),
      createQueryBuilder: jest.fn(),
      transactional: jest.fn(async (callback: (trx: EntityManager) => Promise<unknown>) => callback(mockEm)),
    } as any

    // Create mock DI Container
    mockContainer = {
      resolve: jest.fn(),
    } as any

    // Reset all mocks
    jest.clearAllMocks()
  })

  // ============================================================================
  // startWorkflow() Tests
  // ============================================================================

  describe('startWorkflow', () => {
    test('should start workflow successfully', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition as WorkflowDefinition)

      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: { initialData: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.create.mockReturnValue(mockInstance)

      const instance = await workflowExecutor.startWorkflow(mockEm, {
        workflowId: 'simple-workflow',
        initialContext: { initialData: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
      })

      expect(instance).toBeDefined()
      expect(instance.workflowId).toBe('simple-workflow')
      expect(instance.status).toBe('RUNNING')
      expect(instance.currentStepId).toBe('start')
      expect(mockEm.create).toHaveBeenCalled()
      expect(mockEm.persist).toHaveBeenCalledWith(mockInstance)
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should throw error if definition not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      await expect(
        workflowExecutor.startWorkflow(mockEm, {
          workflowId: 'non-existent',
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
      ).rejects.toThrow('Workflow definition not found')
    })

    test('should throw error if definition is disabled', async () => {
      const disabledDefinition = {
        ...mockDefinition,
        enabled: false,
      }
      mockEm.findOne.mockResolvedValue(disabledDefinition as WorkflowDefinition)

      await expect(
        workflowExecutor.startWorkflow(mockEm, {
          workflowId: 'simple-workflow',
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
      ).rejects.toThrow('Workflow definition is disabled')
    })

    test('should refuse a definition that requires a newer engine version', async () => {
      const futureDefinition = {
        ...mockDefinition,
        metadata: { minEngineVersion: WORKFLOW_ENGINE_VERSION + 1 },
      }
      mockEm.findOne.mockResolvedValue(futureDefinition as WorkflowDefinition)

      await expect(
        workflowExecutor.startWorkflow(mockEm, {
          workflowId: 'simple-workflow',
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
      ).rejects.toThrow(`requires engine version ${WORKFLOW_ENGINE_VERSION + 1}`)
      expect(mockEm.create).not.toHaveBeenCalled()
    })

    test('should start a definition pinned to the current engine version', async () => {
      const pinnedDefinition = {
        ...mockDefinition,
        metadata: { minEngineVersion: WORKFLOW_ENGINE_VERSION },
      }
      mockEm.findOne.mockResolvedValue(pinnedDefinition as WorkflowDefinition)

      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance
      mockEm.create.mockReturnValue(mockInstance)

      const instance = await workflowExecutor.startWorkflow(mockEm, {
        workflowId: 'simple-workflow',
        tenantId: testTenantId,
        organizationId: testOrgId,
      })

      expect(instance.status).toBe('RUNNING')
    })

    test('should throw error if definition has no steps', async () => {
      const invalidDefinition = {
        ...mockDefinition,
        definition: {
          steps: [],
          transitions: [],
        },
      }
      mockEm.findOne.mockResolvedValue(invalidDefinition as WorkflowDefinition)

      await expect(
        workflowExecutor.startWorkflow(mockEm, {
          workflowId: 'simple-workflow',
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
      ).rejects.toThrow('Workflow definition must have at least START and END steps')
    })

    test('should throw error if definition has no transitions', async () => {
      const invalidDefinition = {
        ...mockDefinition,
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [],
        },
      }
      mockEm.findOne.mockResolvedValue(invalidDefinition as WorkflowDefinition)

      await expect(
        workflowExecutor.startWorkflow(mockEm, {
          workflowId: 'simple-workflow',
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
      ).rejects.toThrow('Workflow definition must have at least one transition')
    })

    test('should throw error if definition has no START step', async () => {
      const invalidDefinition = {
        ...mockDefinition,
        definition: {
          steps: [
            { stepId: 'step1', stepName: 'Step 1', stepType: 'AUTOMATED' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [
            {
              transitionId: 'step1-to-end',
              fromStepId: 'step1',
              toStepId: 'end',
              trigger: 'auto',
              priority: 0,
            },
          ],
        },
      }
      mockEm.findOne.mockResolvedValue(invalidDefinition as WorkflowDefinition)

      await expect(
        workflowExecutor.startWorkflow(mockEm, {
          workflowId: 'simple-workflow',
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
      ).rejects.toThrow('Workflow definition must have a START step')
    })

    test('should support correlation key', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition as WorkflowDefinition)

      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        correlationKey: 'order-12345',
        tenantId: testTenantId,
        organizationId: testOrgId,
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.create.mockReturnValue(mockInstance)

      const instance = await workflowExecutor.startWorkflow(mockEm, {
        workflowId: 'simple-workflow',
        correlationKey: 'order-12345',
        tenantId: testTenantId,
        organizationId: testOrgId,
      })

      expect(instance.correlationKey).toBe('order-12345')
    })

    test('should support metadata', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition as WorkflowDefinition)

      const metadata = {
        entityType: 'Order',
        entityId: '12345',
        initiatedBy: 'user@example.com',
      }

      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        metadata,
        tenantId: testTenantId,
        organizationId: testOrgId,
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.create.mockReturnValue(mockInstance)

      const instance = await workflowExecutor.startWorkflow(mockEm, {
        workflowId: 'simple-workflow',
        metadata,
        tenantId: testTenantId,
        organizationId: testOrgId,
      })

      expect(instance.metadata).toEqual(metadata)
    })

    test('should find latest enabled version if no version specified', async () => {
      mockEm.findOne.mockResolvedValue(mockDefinition as WorkflowDefinition)

      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
      } as WorkflowInstance

      mockEm.create.mockReturnValue(mockInstance)

      await workflowExecutor.startWorkflow(mockEm, {
        workflowId: 'simple-workflow',
        tenantId: testTenantId,
        organizationId: testOrgId,
      })

      // Should search for enabled definition with DESC ordering
      const callArgs = mockEm.findOne.mock.calls[0]
      expect(callArgs[0]).toEqual(expect.any(Function))
      expect(callArgs[1]).toMatchObject({
        workflowId: 'simple-workflow',
        tenantId: testTenantId,
        organizationId: testOrgId,
        enabled: true,
        deletedAt: null,
      })
      expect(callArgs[2]).toEqual({ orderBy: { version: 'DESC' } })
    })
  })

  // ============================================================================
  // executeWorkflow() Tests
  // ============================================================================

  describe('executeWorkflow', () => {
    test('should execute inside transaction and lock the workflow instance row', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: { data: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      transitionHandler.findValidTransitions.mockResolvedValue([])

      mockEm.findOne
        .mockResolvedValueOnce(mockInstance)
        .mockResolvedValueOnce(mockDefinition as WorkflowDefinition)
        .mockResolvedValueOnce(mockInstance)

      await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(mockEm.transactional).toHaveBeenCalled()
      expect(mockEm.findOne).toHaveBeenCalledWith(
        expect.any(Function),
        { id: testInstanceId },
        expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE })
      )
    })

    test('should execute workflow at END step and complete it', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'end', // Already at END step
        context: { data: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne
        .mockResolvedValueOnce(mockInstance) // First call: get instance in executeWorkflow
        .mockResolvedValueOnce(mockDefinition as WorkflowDefinition) // Second call: get definition
        .mockResolvedValueOnce(mockInstance) // Third call: refresh instance in executeWorkflow
        .mockResolvedValueOnce(mockInstance) // Fourth call: get instance in completeWorkflow
        .mockResolvedValueOnce(mockDefinition as WorkflowDefinition) // Fifth call: get definition in completeWorkflow for compensation check

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(result.status).toBe('COMPLETED')
      expect(result.currentStep).toBe('end')
      expect(result.executionTime).toBeGreaterThanOrEqual(0)
    })

    test('should return RUNNING status if not at END step', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start', // At START step
        context: { data: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne
        .mockResolvedValueOnce(mockInstance) // First call: get instance in executeWorkflow
        .mockResolvedValueOnce(mockDefinition as WorkflowDefinition) // Second call: get definition
        .mockResolvedValueOnce(mockInstance) // Third call: refresh instance in executeWorkflow

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(result.status).toBe('RUNNING')
      expect(result.currentStep).toBe('start')
    })

    test('uses metadata.initiatedBy as execution user when context user is absent', async () => {
      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }

      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: { data: 'test' },
        metadata: { initiatedBy: 'user-from-metadata' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) {
          return mockInstance
        }
        if ((where as Record<string, unknown>)?.id === testDefinitionId) {
          return mockDefinition as WorkflowDefinition
        }
        return null
      })

      transitionHandler.findValidTransitions.mockResolvedValue([
        {
          isValid: true,
          transition: {
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'auto',
          },
        },
      ])
      transitionHandler.executeTransition.mockImplementation(async () => {
        mockInstance.currentStepId = 'end'
        return { success: true }
      })

      await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(transitionHandler.findValidTransitions).toHaveBeenCalledWith(
        mockEm,
        mockInstance,
        'start',
        expect.objectContaining({ userId: 'user-from-metadata' })
      )
      expect(transitionHandler.executeTransition).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        mockInstance,
        'start',
        'end',
        expect.objectContaining({ userId: 'user-from-metadata' })
      )
    })

    test('refuses retry or resume of a persisted event actor before any step', async () => {
      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      const instance = {
        id: testInstanceId, definitionId: testDefinitionId, workflowId: 'simple-workflow',
        version: 1, status: 'RUNNING', currentStepId: 'start', context: {},
        metadata: { initiatedBy: 'victim-user', labels: { trigger_id: 'old-trigger' } },
        tenantId: testTenantId, organizationId: testOrgId, startedAt: new Date(),
        retryCount: 1, createdAt: new Date(), updatedAt: new Date(),
      } as WorkflowInstance
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) return instance
        if ((where as Record<string, unknown>)?.id === testDefinitionId) return mockDefinition as WorkflowDefinition
        return null
      })

      await expect(workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId, { userId: 'victim-user' }))
        .rejects.toThrow('Untrusted legacy event-triggered workflow identity')

      expect(transitionHandler.findValidTransitions).not.toHaveBeenCalled()
      expect(transitionHandler.executeTransition).not.toHaveBeenCalled()
    })

    test('should throw error if instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      await expect(
        workflowExecutor.executeWorkflow(mockEm, mockContainer, 'non-existent-id')
      ).rejects.toThrow('Workflow instance not found')
    })

    test('should serialize concurrent execution attempts for the same instance', async () => {
      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }

      const instance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: { data: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      let active = Promise.resolve()
      const executeOrder: string[] = []
      let firstTransition = true

      mockEm.transactional.mockImplementation(async (callback: (trx: EntityManager) => Promise<unknown>) => {
        const previous = active
        let release: (() => void) | null = null
        active = new Promise<void>((resolve) => {
          release = resolve
        })
        await previous
        try {
          return await callback(mockEm)
        } finally {
          release?.()
        }
      })

      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) {
          return instance
        }
        if ((where as Record<string, unknown>)?.id === testDefinitionId) {
          return mockDefinition as WorkflowDefinition
        }
        return null
      })

      transitionHandler.findValidTransitions.mockResolvedValue([
        {
          isValid: true,
          transition: {
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'auto',
          },
        },
      ])
      transitionHandler.executeTransition.mockImplementation(async () => {
        executeOrder.push(`run-${executeOrder.length + 1}`)
        if (firstTransition) {
          firstTransition = false
          instance.currentStepId = 'end'
        }
        return { success: true }
      })

      const first = workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)
      const second = workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)
      const results = await Promise.all([first, second])

      expect(results[0].status).toBe('COMPLETED')
      expect(results[1].status).toBe('COMPLETED')
      expect(transitionHandler.executeTransition).toHaveBeenCalledTimes(1)
      expect(executeOrder).toEqual(['run-1'])
    })

    test('should handle already completed workflow', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'COMPLETED',
        currentStepId: 'end',
        context: { data: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        completedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockResolvedValue(mockInstance)

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(result.status).toBe('COMPLETED')
      expect(result.executionTime).toBe(0)
    })

    test('should throw error for cancelled workflow', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'CANCELLED',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        cancelledAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockResolvedValue(mockInstance)

      await expect(
        workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('Cannot execute cancelled workflow')
    })

    test('should throw error if definition not found', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne
        .mockResolvedValueOnce(mockInstance)
        .mockResolvedValueOnce(null) // Definition not found

      await expect(
        workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('Workflow definition not found')
    })

    test('should return FAILED status when transition fails', async () => {
      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }

      const instance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) {
          return instance
        }
        if ((where as Record<string, unknown>)?.id === testDefinitionId) {
          return mockDefinition as WorkflowDefinition
        }
        return null
      })

      transitionHandler.findValidTransitions.mockResolvedValue([
        {
          isValid: true,
          transition: {
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'auto',
          },
        },
      ])
      transitionHandler.executeTransition.mockResolvedValue({
        success: false,
        error: 'Activities failed: Email delivery error',
      })

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(result.status).toBe('FAILED')
      expect(result.errors).toContain('Activities failed: Email delivery error')
    })

    test('a failed step keeps its message key on the instance, for the render boundary', async () => {
      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      const instance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) return instance
        if ((where as Record<string, unknown>)?.id === testDefinitionId) return mockDefinition as WorkflowDefinition
        return null
      })
      transitionHandler.findValidTransitions.mockResolvedValue([
        {
          isValid: true,
          transition: { transitionId: 'start-to-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
        },
      ])
      const details = { i18n: { key: 'workflows.some.key', params: { value: 'x' } } }
      transitionHandler.executeTransition.mockResolvedValue({ success: false, error: 'English', details })

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(instance.errorMessage).toBe('English')
      expect(instance.errorDetails).toEqual(details)
      expect(result.errorDetails).toEqual(details)
    })

    test('a failure carrying both a message key and a typed code keeps both', async () => {
      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      const instance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) return instance
        if ((where as Record<string, unknown>)?.id === testDefinitionId) return mockDefinition as WorkflowDefinition
        return null
      })
      transitionHandler.findValidTransitions.mockResolvedValue([
        {
          isValid: true,
          transition: { transitionId: 'start-to-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
        },
      ])
      const details = { i18n: { key: 'workflows.some.key', params: { value: 'x' } } }
      transitionHandler.executeTransition.mockResolvedValue({
        success: false,
        error: 'English',
        details,
        errorCode: 'invoke_agent_trigger_grant_required',
      })

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      const expected = { ...details, code: 'invoke_agent_trigger_grant_required' }
      expect(instance.errorDetails).toEqual(expected)
      expect(result.errorDetails).toEqual(expected)
    })
  })

  // ============================================================================
  // Failure Persistence Tests (issue #2291)
  // ============================================================================

  describe('failure persistence (issue #2291)', () => {
    const buildRunningInstance = (): WorkflowInstance =>
      ({
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }) as WorkflowInstance

    const mockFindOneByIds = (
      instance: WorkflowInstance,
      definition: Partial<WorkflowDefinition>
    ) => {
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) {
          return instance
        }
        if ((where as Record<string, unknown>)?.id === testDefinitionId) {
          return definition as WorkflowDefinition
        }
        return null
      })
    }

    const mockValidStartToEndTransition = () => {
      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      transitionHandler.findValidTransitions.mockResolvedValue([
        {
          isValid: true,
          transition: {
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'auto',
          },
        },
      ])
      return transitionHandler
    }

    test('should persist FAILED status, error message and WORKFLOW_FAILED event when transition is rejected', async () => {
      const instance = buildRunningInstance()
      mockFindOneByIds(instance, mockDefinition)
      const transitionHandler = mockValidStartToEndTransition()
      transitionHandler.executeTransition.mockResolvedValue({
        success: false,
        error: 'Activities failed: Email delivery error',
      })

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(result.status).toBe('FAILED')
      expect(instance.status).toBe('FAILED')
      expect(instance.errorMessage).toBe('Activities failed: Email delivery error')
      expect(instance.completedAt).toBeDefined()
      expect(mockEm.flush).toHaveBeenCalled()
      expect(mockEm.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventType: 'WORKFLOW_FAILED' })
      )
    })

    test('should persist FAILED status and WORKFLOW_FAILED event when transition execution throws', async () => {
      const instance = buildRunningInstance()
      mockFindOneByIds(instance, mockDefinition)
      const transitionHandler = mockValidStartToEndTransition()
      transitionHandler.executeTransition.mockRejectedValue(new Error('Webhook target unreachable'))

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(result.status).toBe('FAILED')
      expect(result.errors).toContain('Webhook target unreachable')
      expect(instance.status).toBe('FAILED')
      expect(instance.errorMessage).toBe('Webhook target unreachable')
      expect(mockEm.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventType: 'WORKFLOW_FAILED' })
      )
    })

    test('persists FAILED on a fresh fork when the execution transaction throws and rolls back (issue #3632)', async () => {
      // An error that escapes the inner transition try (here: findValidTransitions
      // throwing) reaches the outer catch, which re-throws → the whole transaction
      // rolls back, discarding the in-transaction FAILED write. The executor must
      // still durably mark the instance FAILED on an independent fork so it does
      // not silently stay RUNNING/start.
      const instance = buildRunningInstance()
      mockFindOneByIds(instance, mockDefinition)

      const forkInstance = buildRunningInstance()
      const forkCreate = jest.fn((_entity: unknown, data: unknown) => data)
      const forkEm = {
        findOne: jest.fn(async () => forkInstance),
        create: forkCreate,
        persist: jest.fn(),
        flush: jest.fn(),
        transactional: jest.fn(async (callback: (trx: EntityManager) => Promise<unknown>) => callback(forkEm as unknown as EntityManager)),
      }
      ;(mockEm as any).fork = jest.fn(() => forkEm)

      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      transitionHandler.findValidTransitions.mockRejectedValue(new Error('connection reset mid-step'))

      await expect(
        workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('connection reset mid-step')

      expect((mockEm as any).fork).toHaveBeenCalled()
      expect(forkInstance.status).toBe('FAILED')
      expect(forkInstance.errorMessage).toBe('connection reset mid-step')
      expect(forkCreate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventType: 'WORKFLOW_FAILED' })
      )
    })

    test('leaves a non-RUNNING instance untouched on the fork when the transaction throws', async () => {
      const instance = buildRunningInstance()
      mockFindOneByIds(instance, mockDefinition)

      // The fork sees an instance that already left RUNNING (e.g. cancelled
      // concurrently) — it must not be clobbered to FAILED.
      const forkInstance = { ...buildRunningInstance(), status: 'CANCELLED' } as WorkflowInstance
      const forkCreate = jest.fn((_entity: unknown, data: unknown) => data)
      const forkEm = {
        findOne: jest.fn(async () => forkInstance),
        create: forkCreate,
        persist: jest.fn(),
        flush: jest.fn(),
        transactional: jest.fn(async (callback: (trx: EntityManager) => Promise<unknown>) => callback(forkEm as unknown as EntityManager)),
      }
      ;(mockEm as any).fork = jest.fn(() => forkEm)

      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      transitionHandler.findValidTransitions.mockRejectedValue(new Error('boom'))

      await expect(
        workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('boom')

      expect(forkInstance.status).toBe('CANCELLED')
      expect(forkCreate).not.toHaveBeenCalled()
    })

    test('should trigger compensation when transition fails on a definition with compensatable activities', async () => {
      const compensationHandler = jest.requireMock('../compensation-handler') as {
        compensateWorkflow: jest.Mock
      }
      compensationHandler.compensateWorkflow.mockResolvedValue({
        status: 'COMPENSATED',
        compensatedActivities: 1,
        totalActivities: 1,
      })

      const compensatableDefinition: Partial<WorkflowDefinition> = {
        ...mockDefinition,
        definition: {
          steps: mockDefinition.definition!.steps,
          transitions: [
            {
              transitionId: 'start-to-end',
              fromStepId: 'start',
              toStepId: 'end',
              trigger: 'auto',
              priority: 0,
              activities: [
                {
                  activityId: 'reserve-stock',
                  activityType: 'CALL_API',
                  compensation: { activityId: 'release-stock' },
                },
              ],
            },
          ],
        },
      }

      const instance = buildRunningInstance()
      mockFindOneByIds(instance, compensatableDefinition)
      const transitionHandler = mockValidStartToEndTransition()
      transitionHandler.executeTransition.mockResolvedValue({
        success: false,
        error: 'Activities failed: stock reservation rejected',
      })

      const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

      expect(result.status).toBe('FAILED')
      expect(instance.errorMessage).toBe('Activities failed: stock reservation rejected')
      expect(compensationHandler.compensateWorkflow).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        instance,
        compensatableDefinition,
        expect.objectContaining({ continueOnError: true })
      )
    })
  })

  // ============================================================================
  // completeWorkflow() Tests
  // ============================================================================

  describe('completeWorkflow', () => {
    test('should complete workflow with COMPLETED status', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'end',
        context: { data: 'test' },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockResolvedValue(mockInstance)

      await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'COMPLETED', {
        finalResult: 'success',
      })

      expect(mockInstance.status).toBe('COMPLETED')
      expect(mockInstance.completedAt).toBeDefined()
      expect(mockInstance.context.__result).toEqual({ finalResult: 'success' })
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should complete workflow with FAILED status', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'step1',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne
        .mockResolvedValueOnce(mockInstance) // First call: get instance
        .mockResolvedValueOnce(mockDefinition as WorkflowDefinition) // Second call: get definition for compensation check

      await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'FAILED', {
        error: 'Something went wrong',
        details: { code: 'ERROR_CODE' },
      })

      expect(mockInstance.status).toBe('FAILED')
      expect(mockInstance.completedAt).toBeDefined()
      expect(mockInstance.errorMessage).toBe('Something went wrong')
      expect(mockInstance.errorDetails).toEqual({ code: 'ERROR_CODE' })
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should complete workflow with CANCELLED status', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'RUNNING',
        currentStepId: 'step1',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockResolvedValue(mockInstance)

      await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'CANCELLED')

      expect(mockInstance.status).toBe('CANCELLED')
      expect(mockInstance.cancelledAt).toBeDefined()
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should throw error if instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      await expect(
        workflowExecutor.completeWorkflow(mockEm, mockContainer, 'non-existent-id', 'COMPLETED')
      ).rejects.toThrow('Workflow instance not found')
    })

    describe('open user tasks when the run ends', () => {
      const branchInstanceId = '00000000-0000-4000-8000-000000000009'

      const buildInstance = (status: string) =>
        ({
          id: testInstanceId,
          definitionId: testDefinitionId,
          workflowId: 'simple-workflow',
          version: 1,
          status,
          currentStepId: 'review',
          context: {},
          tenantId: testTenantId,
          organizationId: testOrgId,
          startedAt: new Date(),
          retryCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        }) as WorkflowInstance

      const buildTask = (overrides: Partial<UserTask>) =>
        ({
          id: '00000000-0000-4000-8000-000000000010',
          workflowInstanceId: testInstanceId,
          stepInstanceId: '00000000-0000-4000-8000-000000000020',
          branchInstanceId: null,
          taskName: 'Review order',
          status: 'PENDING',
          tenantId: testTenantId,
          organizationId: testOrgId,
          updatedAt: new Date('2026-09-30T08:00:00.000Z'),
          ...overrides,
        }) as UserTask

      const loggedEvents = () =>
        mockEm.create.mock.calls.map((call) => call[1] as Record<string, unknown>)

      const storeTaskUpdates = (tasks: UserTask[]) => {
        mockEm.createQueryBuilder.mockReturnValue({
          update: (changes: Partial<UserTask>) => ({
            where: (where: Pick<UserTask, 'workflowInstanceId' | 'tenantId' | 'organizationId'> & {
              id: { $in: string[] }
              status: { $in: UserTask['status'][] }
            }) => ({
              returning: () => ({
                execute: async () => tasks.filter((task) =>
                  where.id.$in.includes(task.id) && task.workflowInstanceId === where.workflowInstanceId &&
                  task.tenantId === where.tenantId && task.organizationId === where.organizationId &&
                  where.status.$in.includes(task.status)
                ).map((task) => {
                  Object.assign(task, changes)
                  return { id: task.id }
                }),
              }),
            }),
          }),
        })
      }

      test('CANCELLED closes PENDING and IN_PROGRESS tasks in the run cancellation transaction', async () => {
        const instance = buildInstance('PAUSED')
        const pendingTask = buildTask({})
        const claimedTask = buildTask({
          id: '00000000-0000-4000-8000-000000000011',
          stepInstanceId: '00000000-0000-4000-8000-000000000021',
          taskName: 'Confirm stock',
          status: 'IN_PROGRESS',
          claimedBy: 'user-1',
        })
        mockEm.findOne.mockResolvedValue(instance)
        storeTaskUpdates([pendingTask, claimedTask])

        const operations: Array<Record<string, unknown>> = []
        const snapshot = () => ({
          instance: instance.status,
          cancelledAt: instance.cancelledAt ?? null,
          tasks: [pendingTask.status, claimedTask.status],
        })
        mockEm.find.mockImplementation((async () => {
          operations.push({ op: 'find', ...snapshot() })
          return [pendingTask, claimedTask]
        }) as never)
        mockEm.count.mockImplementation((async () => {
          operations.push({ op: 'count', ...snapshot() })
          return 0
        }) as never)

        const statusesAtFlush: Array<Record<string, unknown>> = []
        mockEm.flush.mockImplementation(async () => {
          operations.push({ op: 'flush', ...snapshot() })
          statusesAtFlush.push({
            instance: instance.status,
            tasks: [pendingTask.status, claimedTask.status],
            events: mockEm.create.mock.calls.length,
          })
        })

        await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'CANCELLED')

        const firstFlush = operations.findIndex((entry) => entry.op === 'flush')
        expect(operations[0]).toEqual({
          op: 'find',
          instance: 'PAUSED',
          cancelledAt: null,
          tasks: ['PENDING', 'IN_PROGRESS'],
        })
        expect(
          operations
            .slice(0, firstFlush)
            .filter((entry) => entry.op !== 'find')
            .every((entry) => (entry.tasks as string[]).join() === 'PENDING,IN_PROGRESS')
        ).toBe(true)
        expect(operations[firstFlush]).toMatchObject({
          instance: 'CANCELLED',
          tasks: ['PENDING', 'IN_PROGRESS'],
        })

        expect(mockEm.find).toHaveBeenCalledTimes(1)
        expect(mockEm.find).toHaveBeenCalledWith(UserTask, {
          workflowInstanceId: testInstanceId,
          tenantId: testTenantId,
          organizationId: testOrgId,
          status: { $in: ['PENDING', 'IN_PROGRESS'] },
        }, { disableIdentityMap: true })

        expect(pendingTask.status).toBe('CANCELLED')
        expect(claimedTask.status).toBe('CANCELLED')
        expect(pendingTask.updatedAt).toBe(instance.updatedAt)
        expect(claimedTask.updatedAt).toBe(instance.updatedAt)
        expect(instance.status).toBe('CANCELLED')

        expect(mockEm.transactional).toHaveBeenCalledTimes(1)
        expect(mockEm.createQueryBuilder).toHaveBeenCalledTimes(1)
        expect(statusesAtFlush[0]).toEqual({
          instance: 'CANCELLED',
          tasks: ['PENDING', 'IN_PROGRESS'],
          events: 0,
        })

        // One audit row per closed task, and the terminal event stays last.
        expect(loggedEvents().map((event) => event.eventType)).toEqual([
          'USER_TASK_CANCELLED',
          'USER_TASK_CANCELLED',
          'WORKFLOW_CANCELLED',
        ])
        expect(loggedEvents()[0]).toMatchObject({
          workflowInstanceId: testInstanceId,
          stepInstanceId: pendingTask.stepInstanceId,
          eventData: {
            taskId: pendingTask.id,
            taskName: 'Review order',
            reason: 'workflow-cancelled',
          },
          tenantId: testTenantId,
          organizationId: testOrgId,
        })
        expect(loggedEvents()[0]).not.toHaveProperty('branchInstanceId')
        expect(loggedEvents()[1]).toMatchObject({
          stepInstanceId: claimedTask.stepInstanceId,
          eventData: {
            taskId: claimedTask.id,
            taskName: 'Confirm stock',
            reason: 'workflow-cancelled',
          },
        })
      })

      test('CANCELLED decrypts the open tasks in the run scope before logging their names', async () => {
        const instance = buildInstance('PAUSED')
        const encryptedTask = buildTask({ taskName: 'enc:v1:cipher' })
        mockEm.findOne.mockResolvedValue(instance)
        mockEm.find.mockResolvedValue([encryptedTask] as never)
        storeTaskUpdates([encryptedTask])
        jest.mocked(decryptEntitiesWithFallbackScope)
          .mockImplementationOnce(async () => undefined)
          .mockImplementationOnce(async (targets) => {
            for (const target of targets as UserTask[]) target.taskName = 'Review order'
          })

        await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'CANCELLED')

        expect(decryptEntitiesWithFallbackScope).toHaveBeenCalledWith(
          [encryptedTask],
          expect.objectContaining({ tenantId: testTenantId, organizationId: testOrgId })
        )
        expect(encryptedTask.status).toBe('CANCELLED')
        expect(loggedEvents()[0]).toMatchObject({
          eventType: 'USER_TASK_CANCELLED',
          eventData: { taskId: encryptedTask.id, taskName: 'Review order', reason: 'workflow-cancelled' },
        })
        expect(JSON.stringify(loggedEvents())).not.toContain('enc:v1:cipher')
      })

      test('CANCELLED on a FORKED run closes a branch-scoped task and cancels the active branch', async () => {
        const instance = buildInstance('FORKED')
        const branchTask = buildTask({ branchInstanceId })
        const branch = { id: branchInstanceId, branchKey: 'branch', forkStepId: 'fork', status: 'PAUSED' }
        mockEm.findOne.mockResolvedValue(instance)
        mockEm.find.mockResolvedValueOnce([branchTask] as never).mockResolvedValueOnce([branch] as never)
        storeTaskUpdates([branchTask])

        await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'CANCELLED')

        expect(branchTask.status).toBe('CANCELLED')
        expect(branchTask.branchInstanceId).toBe(branchInstanceId)
        expect(instance.status).toBe('CANCELLED')
        expect(branch.status).toBe('CANCELLED')
        expect(mockEm.find).toHaveBeenCalledTimes(2)
        expect(mockEm.find.mock.calls[0][1]).not.toHaveProperty('branchInstanceId')
        expect(loggedEvents().map((event) => event.eventType)).toEqual([
          'PARALLEL_BRANCH_CANCELLED',
          'USER_TASK_CANCELLED',
          'WORKFLOW_CANCELLED',
        ])
        expect(loggedEvents()[1]).toMatchObject({
          branchInstanceId,
          eventData: { taskId: branchTask.id, reason: 'workflow-cancelled' },
        })
      })

      test('CANCELLED with no open task logs only the terminal event', async () => {
        mockEm.findOne.mockResolvedValue(buildInstance('RUNNING'))

        await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'CANCELLED')

        expect(loggedEvents().map((event) => event.eventType)).toEqual(['WORKFLOW_CANCELLED'])
      })

      test('CANCELLED leaves a task completed after the read intact and logs only the tasks it closed', async () => {
        const instance = buildInstance('PAUSED')
        const staleTask = buildTask({ status: 'IN_PROGRESS' })
        const completedTask = buildTask({
          status: 'COMPLETED',
          completedBy: 'user-1',
          formData: { approved: true },
        })
        const openTask = buildTask({ id: '00000000-0000-4000-8000-000000000011' })
        mockEm.findOne.mockResolvedValue(instance)
        mockEm.find.mockResolvedValue([staleTask, openTask] as never)
        storeTaskUpdates([completedTask, openTask])

        await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'CANCELLED')

        expect(instance.status).toBe('CANCELLED')
        expect(completedTask).toMatchObject({
          status: 'COMPLETED',
          completedBy: 'user-1',
          formData: { approved: true },
        })
        expect(staleTask.status).toBe('IN_PROGRESS')
        expect(openTask.status).toBe('CANCELLED')
        expect(loggedEvents()).toEqual([
          expect.objectContaining({
            eventType: 'USER_TASK_CANCELLED',
            eventData: expect.objectContaining({ taskId: openTask.id }),
          }),
          expect.objectContaining({ eventType: 'WORKFLOW_CANCELLED' }),
        ])
      })

      test('COMPLETED leaves open tasks untouched', async () => {
        const instance = buildInstance('RUNNING')
        const openTask = buildTask({})
        const taskUpdatedAt = openTask.updatedAt
        mockEm.findOne.mockResolvedValue(instance)
        mockEm.find.mockResolvedValue([openTask] as never)

        await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'COMPLETED')

        expect(instance.status).toBe('COMPLETED')
        expect(mockEm.find).not.toHaveBeenCalled()
        expect(openTask.status).toBe('PENDING')
        expect(openTask.updatedAt).toBe(taskUpdatedAt)
        expect(loggedEvents().map((event) => event.eventType)).toEqual(['WORKFLOW_COMPLETED'])
      })

      test('FAILED leaves open tasks untouched, so a retry still finds them', async () => {
        const instance = buildInstance('RUNNING')
        const openTask = buildTask({})
        const taskUpdatedAt = openTask.updatedAt
        mockEm.findOne
          .mockResolvedValueOnce(instance)
          .mockResolvedValueOnce(mockDefinition as WorkflowDefinition)
        mockEm.find.mockResolvedValue([openTask] as never)

        await workflowExecutor.completeWorkflow(mockEm, mockContainer, testInstanceId, 'FAILED', {
          error: 'Something went wrong',
        })

        expect(instance.status).toBe('FAILED')
        expect(mockEm.find).not.toHaveBeenCalled()
        expect(openTask.status).toBe('PENDING')
        expect(openTask.updatedAt).toBe(taskUpdatedAt)
        expect(loggedEvents().map((event) => event.eventType)).not.toContain('USER_TASK_CANCELLED')
      })
    })
  })

  // ============================================================================
  // Helper Functions Tests
  // ============================================================================

  describe('resumeWorkflowAfterActivities', () => {
    const asyncOutcomeEvent = (
      eventType: 'ACTIVITY_COMPLETED' | 'ACTIVITY_FAILED',
      jobId: string,
      extra: Record<string, unknown> = {},
    ) => ({
      eventType,
      eventData: { async: true, activityId: `activity-${jobId}`, jobId, ...extra },
    })

    const makeWaitingInstance = (pending: Array<{ activityId: string; jobId: string }>) => ({
      id: testInstanceId,
      definitionId: testDefinitionId,
      workflowId: 'simple-workflow',
      version: 1,
      status: 'WAITING_FOR_ACTIVITIES',
      currentStepId: 'start',
      context: { _pendingAsyncActivities: pending },
      pendingTransition: { transitionId: 'start-to-end', toStepId: 'end' },
      tenantId: testTenantId,
      organizationId: testOrgId,
      startedAt: new Date(),
      retryCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    }) as unknown as WorkflowInstance

    const stubResume = (instance: WorkflowInstance, events: Array<ReturnType<typeof asyncOutcomeEvent>>) => {
      const executeStep = jest.requireMock('../step-handler').executeStep as jest.Mock
      executeStep.mockResolvedValue({ success: true })
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) return instance
        if ((where as Record<string, unknown>)?.id === testDefinitionId) return mockDefinition as WorkflowDefinition
        return null
      })
      ;(mockEm as any).findOneOrFail = jest.fn().mockResolvedValue(mockDefinition)
      ;(mockEm as any).find = jest.fn(async (entity: unknown, where: { eventType?: unknown }) => {
        if (entity !== WorkflowEvent) return []
        return typeof where.eventType === 'string' ? events.filter((event) => event.eventType === where.eventType) : events
      })
      ;(mockEm as any).count = jest.fn(async (entity: unknown, where: { eventType?: string }) =>
        entity === WorkflowEvent ? events.filter((event) => event.eventType === where.eventType).length : 0)
      return executeStep
    }

    test('should use transaction and pessimistic write lock to prevent concurrent resume', async () => {
      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'WAITING_FOR_ACTIVITIES',
        currentStepId: 'step1',
        context: { _pendingAsyncActivities: [{ activityId: 'notify', jobId: 'job-1' }] },
        pendingTransition: null,
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      const transitionHandler = jest.requireMock('../transition-handler') as {
        findValidTransitions: jest.Mock
        executeTransition: jest.Mock
      }
      transitionHandler.findValidTransitions.mockResolvedValue([])

      let resumeFindOneCallCount = 0
      const findOneOptions: Array<Record<string, unknown>> = []
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown, opts?: any) => {
        if (opts) findOneOptions.push(opts)
        resumeFindOneCallCount++
        if (resumeFindOneCallCount === 1) return mockInstance
        if ((where as Record<string, unknown>)?.id === testInstanceId) {
          mockInstance.status = 'RUNNING' as any
          return mockInstance
        }
        if ((where as Record<string, unknown>)?.id === testDefinitionId) {
          return mockDefinition as WorkflowDefinition
        }
        return mockInstance
      })
      ;(mockEm as any).find = jest.fn(async (entity: unknown) =>
        entity === WorkflowEvent ? [asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-1')] : [])
      ;(mockEm as any).count = jest.fn(async (entity: unknown, where: { eventType?: string }) =>
        entity === WorkflowEvent && where.eventType === 'ACTIVITY_COMPLETED' ? 1 : 0)

      await workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)

      expect(mockEm.transactional).toHaveBeenCalled()

      const lockOption = findOneOptions.find(opt => opt.lockMode !== undefined)
      expect(lockOption).toBeDefined()
      expect(lockOption!.lockMode).toBe(LockMode.PESSIMISTIC_WRITE)
    })

    test('uses metadata.initiatedBy when resuming a pending async transition step', async () => {
      const executeStep = jest.requireMock('../step-handler').executeStep as jest.Mock
      executeStep.mockResolvedValue({ success: true })

      const mockInstance = {
        id: testInstanceId,
        definitionId: testDefinitionId,
        workflowId: 'simple-workflow',
        version: 1,
        status: 'WAITING_FOR_ACTIVITIES',
        currentStepId: 'step1',
        context: { _pendingAsyncActivities: [{ activityId: 'notify', jobId: 'job-1' }] },
        metadata: { initiatedBy: 'metadata-user-123' },
        pendingTransition: {
          transitionId: 'step1-to-update-order',
          toStepId: 'update-order',
        },
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      const definition = {
        ...mockDefinition,
        definition: {
          ...mockDefinition.definition!,
          steps: [
            ...mockDefinition.definition!.steps,
            {
              stepId: 'update-order',
              stepName: 'Update Order',
              stepType: 'AUTOMATED',
            },
          ],
        },
      } as WorkflowDefinition

      mockEm.findOne.mockImplementation(async (_entity: unknown, where: unknown, opts?: any) => {
        if ((where as Record<string, unknown>)?.id === testInstanceId) return mockInstance
        if ((where as Record<string, unknown>)?.id === testDefinitionId) return definition
        return null
      })
      ;(mockEm as any).findOneOrFail = jest.fn().mockResolvedValue(definition)
      ;(mockEm as any).find = jest.fn(async (entity: unknown) =>
        entity === WorkflowEvent ? [asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-1')] : [])
      ;(mockEm as any).count = jest.fn(async (entity: unknown, where: { eventType?: string }) =>
        entity === WorkflowEvent && where.eventType === 'ACTIVITY_COMPLETED' ? 1 : 0)

      await workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)

      expect(executeStep).toHaveBeenCalledWith(
        mockEm,
        mockInstance,
        'update-order',
        expect.objectContaining({
          workflowContext: mockInstance.context,
          userId: 'metadata-user-123',
        }),
        mockContainer
      )
    })

    test('ignores a failed async activity left by an earlier attempt of the run', async () => {
      const instance = makeWaitingInstance([{ activityId: 'notify', jobId: 'job-retry' }])
      const executeStep = stubResume(instance, [
        asyncOutcomeEvent('ACTIVITY_FAILED', 'job-first'),
        asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-retry', { output: { sent: true } }),
      ])

      await workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)

      expect(instance.status).not.toBe('FAILED')
      expect(instance.currentStepId).toBe('end')
      expect(instance.context['activity-job-retry_result']).toEqual({ sent: true })
      expect((mockEm as any).find).toHaveBeenCalledWith(
        WorkflowEvent,
        expect.objectContaining({
          workflowInstanceId: testInstanceId,
          eventData: { async: true, jobId: { $in: ['job-retry'] } },
        }),
        expect.anything(),
      )
      expect(executeStep).toHaveBeenCalledWith(mockEm, instance, 'end', expect.anything(), mockContainer)
    })

    test('keeps waiting while a job of the current wait is unsettled, whatever earlier waits logged', async () => {
      const instance = makeWaitingInstance([
        { activityId: 'quick', jobId: 'job-quick' },
        { activityId: 'slow', jobId: 'job-slow' },
      ])
      const executeStep = stubResume(instance, [
        asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-earlier-wait'),
        asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-quick'),
      ])

      await expect(
        workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('Activities still pending')
      expect(instance.status).toBe('WAITING_FOR_ACTIVITIES')
      expect(instance.currentStepId).toBe('start')
      expect(executeStep).not.toHaveBeenCalled()
    })

    test('counts a redelivered job once', async () => {
      const instance = makeWaitingInstance([
        { activityId: 'quick', jobId: 'job-quick' },
        { activityId: 'slow', jobId: 'job-slow' },
      ])
      stubResume(instance, [
        asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-quick'),
        asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-quick'),
      ])

      await expect(
        workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('Activities still pending')
      expect(instance.status).toBe('WAITING_FOR_ACTIVITIES')
    })

    test('treats a job whose later attempt completed as completed', async () => {
      const instance = makeWaitingInstance([{ activityId: 'notify', jobId: 'job-1' }])
      stubResume(instance, [
        asyncOutcomeEvent('ACTIVITY_FAILED', 'job-1', { attemptNumber: 1 }),
        asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-1', { attemptNumber: 2 }),
      ])

      await workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)

      expect(instance.status).not.toBe('FAILED')
      expect(instance.currentStepId).toBe('end')
    })

    test('fails the run only with the failures of the current wait', async () => {
      const instance = makeWaitingInstance([
        { activityId: 'quick', jobId: 'job-quick' },
        { activityId: 'slow', jobId: 'job-slow' },
      ])
      const executeStep = stubResume(instance, [
        asyncOutcomeEvent('ACTIVITY_FAILED', 'job-earlier-wait', { error: 'old' }),
        asyncOutcomeEvent('ACTIVITY_COMPLETED', 'job-quick'),
        asyncOutcomeEvent('ACTIVITY_FAILED', 'job-slow', { error: 'boom' }),
      ])

      await workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)

      expect(instance.status).toBe('FAILED')
      expect(instance.errorMessage).toBe('1 async activities failed')
      expect(instance.errorDetails).toEqual({
        failedActivities: [{ activityId: 'activity-job-slow', error: 'boom', jobId: 'job-slow' }],
      })
      expect(executeStep).not.toHaveBeenCalled()
    })

    test('should reject resume when instance is no longer WAITING_FOR_ACTIVITIES under lock', async () => {
      mockEm.findOne.mockResolvedValue(null)

      await expect(
        workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('Workflow instance not waiting for activities')
    })

    test('locks by id without status predicate and refreshes before checking WAITING_FOR_ACTIVITIES (#8693)', async () => {
      const runningInstance = {
        ...makeWaitingInstance([{ activityId: 'notify', jobId: 'job-1' }]),
        status: 'RUNNING',
      } as unknown as WorkflowInstance
      mockEm.findOne.mockResolvedValueOnce(runningInstance)

      await expect(
        workflowExecutor.resumeWorkflowAfterActivities(mockEm, mockContainer, testInstanceId)
      ).rejects.toThrow('Workflow instance not waiting for activities')

      expect(mockEm.findOne).toHaveBeenCalledWith(
        WorkflowInstance,
        { id: testInstanceId },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
    })

    test.each(['FAILED', 'COMPENSATED'] as const)(
      'executeWorkflow returns early without running transitions when instance is already %s (#8693)',
      async (terminalStatus) => {
        const terminalInstance = {
          ...makeWaitingInstance([]),
          status: terminalStatus,
          currentStepId: 'approval',
        } as unknown as WorkflowInstance
        mockEm.findOne.mockResolvedValueOnce(terminalInstance)
        const transitionHandler = jest.requireMock('../transition-handler') as {
          executeTransition: jest.Mock
        }
        transitionHandler.executeTransition.mockClear()

        const result = await workflowExecutor.executeWorkflow(mockEm, mockContainer, testInstanceId)

        expect(result).toMatchObject({ status: terminalStatus, currentStep: 'approval', events: [] })
        expect(mockEm.findOne).toHaveBeenCalledWith(
          WorkflowInstance,
          { id: testInstanceId },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        )
        expect(transitionHandler.executeTransition).not.toHaveBeenCalled()
      },
    )
  })

  describe('getWorkflowInstance', () => {
    test('should get workflow instance by ID', async () => {
      const mockInstance = {
        id: testInstanceId,
        workflowId: 'simple-workflow',
        status: 'RUNNING',
        definitionId: testDefinitionId,
        version: 1,
        currentStepId: 'start',
        context: {},
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockResolvedValue(mockInstance)

      const instance = await workflowExecutor.getWorkflowInstance(mockEm, testInstanceId)

      expect(instance).toBeDefined()
      expect(instance?.id).toBe(testInstanceId)
      const findOneCall = mockEm.findOne.mock.calls[0]
      expect(findOneCall[0]).toEqual(expect.any(Function))
      expect(findOneCall[1]).toEqual({ id: testInstanceId })
    })

    test('should return null if instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      const instance = await workflowExecutor.getWorkflowInstance(mockEm, 'non-existent-id')

      expect(instance).toBeNull()
    })
  })

  describe('updateWorkflowContext', () => {
    test('should update workflow context', async () => {
      const mockInstance = {
        id: testInstanceId,
        workflowId: 'simple-workflow',
        status: 'RUNNING',
        context: { existingKey: 'existingValue' },
        definitionId: testDefinitionId,
        version: 1,
        currentStepId: 'start',
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockResolvedValue(mockInstance)

      await workflowExecutor.updateWorkflowContext(mockEm, testInstanceId, {
        newKey: 'newValue',
      })

      expect(mockInstance.context).toEqual({
        existingKey: 'existingValue',
        newKey: 'newValue',
      })
      expect(mockInstance.updatedAt).toBeDefined()
      expect(mockEm.flush).toHaveBeenCalled()
    })

    test('should throw error if instance not found', async () => {
      mockEm.findOne.mockResolvedValue(null)

      await expect(
        workflowExecutor.updateWorkflowContext(mockEm, 'non-existent-id', { key: 'value' })
      ).rejects.toThrow('Workflow instance not found')
    })

    test('should merge context updates with existing context', async () => {
      const mockInstance = {
        id: testInstanceId,
        workflowId: 'simple-workflow',
        status: 'RUNNING',
        context: { key1: 'value1', key2: 'value2' },
        definitionId: testDefinitionId,
        version: 1,
        currentStepId: 'start',
        tenantId: testTenantId,
        organizationId: testOrgId,
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as WorkflowInstance

      mockEm.findOne.mockResolvedValue(mockInstance)

      await workflowExecutor.updateWorkflowContext(mockEm, testInstanceId, {
        key2: 'updatedValue2',
        key3: 'value3',
      })

      expect(mockInstance.context).toEqual({
        key1: 'value1',
        key2: 'updatedValue2',
        key3: 'value3',
      })
    })
  })
})
