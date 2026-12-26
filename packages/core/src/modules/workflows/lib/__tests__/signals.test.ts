/**
 * Signals Feature Tests - Phase 9.1
 *
 * Tests for WAIT_FOR_SIGNAL step type and signal handling
 */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('../workflow-executor', () => ({
  dispatchAgentOutcomeForCurrentStep: jest.fn(),
  handleTransitionFailure: jest.fn(),
}))
jest.mock('../parallel-handler', () => ({
  resumeBranch: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(),
}))

import { isRaw } from '@mikro-orm/core'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import {
  findOneWithDecryption,
  findWithDecryption,
} from '@open-mercato/shared/lib/encryption/find'
import {
  sendSignal,
  sendSignalByCorrelationKey,
  sendSignalByCorrelationKeyWithResults,
  SignalError,
} from '../signal-handler'
import { dispatchAgentOutcomeForCurrentStep, handleTransitionFailure } from '../workflow-executor'
import { resumeBranch } from '../parallel-handler'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { StepInstance, WorkflowDefinition, WorkflowInstance } from '../../data/entities'

const mockFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

describe('Workflow Signals - Phase 9.1', () => {
  // Test data
  const tenantId = 'tenant-123'
  const organizationId = 'org-123'
  const instanceId = 'instance-123'
  const userId = 'user-123'
  const definitionId = 'def-123'

  const mockEm = {
    find: jest.fn(),
    findOne: jest.fn(),
    flush: jest.fn(),
    nativeUpdate: jest.fn(),
  } as any

  const mockLogWorkflowEvent = jest.fn()
  const mockExitStep = jest.fn()
  const mockFindValidTransitions = jest.fn()
  const mockExecuteTransition = jest.fn()
  const mockExecuteWorkflow = jest.fn()
  const mockCompleteWorkflow = jest.fn()

  const mockContainer = {
    resolve: jest.fn((token: string) => {
      switch (token) {
        case 'eventLogger': return { logWorkflowEvent: mockLogWorkflowEvent }
        case 'stepHandler': return { exitStep: mockExitStep }
        case 'transitionHandler': return {
          findValidTransitions: mockFindValidTransitions,
          executeTransition: mockExecuteTransition,
        }
        case 'workflowExecutor': return {
          executeWorkflow: mockExecuteWorkflow,
          completeWorkflow: mockCompleteWorkflow,
        }
        default: throw new Error(`Unexpected DI token in test: ${token}`)
      }
    }),
  } as any

  const mockInstance = {
    id: instanceId,
    definitionId,
    status: 'PAUSED',
    currentStepId: 'wait_approval',
    context: { orderId: 'order-123' },
    version: 1,
    workflowId: 'signal_workflow',
    startedAt: new Date(),
    retryCount: 0,
    createdAt: new Date(),
    tenantId,
    organizationId,
    waitVersion: 0,
    updatedAt: new Date(),
  }

  const mockDefinition = {
    id: definitionId,
    workflowId: 'signal_workflow',
    tenantId,
    organizationId,
    definition: {
      steps: [
        { stepId: 'start', stepType: 'START' },
        {
          stepId: 'wait_approval',
          stepType: 'WAIT_FOR_SIGNAL',
          stepName: 'Wait for Approval',
          signalConfig: {
            signalName: 'approval_granted',
            timeout: 'PT5M',
          },
        },
        { stepId: 'process', stepType: 'AUTOMATED' },
        { stepId: 'end', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 't1', fromStepId: 'start', toStepId: 'wait_approval', trigger: 'auto' },
        { transitionId: 't2', fromStepId: 'wait_approval', toStepId: 'process', trigger: 'auto' },
        { transitionId: 't3', fromStepId: 'process', toStepId: 'end', trigger: 'auto' },
      ],
    },
  }

  const twoWaitDefinition = {
    ...mockDefinition,
    definition: {
      steps: [
        { stepId: 'start', stepType: 'START' },
        { stepId: 'wait_approval', stepType: 'WAIT_FOR_SIGNAL', signalConfig: { signalName: 'approval_granted' } },
        { stepId: 'wait_second', stepType: 'WAIT_FOR_SIGNAL', signalConfig: { signalName: 'approval_granted' } },
        { stepId: 'end', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 't1', fromStepId: 'start', toStepId: 'wait_approval', trigger: 'auto' },
        { transitionId: 't2', fromStepId: 'wait_approval', toStepId: 'wait_second', trigger: 'auto' },
        { transitionId: 't3', fromStepId: 'wait_second', toStepId: 'end', trigger: 'auto' },
      ],
    },
  }

  const mockStepInstance = {
    id: 'step-instance-123',
    workflowInstanceId: instanceId,
    stepId: 'wait_approval',
    status: 'ACTIVE',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockLogWorkflowEvent.mockResolvedValue({} as any)
    mockEm.flush.mockResolvedValue(undefined)
    mockEm.nativeUpdate.mockResolvedValue(1)
    mockExitStep.mockResolvedValue(undefined)
    mockExecuteWorkflow.mockResolvedValue({} as any)
    mockCompleteWorkflow.mockResolvedValue(undefined)
    ;(dispatchAgentOutcomeForCurrentStep as jest.Mock).mockResolvedValue(null)
    ;(handleTransitionFailure as jest.Mock).mockImplementation(async (...args: unknown[]) => ({
      kind: 'failed',
      error: (args[3] as { error?: string }).error ?? 'Transition failed',
      notes: [],
    }))
    mockFindValidTransitions.mockResolvedValue([
      {
        transition: { toStepId: 'process', fromStepId: 'wait_approval', trigger: 'auto' },
        isValid: true,
      },
    ])
    mockExecuteTransition.mockResolvedValue({ success: true })
  })

  describe('Branch-scoped signals', () => {
    const branchInstanceId = 'branch-instance-123'
    const options = {
      instanceId,
      signalName: 'approval_granted',
      payload: { approved: true },
      userId,
      tenantId,
      organizationId,
    }

    beforeEach(() => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance, status: 'FORKED' } as WorkflowInstance)
        .mockResolvedValueOnce(mockDefinition as WorkflowDefinition)
      mockEm.find.mockResolvedValueOnce([{ id: branchInstanceId, currentStepId: 'wait_approval' }])
      mockEm.findOne.mockResolvedValueOnce(mockStepInstance)
    })

    const transactionEm = { branchSignalTransaction: true }

    beforeEach(() => {
      mockEm.transactional = jest.fn(
        <T,>(work: (manager: typeof transactionEm) => Promise<T>) => work(transactionEm),
      )
    })

    it('refuses a declined resume without logging a receipt or executing the workflow', async () => {
      jest.mocked(resumeBranch).mockResolvedValueOnce(false)

      await expect(sendSignal(mockEm, mockContainer, options)).rejects.toMatchObject({
        code: 'WORKFLOW_NOT_PAUSED',
        message: 'This run was already resumed by another request.',
      })
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    it('logs one receipt after a successful resume and before continuing execution', async () => {
      const mockResumeBranch = jest.mocked(resumeBranch)
      mockResumeBranch.mockResolvedValueOnce(true)

      await sendSignal(mockEm, mockContainer, options)

      expect(mockResumeBranch).toHaveBeenCalledWith(transactionEm, {
        instanceId,
        branchInstanceId,
        tenantId,
        organizationId,
        contextMerge: options.payload,
        exitStepInstanceId: mockStepInstance.id,
        exitOutput: { signalName: options.signalName, payload: options.payload },
      })
      expect(mockLogWorkflowEvent).toHaveBeenCalledTimes(1)
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(transactionEm, {
        workflowInstanceId: instanceId,
        stepInstanceId: mockStepInstance.id,
        branchInstanceId,
        eventType: 'SIGNAL_RECEIVED',
        eventData: { signalName: options.signalName, branch: true },
        userId,
        tenantId,
        organizationId,
      })
      expect(mockExecuteWorkflow).toHaveBeenCalledWith(mockEm, mockContainer, instanceId, { userId })
      expect(mockResumeBranch.mock.invocationCallOrder[0]).toBeLessThan(mockLogWorkflowEvent.mock.invocationCallOrder[0])
      expect(mockLogWorkflowEvent.mock.invocationCallOrder[0]).toBeLessThan(mockExecuteWorkflow.mock.invocationCallOrder[0])
    })


    it('stops execution when the receipt write fails inside the branch transaction', async () => {
      const receiptError = new Error('test receipt write failure')
      jest.mocked(resumeBranch).mockResolvedValueOnce(true)
      mockLogWorkflowEvent.mockRejectedValueOnce(receiptError)

      await expect(sendSignal(mockEm, mockContainer, options)).rejects.toBe(receiptError)
      expect(mockEm.transactional).toHaveBeenCalledTimes(1)
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })
  })

  describe('Basic Signal Sending', () => {
    it('should send signal to paused workflow instance', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload: { approved: true },
        userId,
        tenantId,
        organizationId,
      })

      // Verify SIGNAL_RECEIVED event logged
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          workflowInstanceId: instanceId,
          eventType: 'SIGNAL_RECEIVED',
          eventData: expect.objectContaining({
            signalName: 'approval_granted',
            payload: { approved: true },
          }),
          userId,
          tenantId,
          organizationId,
        })
      )

      // Verify step exited
      expect(mockExitStep).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ id: mockStepInstance.id }),
        expect.objectContaining({
          signalName: 'approval_granted',
          payload: { approved: true },
        })
      )

      // Verify workflow execution resumed
      expect(mockExecuteWorkflow).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        instanceId,
        expect.objectContaining({ userId })
      )
    })

    it('should merge signal payload into workflow context', async () => {
      const instance: any = {
        ...mockInstance,
        context: { existingData: 'value' },
        version: 1,
        workflowId: 'signal_workflow',
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance)
        .mockResolvedValueOnce(mockDefinition as any)
        .mockResolvedValueOnce(mockStepInstance as any)

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload: { name: 'John', amount: 100 },
        userId,
        tenantId,
        organizationId,
      })

      // Verify context was updated
      expect(instance.context.existingData).toBe('value')
      expect(instance.context.name).toBe('John')
      expect(instance.context.amount).toBe(100)
      expect(instance.context.signal_approval_granted_payload).toEqual({
        name: 'John',
        amount: 100,
      })
      expect(instance.context.signal_approval_granted_receivedAt).toBeDefined()
    })

    it('should handle signal without payload', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        // No payload
        userId,
        tenantId,
        organizationId,
      })

      // Should work without errors
      expect(mockExecuteWorkflow).toHaveBeenCalled()
    })
  })

  describe('Error Handling', () => {
    it('should throw INSTANCE_NOT_FOUND when workflow does not exist', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce(null) // Instance not found

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'test',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow(SignalError)

      mockFindOneWithDecryption.mockResolvedValueOnce(null)
      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'test',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('not found')
    })

    it('should throw WORKFLOW_NOT_PAUSED when workflow is not paused', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce({
        ...mockInstance,
        status: 'RUNNING',
      } as any)

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'test',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('not paused')
    })

    it('should throw DEFINITION_NOT_FOUND when definition does not exist', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any) // Instance found
        .mockResolvedValueOnce(null) // Definition not found

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'test',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('definition not found')
    })

    it('should throw NOT_WAITING_FOR_SIGNAL when current step is not WAIT_FOR_SIGNAL', async () => {
      const definitionWithoutSignal = {
        ...mockDefinition,
        definition: {
          steps: [
            { stepId: 'start', stepType: 'START' },
            { stepId: 'wait_approval', stepType: 'AUTOMATED' }, // Not WAIT_FOR_SIGNAL
            { stepId: 'end', stepType: 'END' },
          ],
          transitions: [],
        },
      }

      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce(definitionWithoutSignal as any)

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'test',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('not waiting for signal')
    })

    it('should throw SIGNAL_NAME_MISMATCH when signal name does not match', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'wrong_signal_name',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('mismatch')
    })
  })

  describe('Concurrent delivery (#7185)', () => {
    type InstanceRow = { status: string; currentStepId: string }

    afterEach(() => {
      mockFindOneWithDecryption.mockReset()
      mockFindWithDecryption.mockReset()
      mockEm.nativeUpdate.mockReset()
    })

    function wireSharedRow(row: InstanceRow, readers: number) {
      let pendingReads = readers
      let releaseReads: () => void = () => {}
      const allRead = new Promise<void>((resolve) => { releaseReads = resolve })

      mockFindOneWithDecryption.mockImplementation((async (_em: unknown, entity: { name?: string }) => {
        if (entity === WorkflowInstance) {
          const snapshot = { ...mockInstance, ...row, context: { ...mockInstance.context } }
          pendingReads -= 1
          if (pendingReads <= 0) releaseReads()
          await allRead
          return snapshot
        }
        if (entity === WorkflowDefinition) return { ...mockDefinition }
        if (entity === StepInstance) return { ...mockStepInstance }
        return null
      }) as any)

      mockEm.nativeUpdate.mockImplementation(async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
        if (row.status !== where.status || row.currentStepId !== where.currentStepId) return 0
        row.status = data.status as string
        return 1
      })
    }

    const deliver = () =>
      sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload: { approved: true },
        userId,
        tenantId,
        organizationId,
      })

    it('advances a PAUSED instance exactly once when the same signal arrives three times concurrently', async () => {
      const row: InstanceRow = { status: 'PAUSED', currentStepId: 'wait_approval' }
      wireSharedRow(row, 3)

      const results = await Promise.allSettled([deliver(), deliver(), deliver()])

      const fulfilled = results.filter((result) => result.status === 'fulfilled')
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(2)
      for (const loser of rejected) {
        expect(loser.reason).toBeInstanceOf(SignalError)
        expect(loser.reason.code).toBe('WORKFLOW_NOT_PAUSED')
      }

      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(3)
      expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
        WorkflowInstance,
        expect.objectContaining({
          id: instanceId,
          tenantId,
          organizationId,
          status: 'PAUSED',
          currentStepId: 'wait_approval',
        }),
        expect.objectContaining({ status: 'RUNNING' }),
      )
      expect(mockLogWorkflowEvent).toHaveBeenCalledTimes(1)
      expect(mockExitStep).toHaveBeenCalledTimes(1)
      expect(mockExecuteTransition).toHaveBeenCalledTimes(1)
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1)
      expect(row.status).toBe('RUNNING')
    })

    it('refuses a stale delivery once the instance has parked on a different step', async () => {
      const row: InstanceRow = { status: 'PAUSED', currentStepId: 'wait_approval' }
      wireSharedRow(row, 1)
      mockEm.nativeUpdate.mockImplementationOnce(async () => {
        row.currentStepId = 'review_task'
        return 0
      })

      await expect(deliver()).rejects.toMatchObject({ code: 'WORKFLOW_NOT_PAUSED' })
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it('does not claim the instance when validation rejects the signal', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'wrong_signal_name',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toMatchObject({ code: 'SIGNAL_NAME_MISMATCH' })
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    })

    it('refuses an expectedStepId delivery when the instance is PAUSED on a later wait for the same signal', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance, status: 'PAUSED', currentStepId: 'wait_second' } as any)
        .mockResolvedValueOnce({ ...twoWaitDefinition } as any)

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          expectedStepId: 'wait_approval',
          signalName: 'approval_granted',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toMatchObject({ code: 'WORKFLOW_NOT_PAUSED' })
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
    })

    it('fan-out does not advance an instance listed on wait1 that a concurrent fan-out already parked on wait2', async () => {
      mockFindWithDecryption.mockResolvedValueOnce([
        { ...mockInstance, correlationKey: 'batch-wait', currentStepId: 'wait_approval' },
      ] as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance, status: 'PAUSED', currentStepId: 'wait_second' } as any)
        .mockResolvedValueOnce({ ...twoWaitDefinition } as any)

      const result = await sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
        correlationKey: 'batch-wait',
        signalName: 'approval_granted',
        userId,
        tenantId,
        organizationId,
      })

      expect(result).toEqual({
        count: 0,
        failures: [{ instanceId, code: 'WORKFLOW_NOT_PAUSED', message: 'Workflow is not paused' }],
      })
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    it('advances each instance exactly once when three fan-out calls race over two same-signal waits', async () => {
      const ids = ['instance-a', 'instance-b']
      const rows = new Map<string, InstanceRow>(ids.map((id) => [id, { status: 'PAUSED', currentStepId: 'wait_approval' }]))
      const nextStep: Record<string, string> = { wait_approval: 'wait_second', wait_second: 'end' }
      const signalReceived = new Map<string, number>()

      let listings = 0
      let releaseListings: () => void = () => {}
      const allListed = new Promise<void>((resolve) => { releaseListings = resolve })
      let releaseStraggler: () => void = () => {}
      const firstTwoSettled = new Promise<void>((resolve) => { releaseStraggler = resolve })
      mockFindWithDecryption.mockImplementation((async () => {
        const listed = ids
          .filter((id) => rows.get(id)!.status === 'PAUSED')
          .map((id) => ({ ...mockInstance, id, correlationKey: 'batch-race', ...rows.get(id)! }))
        listings += 1
        const isStraggler = listings === 3
        if (isStraggler) releaseListings()
        await allListed
        if (isStraggler) await firstTwoSettled
        return listed
      }) as any)
      mockFindOneWithDecryption.mockImplementation((async (_em: unknown, entity: unknown, where: { id?: string; workflowInstanceId?: string }) => {
        if (entity === WorkflowInstance) {
          const row = rows.get(where.id as string)
          return row ? { ...mockInstance, id: where.id, ...row, context: {} } : null
        }
        if (entity === WorkflowDefinition) return { ...twoWaitDefinition }
        if (entity === StepInstance) return { ...mockStepInstance, workflowInstanceId: where.workflowInstanceId }
        return null
      }) as any)
      mockEm.nativeUpdate.mockImplementation(async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
        const row = rows.get(where.id as string)
        if (!row || row.status !== where.status || row.currentStepId !== where.currentStepId) return 0
        row.status = data.status as string
        return 1
      })
      mockLogWorkflowEvent.mockImplementation(async (_em: unknown, event: { workflowInstanceId: string }) => {
        signalReceived.set(event.workflowInstanceId, (signalReceived.get(event.workflowInstanceId) ?? 0) + 1)
        return {}
      })
      mockFindValidTransitions.mockImplementation(async (_em: unknown, _instance: unknown, fromStepId: string) => [
        { transition: { transitionId: `t_${fromStepId}`, fromStepId, toStepId: nextStep[fromStepId], trigger: 'auto' }, isValid: true },
      ])
      mockExecuteTransition.mockImplementation(async (_em: unknown, _container: unknown, instance: { id: string }, _from: string, toStepId: string) => {
        rows.get(instance.id)!.currentStepId = toStepId
        return { success: true }
      })
      mockExecuteWorkflow.mockImplementation(async (_em: unknown, _container: unknown, id: string) => {
        const row = rows.get(id)!
        row.status = row.currentStepId === 'end' ? 'COMPLETED' : 'PAUSED'
        return {}
      })

      const fanOut = () =>
        sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
          correlationKey: 'batch-race',
          signalName: 'approval_granted',
          userId,
          tenantId,
          organizationId,
        })
      const firstTwo = Promise.all([fanOut(), fanOut()])
      const straggler = fanOut()
      const settled = await firstTwo
      releaseStraggler()
      const results = [...settled, await straggler]

      expect(results.reduce((sum, result) => sum + result.count, 0)).toBe(2)
      const failures = results.flatMap((result) => result.failures)
      expect(failures).toHaveLength(4)
      for (const failure of failures) expect(failure.code).toBe('WORKFLOW_NOT_PAUSED')
      for (const id of ids) {
        expect(rows.get(id)).toEqual({ status: 'PAUSED', currentStepId: 'wait_second' })
        expect(signalReceived.get(id)).toBe(1)
      }
    })

    it('hands the wait back when the delivery fails before its first write commits, so a retry still lands', async () => {
      const row: InstanceRow = { status: 'PAUSED', currentStepId: 'wait_approval' }
      const instance: any = { ...mockInstance, context: { orderId: 'order-123' } }
      mockFindOneWithDecryption.mockImplementation((async (_em: unknown, entity: unknown) => {
        if (entity === WorkflowInstance) return instance
        if (entity === WorkflowDefinition) return { ...mockDefinition }
        if (entity === StepInstance) return { ...mockStepInstance }
        return null
      }) as any)
      mockEm.nativeUpdate.mockImplementation(async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
        if (row.status !== where.status || row.currentStepId !== where.currentStepId) return 0
        row.status = data.status as string
        instance.status = row.status
        return 1
      })
      mockLogWorkflowEvent.mockRejectedValueOnce(new Error('flush failed'))

      await expect(deliver()).rejects.toThrow('flush failed')

      expect(row.status).toBe('PAUSED')
      expect(mockEm.nativeUpdate).toHaveBeenLastCalledWith(
        WorkflowInstance,
        expect.objectContaining({ id: instanceId, status: 'RUNNING', currentStepId: 'wait_approval' }),
        expect.objectContaining({ status: 'PAUSED' }),
      )
      expect(instance.status).toBe('PAUSED')
      expect(instance.context).toEqual({ orderId: 'order-123' })
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()

      await expect(deliver()).resolves.toBeUndefined()
      expect(row.status).toBe('RUNNING')
      expect(mockLogWorkflowEvent).toHaveBeenCalledTimes(2)
      expect(mockExecuteTransition).toHaveBeenCalledTimes(1)
    })

    it('reports a failed claim release through the telemetry runtime and still rethrows the delivery error', async () => {
      const mockReportError = jest.fn()
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      mockFindOneWithDecryption.mockImplementation((async (_em: unknown, entity: unknown) => {
        if (entity === WorkflowInstance) return { ...mockInstance, context: { ...mockInstance.context } }
        if (entity === WorkflowDefinition) return { ...mockDefinition }
        if (entity === StepInstance) return { ...mockStepInstance }
        return null
      }) as any)
      const releaseError = new Error('connection reset')
      mockEm.nativeUpdate.mockResolvedValueOnce(1).mockRejectedValueOnce(releaseError)
      mockLogWorkflowEvent.mockRejectedValueOnce(new Error('flush failed'))

      try {
        await expect(deliver()).rejects.toThrow('flush failed')
      } finally {
        ;(getTelemetryRuntime as jest.Mock).mockReset()
      }

      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(2)
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(releaseError, {
        module: 'workflows',
        code: 'workflows.signal_claim_release_failed',
        attributes: { instanceId, stepId: 'wait_approval' },
      })
    })

    it('rethrows the original delivery error when reporting the failed release also throws', async () => {
      const mockReportError = jest.fn(() => {
        throw new Error('telemetry exporter down')
      })
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      mockFindOneWithDecryption.mockImplementation((async (_em: unknown, entity: unknown) => {
        if (entity === WorkflowInstance) return { ...mockInstance, context: { ...mockInstance.context } }
        if (entity === WorkflowDefinition) return { ...mockDefinition }
        if (entity === StepInstance) return { ...mockStepInstance }
        return null
      }) as any)
      mockEm.nativeUpdate.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('connection reset'))
      mockLogWorkflowEvent.mockRejectedValueOnce(new Error('flush failed'))

      try {
        await expect(deliver()).rejects.toThrow('flush failed')
      } finally {
        ;(getTelemetryRuntime as jest.Mock).mockReset()
      }

      expect(mockReportError).toHaveBeenCalledTimes(1)
    })
  })

  describe('Same-step loop (#7185 wait occurrence)', () => {
    type VersionedRow = { status: string; currentStepId: string; waitVersion: number }
    const parkedVersion = 7

    const loopDefinition = {
      ...mockDefinition,
      definition: {
        steps: [
          { stepId: 'start', stepType: 'START' },
          { stepId: 'wait_approval', stepType: 'WAIT_FOR_SIGNAL', signalConfig: { signalName: 'approval_granted' } },
          { stepId: 'process', stepType: 'AUTOMATED' },
          { stepId: 'end', stepType: 'END' },
        ],
        transitions: [
          { transitionId: 't1', fromStepId: 'start', toStepId: 'wait_approval', trigger: 'auto' },
          { transitionId: 't2', fromStepId: 'wait_approval', toStepId: 'process', trigger: 'auto' },
          { transitionId: 't3', fromStepId: 'process', toStepId: 'wait_approval', trigger: 'auto' },
        ],
      },
    }

    afterEach(() => {
      mockFindOneWithDecryption.mockReset()
      mockFindWithDecryption.mockReset()
      mockEm.nativeUpdate.mockReset()
      mockExecuteWorkflow.mockReset()
      mockExecuteTransition.mockReset()
      mockFindValidTransitions.mockReset()
    })

    const deliver = () =>
      sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload: { approved: true },
        userId,
        tenantId,
        organizationId,
      })

    function matchesClaim(row: VersionedRow, where: Record<string, any>): boolean {
      return row.status === where.status && row.currentStepId === where.currentStepId && row.waitVersion === where.waitVersion
    }

    function wireLoopingRow(row: VersionedRow, onReparked: () => void) {
      mockFindOneWithDecryption.mockImplementation((async (_em: unknown, entity: unknown) => {
        if (entity === WorkflowInstance) {
          return { ...mockInstance, status: row.status, currentStepId: row.currentStepId, waitVersion: row.waitVersion, context: {} }
        }
        if (entity === WorkflowDefinition) return { ...loopDefinition }
        if (entity === StepInstance) return { ...mockStepInstance }
        return null
      }) as any)
      mockFindValidTransitions.mockResolvedValue([
        { transition: { transitionId: 't2', fromStepId: 'wait_approval', toStepId: 'process', trigger: 'auto' }, isValid: true },
      ])
      mockExecuteTransition.mockImplementation(async () => {
        row.currentStepId = 'process'
        return { success: true }
      })
      mockExecuteWorkflow.mockImplementation(async () => {
        row.currentStepId = 'wait_approval'
        row.status = 'PAUSED'
        row.waitVersion += 1
        onReparked()
        return {}
      })
    }

    it('refuses a delayed duplicate once the winner has looped back and parked on the same step again', async () => {
      const row: VersionedRow = { status: 'PAUSED', currentStepId: 'wait_approval', waitVersion: parkedVersion }
      let markReparked: () => void = () => {}
      const reparked = new Promise<void>((resolve) => { markReparked = resolve })
      wireLoopingRow(row, () => markReparked())

      let reads = 0
      let releaseReads: () => void = () => {}
      const bothRead = new Promise<void>((resolve) => { releaseReads = resolve })
      const readInstance = mockFindOneWithDecryption.getMockImplementation()!
      mockFindOneWithDecryption.mockImplementation((async (...args: Parameters<typeof readInstance>) => {
        const result = await readInstance(...args)
        if (args[1] === WorkflowInstance) {
          reads += 1
          if (reads >= 2) releaseReads()
          await bothRead
        }
        return result
      }) as any)

      let claims = 0
      mockEm.nativeUpdate.mockImplementation(async (_entity: unknown, where: Record<string, any>, data: Record<string, any>) => {
        claims += 1
        if (claims > 1) await reparked
        if (!matchesClaim(row, where)) return 0
        row.status = data.status
        row.waitVersion += 1
        return 1
      })

      const results = await Promise.allSettled([deliver(), deliver()])

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason).toBeInstanceOf(SignalError)
      expect(rejected[0].reason.code).toBe('WORKFLOW_NOT_PAUSED')
      expect(mockExecuteTransition).toHaveBeenCalledTimes(1)
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1)
      expect(mockLogWorkflowEvent).toHaveBeenCalledTimes(1)
      expect(row.status).toBe('PAUSED')
      expect(row.currentStepId).toBe('wait_approval')

      const [, claimWhere, claimData] = mockEm.nativeUpdate.mock.calls[0]
      expect(claimWhere.waitVersion).toBe(parkedVersion)
      expect(isRaw(claimData.waitVersion)).toBe(true)
      expect(String((claimData.waitVersion as { sql: string }).sql)).toBe('wait_version + 1')
    })

    it('fan-out refuses an instance that looped back to the listed wait before its delivery', async () => {
      const row: VersionedRow = { status: 'PAUSED', currentStepId: 'wait_approval', waitVersion: parkedVersion }
      wireLoopingRow(row, () => {})
      mockFindWithDecryption.mockImplementationOnce((async () => {
        const listed = [{ ...mockInstance, correlationKey: 'loop', status: row.status, currentStepId: row.currentStepId, waitVersion: row.waitVersion }]
        await sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'approval_granted',
          userId,
          tenantId,
          organizationId,
        })
        return listed
      }) as any)
      mockEm.nativeUpdate.mockImplementation(async (_entity: unknown, where: Record<string, any>, data: Record<string, any>) => {
        if (!matchesClaim(row, where)) return 0
        row.status = data.status
        row.waitVersion += 1
        return 1
      })

      const result = await sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
        correlationKey: 'loop',
        signalName: 'approval_granted',
        userId,
        tenantId,
        organizationId,
      })

      expect(result).toEqual({
        count: 0,
        failures: [{ instanceId, code: 'WORKFLOW_NOT_PAUSED', message: 'Workflow is not paused' }],
      })
      expect(mockExecuteTransition).toHaveBeenCalledTimes(1)
      expect(row).toMatchObject({ status: 'PAUSED', currentStepId: 'wait_approval' })
    })
  })

  describe('Signal by Correlation Key', () => {
    it('bounds HTTP fan-out before delivering to the first match', async () => {
      mockFindWithDecryption.mockResolvedValueOnce(Array.from({ length: 101 }, () => mockInstance) as never)
      await expect(sendSignalByCorrelationKey(mockEm, mockContainer, {
        correlationKey: 'batch-001', signalName: 'approval_granted', origin: 'external', userId, tenantId, organizationId,
      })).rejects.toMatchObject({ status: 422, body: { code: 'WORKFLOW_SIGNAL_FANOUT_LIMIT' } })
      expect(mockFindWithDecryption).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), expect.objectContaining({ deletedAt: null, tenantId, organizationId }),
        { limit: 101 }, { tenantId, organizationId },
      )
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    it('should send signal to multiple workflows with same correlation key', async () => {
      const baseExtras = {
        version: 1,
        workflowId: 'signal_workflow',
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      const instance1 = { ...mockInstance, id: 'instance-1', correlationKey: 'batch-001', ...baseExtras }
      const instance2 = { ...mockInstance, id: 'instance-2', correlationKey: 'batch-001', ...baseExtras }
      const instance3 = { ...mockInstance, id: 'instance-3', correlationKey: 'batch-001', ...baseExtras }

      mockFindWithDecryption.mockResolvedValueOnce([instance1, instance2, instance3] as any)

      // Each sendSignal invocation does 3 findOneWithDecryption calls (instance, definition, step instance)
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance1 as any)
        .mockResolvedValueOnce(mockDefinition as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-1' } as any)
        .mockResolvedValueOnce(instance2 as any)
        .mockResolvedValueOnce(mockDefinition as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-2' } as any)
        .mockResolvedValueOnce(instance3 as any)
        .mockResolvedValueOnce(mockDefinition as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-3' } as any)

      const count = await sendSignalByCorrelationKey(mockEm, mockContainer, {
        correlationKey: 'batch-001',
        signalName: 'approval_granted',
        payload: { batchApproved: true },
        userId,
        tenantId,
        organizationId,
      })

      expect(count).toBe(3)

      // Verify all instances processed
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(3)
      expect(mockLogWorkflowEvent).toHaveBeenCalledTimes(3)
    })

    it('should return 0 when no workflows match correlation key', async () => {
      mockFindWithDecryption.mockResolvedValueOnce([])

      const count = await sendSignalByCorrelationKey(mockEm, mockContainer, {
        correlationKey: 'non-existent',
        signalName: 'test',
        userId,
        tenantId,
        organizationId,
      })

      expect(count).toBe(0)
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    it('should continue processing other instances if one fails', async () => {
      const baseExtras = {
        version: 1,
        workflowId: 'signal_workflow',
        startedAt: new Date(),
        retryCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      const instance1 = { ...mockInstance, id: 'instance-1', correlationKey: 'batch-002', ...baseExtras }
      const instance2 = { ...mockInstance, id: 'instance-2', correlationKey: 'batch-002', ...baseExtras }

      mockFindWithDecryption.mockResolvedValueOnce([instance1, instance2] as any)

      mockFindOneWithDecryption
        // Instance 1 fails (not paused)
        .mockResolvedValueOnce({ ...instance1, status: 'RUNNING' } as any)
        // Instance 2 succeeds
        .mockResolvedValueOnce(instance2 as any)
        .mockResolvedValueOnce(mockDefinition as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-2' } as any)

      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      const count = await sendSignalByCorrelationKey(mockEm, mockContainer, {
        correlationKey: 'batch-002',
        signalName: 'approval_granted',
        userId,
        tenantId,
        organizationId,
      })

      consoleErrorSpy.mockRestore()

      // Only 1 succeeded
      expect(count).toBe(1)
    })

    it('reports which instances failed alongside the success count', async () => {
      const instance1 = { ...mockInstance, id: 'instance-1', correlationKey: 'batch-003' }
      const instance2 = { ...mockInstance, id: 'instance-2', correlationKey: 'batch-003' }
      const instance3 = { ...mockInstance, id: 'instance-3', correlationKey: 'batch-003' }

      mockFindWithDecryption.mockResolvedValueOnce([instance1, instance2, instance3] as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...instance1 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...instance2 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-2' } as any)
        .mockResolvedValueOnce({ ...instance3 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-3' } as any)
      // instance-1 loses its claim to a concurrent delivery
      mockEm.nativeUpdate.mockResolvedValueOnce(0)
      // instance-3 fails for an internal reason after it was claimed
      mockExecuteTransition
        .mockResolvedValueOnce({ success: true })
        .mockRejectedValueOnce(new Error('connection reset by peer'))

      const result = await sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
        correlationKey: 'batch-003',
        signalName: 'approval_granted',
        userId,
        tenantId,
        organizationId,
      })

      expect(result.count).toBe(1)
      expect(result.failures).toEqual([
        { instanceId: 'instance-1', code: 'WORKFLOW_NOT_PAUSED', message: 'Workflow is not paused' },
        { instanceId: 'instance-3', code: 'SIGNAL_DELIVERY_FAILED', message: 'Failed to deliver signal' },
      ])
    })

    it('reports an unexpected fan-out failure through the telemetry runtime and keeps delivering', async () => {
      const mockReportError = jest.fn()
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      const instance1 = { ...mockInstance, id: 'instance-1', correlationKey: 'batch-004' }
      const instance2 = { ...mockInstance, id: 'instance-2', correlationKey: 'batch-004' }
      const instance3 = { ...mockInstance, id: 'instance-3', correlationKey: 'batch-004' }

      mockFindWithDecryption.mockResolvedValueOnce([instance1, instance2, instance3] as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...instance1 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-1' } as any)
        .mockResolvedValueOnce({ ...instance2 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...instance3 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-3' } as any)
      const flushError = new Error('deadlock detected')
      mockExitStep.mockRejectedValueOnce(flushError)
      // instance-2 loses its claim: an expected refusal, not a fault
      mockEm.nativeUpdate.mockResolvedValueOnce(1).mockResolvedValueOnce(0)

      let result: Awaited<ReturnType<typeof sendSignalByCorrelationKeyWithResults>>
      try {
        result = await sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
          correlationKey: 'batch-004',
          signalName: 'approval_granted',
          userId,
          tenantId,
          organizationId,
        })
      } finally {
        ;(getTelemetryRuntime as jest.Mock).mockReset()
      }

      expect(result.count).toBe(1)
      expect(result.failures).toEqual([
        { instanceId: 'instance-1', code: 'SIGNAL_DELIVERY_FAILED', message: 'Failed to deliver signal' },
        { instanceId: 'instance-2', code: 'WORKFLOW_NOT_PAUSED', message: 'Workflow is not paused' },
      ])
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(flushError, {
        module: 'workflows',
        code: 'workflows.signal_fanout_delivery_failed',
        attributes: { instanceId: 'instance-1', stepId: 'wait_approval', signalName: 'approval_granted' },
      })
    })

    it('keeps delivering with the original failure result when the telemetry runtime throws', async () => {
      const mockReportError = jest.fn(() => {
        throw new Error('telemetry exporter down')
      })
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      const instance1 = { ...mockInstance, id: 'instance-1', correlationKey: 'batch-006' }
      const instance2 = { ...mockInstance, id: 'instance-2', correlationKey: 'batch-006' }

      mockFindWithDecryption.mockResolvedValueOnce([instance1, instance2] as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...instance1 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-1' } as any)
        .mockResolvedValueOnce({ ...instance2 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-2' } as any)
      mockExitStep.mockRejectedValueOnce(new Error('deadlock detected'))

      let result: Awaited<ReturnType<typeof sendSignalByCorrelationKeyWithResults>>
      try {
        result = await sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
          correlationKey: 'batch-006',
          signalName: 'approval_granted',
          userId,
          tenantId,
          organizationId,
        })
      } finally {
        ;(getTelemetryRuntime as jest.Mock).mockReset()
      }

      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(result.count).toBe(1)
      expect(result.failures).toEqual([
        { instanceId: 'instance-1', code: 'SIGNAL_DELIVERY_FAILED', message: 'Failed to deliver signal' },
      ])
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1)
    })

    it('reports a SignalError fault such as TRANSITION_FAILED but returns its caller-safe message', async () => {
      const mockReportError = jest.fn()
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      const instance1 = { ...mockInstance, id: 'instance-1', correlationKey: 'batch-005' }
      mockFindWithDecryption.mockResolvedValueOnce([instance1] as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...instance1 } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance, workflowInstanceId: 'instance-1' } as any)
      mockExecuteTransition.mockResolvedValueOnce({ success: false, error: 'guard rejected' })

      let result: Awaited<ReturnType<typeof sendSignalByCorrelationKeyWithResults>>
      try {
        result = await sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
          correlationKey: 'batch-005',
          signalName: 'approval_granted',
          userId,
          tenantId,
          organizationId,
        })
      } finally {
        ;(getTelemetryRuntime as jest.Mock).mockReset()
      }

      expect(result.failures).toEqual([
        { instanceId: 'instance-1', code: 'TRANSITION_FAILED', message: 'Transition failed after signal' },
      ])
      expect(mockReportError).toHaveBeenCalledWith(expect.any(SignalError), {
        module: 'workflows',
        code: 'workflows.signal_fanout_delivery_failed',
        attributes: {
          instanceId: 'instance-1',
          stepId: 'wait_approval',
          signalName: 'approval_granted',
          signalErrorCode: 'TRANSITION_FAILED',
        },
      })
    })
  })

  describe('Multi-tenant Isolation', () => {
    it('should enforce tenant scope in instance lookup', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce(null) // Not found due to tenant mismatch

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'test',
          userId,
          tenantId: 'different-tenant',
          organizationId,
        })
      ).rejects.toThrow('not found')

      // Verify findOneWithDecryption was called with tenant filter + scope
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        expect.anything(),
        expect.objectContaining({
          id: instanceId,
          tenantId: 'different-tenant',
          organizationId,
        }),
        undefined,
        expect.objectContaining({ tenantId: 'different-tenant', organizationId }),
      )
    })

    it('should enforce tenant scope when loading definition', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any) // instance
        .mockResolvedValueOnce(null) // definition not found

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'test',
          userId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('definition not found')

      // Second call (definition) with tenant scope including pinned soft-deleted versions
      expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
        2,
        mockEm,
        expect.anything(),
        expect.objectContaining({
          id: definitionId,
          tenantId,
          organizationId,
        }),
        undefined,
        expect.objectContaining({ tenantId, organizationId }),
      )
    })

    it('should enforce tenant scope in correlation key lookup', async () => {
      mockFindWithDecryption.mockResolvedValueOnce([])

      const count = await sendSignalByCorrelationKey(mockEm, mockContainer, {
        correlationKey: 'test-key',
        signalName: 'test',
        userId,
        tenantId: 'tenant-a',
        organizationId: 'org-a',
      })

      expect(count).toBe(0)

      // Verify findWithDecryption was called with tenant filter
      expect(mockFindWithDecryption).toHaveBeenCalledWith(
        mockEm,
        expect.anything(),
        expect.objectContaining({
          correlationKey: 'test-key',
          status: { $in: ['PAUSED', 'FORKED'] },
          tenantId: 'tenant-a',
          organizationId: 'org-a',
        }),
        undefined,
        expect.objectContaining({ tenantId: 'tenant-a', organizationId: 'org-a' }),
      )
    })
  })

  describe('Transition Execution', () => {
    it('targets the branch named by a human proposal disposition when siblings share a signal', async () => {
      const steps = ['first', 'second'].map(stepId => ({
        stepId, stepType: 'AUTOMATED', activities: [{ activityType: 'INVOKE_AGENT' }],
      }))
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance, status: 'FORKED' } as WorkflowInstance)
        .mockResolvedValueOnce({ ...mockDefinition, definition: { steps, transitions: [] } } as never)
      mockEm.find.mockResolvedValueOnce(steps.map(step => ({ currentStepId: step.stepId, id: 'branch-' + step.stepId })))
      mockEm.findOne.mockResolvedValueOnce({ ...mockStepInstance, stepId: 'second' })
      mockEm.transactional = jest.fn(<T,>(work: (manager: unknown) => Promise<T>) => work(mockEm))
      jest.mocked(resumeBranch).mockResolvedValueOnce(true)
      await sendSignal(mockEm, mockContainer, {
        instanceId, tenantId, organizationId, userId,
        signalName: 'agent_orchestrator.proposal.ready',
        payload: { stepId: 'second', disposition: 'approved', proposalId: 'decision' },
      })
      expect(resumeBranch).toHaveBeenCalledWith(mockEm, expect.objectContaining({
        branchInstanceId: 'branch-second',
        contextMerge: expect.objectContaining({
          __agentOutcome: expect.objectContaining({ stepId: 'second', outcome: 'approved' }),
        }),
      }))
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1)
    })

    it('hands a fork opened by an agent completion signal back to the executor', async () => {
      const agentInstance = { ...mockInstance, currentStepId: 'agent' }
      const forkTransition = { transitionId: 'agent-to-fork', fromStepId: 'agent', toStepId: 'fork', trigger: 'auto' }
      const agentDefinition = {
        ...mockDefinition,
        definition: {
          steps: [
            { stepId: 'agent', stepType: 'AUTOMATED', activities: [{ activityType: 'INVOKE_AGENT' }] },
            { stepId: 'fork', stepType: 'PARALLEL_FORK' },
          ],
          transitions: [forkTransition],
        },
      }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(agentInstance as never)
        .mockResolvedValueOnce(agentDefinition as never)
        .mockResolvedValueOnce({ ...mockStepInstance, stepId: 'agent' } as never)
      mockFindValidTransitions.mockResolvedValueOnce([{ transition: forkTransition, isValid: true }])
      mockExecuteTransition.mockImplementationOnce(async () => {
        agentInstance.status = 'FORKED'
        agentInstance.currentStepId = 'fork'
        return { success: true, paused: false }
      })

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'agent_orchestrator.proposal.ready',
        userId,
        tenantId,
        organizationId,
      })

      expect(mockExecuteWorkflow).toHaveBeenCalledWith(mockEm, mockContainer, instanceId, { userId })
      expect(agentInstance.status).toBe('FORKED')
    })

    it('completes the instance when a resumed agent outcome is unhandled', async () => {
      const agentInstance = { ...mockInstance, currentStepId: 'agent' }
      const agentDefinition = {
        ...mockDefinition,
        definition: {
          steps: [
            {
              stepId: 'agent',
              stepType: 'AUTOMATED',
              activities: [{ activityType: 'INVOKE_AGENT' }],
            },
          ],
          transitions: [],
        },
      }
      const agentStepInstance = { ...mockStepInstance, stepId: 'agent' }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(agentInstance as any)
        .mockResolvedValueOnce(agentDefinition as any)
        .mockResolvedValueOnce(agentStepInstance as any)
      ;(dispatchAgentOutcomeForCurrentStep as jest.Mock).mockResolvedValueOnce({
        kind: 'failed',
        error: 'unwired agent outcome',
      })

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'agent_orchestrator.proposal.ready',
        agentOutcome: 'rejected',
        tenantId,
        organizationId,
      })

      expect(mockCompleteWorkflow).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        instanceId,
        'FAILED',
        { error: 'unwired agent outcome' },
      )
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    it('should find and execute valid transitions after signal', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        userId,
        tenantId,
        organizationId,
      })

      // Verify transitions were evaluated
      expect(mockFindValidTransitions).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ id: instanceId }),
        'wait_approval',
        expect.objectContaining({
          workflowContext: expect.any(Object),
          userId,
        })
      )

      // Verify transition was executed
      expect(mockExecuteTransition).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        expect.objectContaining({ id: instanceId }),
        'wait_approval',
        'process',
        expect.any(Object),
      )
    })

    it('should handle case with no automatic transitions', async () => {
      const definitionNoTransitions = {
        ...mockDefinition,
        definition: {
          ...mockDefinition.definition,
          transitions: [], // No transitions
        },
      }

      const testInstance = { ...mockInstance }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(testInstance as any)
        .mockResolvedValueOnce(definitionNoTransitions as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        userId,
        tenantId,
        organizationId,
      })

      expect(testInstance.status).toBe('PAUSED')
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    it('should handle case with no valid transitions', async () => {
      const testInstance = { ...mockInstance }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(testInstance as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      mockFindValidTransitions.mockResolvedValueOnce([
        { transition: null, isValid: false }, // No valid transitions
      ])

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        userId,
        tenantId,
        organizationId,
      })

      expect(testInstance.status).toBe('PAUSED')
      expect(mockExecuteTransition).not.toHaveBeenCalled()
    })
  })

  describe('Event Logging', () => {
    it('should log SIGNAL_RECEIVED event with full details', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      const payload = { approved: true, approver: 'Alice', timestamp: '2024-01-01T10:00:00Z' }

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload,
        userId,
        tenantId,
        organizationId,
      })

      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          workflowInstanceId: instanceId,
          eventType: 'SIGNAL_RECEIVED',
          eventData: expect.objectContaining({
            signalName: 'approval_granted',
            payload,
          }),
          userId,
          tenantId,
          organizationId,
        })
      )
    })
  })
  describe('External signal origin (#10609)', () => {
    const agentDefinition = (signalConfig?: { signalName: string }) => ({
      ...mockDefinition,
      definition: {
        steps: [
          {
            stepId: 'agent',
            stepType: 'WAIT_FOR_SIGNAL',
            ...(signalConfig ? { signalConfig } : {}),
            activities: [{ activityType: 'INVOKE_AGENT' }],
          },
          { stepId: 'end', stepType: 'END' },
        ],
        transitions: [{ transitionId: 't1', fromStepId: 'agent', toStepId: 'end', trigger: 'auto' }],
      },
    })

    it.each([
      ['agent_orchestrator.proposal.ready'],
      ['workflows.sub_workflow.completed'],
    ])('refuses the engine-internal signal name %s before reading anything', async (signalName) => {
      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName,
          payload: { disposition: 'approved' },
          origin: 'external',
          tenantId,
          organizationId,
        }),
      ).rejects.toMatchObject({ code: 'RESERVED_SIGNAL_NAME' })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    })

    it.each([
      ['__agentOutcome', { stepId: 'wait_approval', outcome: 'approved' }],
      ['__guardrailBlock', { phase: 'input' }],
      ['__result', { ok: true }],
      ['__park', { signalName: 'approval_granted' }],
      ['__error', { message: 'forged' }],
      ['_pendingAsyncActivities', []],
    ])('refuses a payload carrying the reserved key %s and leaves the run untouched', async (key, value) => {
      const error = await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload: { approved: true, [key]: value },
        origin: 'external',
        tenantId,
        organizationId,
      }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(SignalError)
      expect(error).toMatchObject({ code: 'RESERVED_SIGNAL_PAYLOAD_KEY', details: { reservedKeys: [key] } })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
    })

    it('refuses an external signal to an INVOKE_AGENT step even under a custom signal name', async () => {
      const agentInstance = { ...mockInstance, currentStepId: 'agent', context: {} }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(agentInstance as any)
        .mockResolvedValueOnce(agentDefinition({ signalName: 'custom.review' }) as any)

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'custom.review',
          payload: { disposition: 'approved' },
          origin: 'external',
          tenantId,
          organizationId,
        }),
      ).rejects.toMatchObject({ code: 'RESERVED_SIGNAL_TARGET' })
      expect(agentInstance.context).toEqual({})
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(dispatchAgentOutcomeForCurrentStep).not.toHaveBeenCalled()
    })

    it('refuses an external signal to a parked SUB_WORKFLOW step', async () => {
      const parentInstance = { ...mockInstance, currentStepId: 'child', context: {} }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(parentInstance as any)
        .mockResolvedValueOnce({
          ...mockDefinition,
          definition: {
            steps: [
              { stepId: 'child', stepType: 'SUB_WORKFLOW', signalConfig: { signalName: 'child.done' } },
              { stepId: 'end', stepType: 'END' },
            ],
            transitions: [],
          },
        } as any)

      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'child.done',
          origin: 'external',
          tenantId,
          organizationId,
        }),
      ).rejects.toMatchObject({ code: 'RESERVED_SIGNAL_TARGET' })
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    })

    it('refuses engine-owned outcome options from an external sender', async () => {
      await expect(
        sendSignal(mockEm, mockContainer, {
          instanceId,
          signalName: 'approval_granted',
          agentOutcome: 'approved',
          origin: 'external',
          tenantId,
          organizationId,
        }),
      ).rejects.toMatchObject({ code: 'RESERVED_SIGNAL_TARGET' })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    })

    it('still delivers an ordinary external signal and merges its payload', async () => {
      const testInstance = { ...mockInstance, context: { orderId: 'order-123' } }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(testInstance as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload: { approved: true, disposition: 'approved' },
        origin: 'external',
        userId,
        tenantId,
        organizationId,
      })

      expect(testInstance.context).toMatchObject({ orderId: 'order-123', approved: true, disposition: 'approved' })
      expect(testInstance.context).not.toHaveProperty('__agentOutcome')
      expect(mockExecuteTransition).toHaveBeenCalled()
    })

    it('keeps the engine sender trusted: proposal.ready still records the agent outcome', async () => {
      const agentInstance = { ...mockInstance, currentStepId: 'agent', context: {} as Record<string, unknown> }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(agentInstance as any)
        .mockResolvedValueOnce(agentDefinition() as any)
        .mockResolvedValueOnce({ ...mockStepInstance, stepId: 'agent' } as any)

      await sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'agent_orchestrator.proposal.ready',
        payload: { disposition: 'rejected', proposalId: 'proposal-1' },
        tenantId,
        organizationId,
      })

      expect(agentInstance.context).toHaveProperty('__agentOutcome')
    })

    it('refuses a reserved key on the correlation fan-out before touching any instance', async () => {
      await expect(
        sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
          correlationKey: 'batch-001',
          signalName: 'approval_granted',
          payload: { __agentOutcome: { outcome: 'approved' } },
          origin: 'external',
          tenantId,
          organizationId,
        }),
      ).rejects.toMatchObject({ code: 'RESERVED_SIGNAL_PAYLOAD_KEY' })
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('reports an engine-owned wait as a per-instance refusal on the correlation fan-out', async () => {
      const agentInstance = { ...mockInstance, id: 'instance-agent', currentStepId: 'agent', correlationKey: 'batch-002' }
      mockFindWithDecryption.mockResolvedValueOnce([agentInstance] as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...agentInstance } as any)
        .mockResolvedValueOnce(agentDefinition({ signalName: 'custom.review' }) as any)

      const result = await sendSignalByCorrelationKeyWithResults(mockEm, mockContainer, {
        correlationKey: 'batch-002',
        signalName: 'custom.review',
        payload: { disposition: 'approved' },
        origin: 'external',
        tenantId,
        organizationId,
      })

      expect(result.count).toBe(0)
      expect(result.failures).toEqual([
        expect.objectContaining({ instanceId: 'instance-agent', code: 'RESERVED_SIGNAL_TARGET' }),
      ])
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    })
  })
  describe('workflows.instance.resumed bus emission (#7186)', () => {
    let busEmit: jest.Mock

    beforeEach(() => {
      busEmit = jest.fn(async () => {})
      setGlobalEventBus({ emit: busEmit as never })
    })

    afterAll(() => {
      setGlobalEventBus({ emit: async () => {} })
    })

    const resumedCalls = () => busEmit.mock.calls.filter((call) => call[0] === 'workflows.instance.resumed')

    const deliver = () =>
      sendSignal(mockEm, mockContainer, {
        instanceId,
        signalName: 'approval_granted',
        payload: { approved: true },
        userId,
        tenantId,
        organizationId,
      })

    it('emits resumed exactly once with an identity-only payload when the claim wins', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
        .mockResolvedValueOnce({ ...mockStepInstance } as any)

      await deliver()

      expect(resumedCalls()).toHaveLength(1)
      expect(resumedCalls()[0][1]).toEqual({
        id: instanceId,
        tenantId,
        organizationId,
        workflowId: 'signal_workflow',
        version: 1,
        status: 'RUNNING',
        stepId: 'wait_approval',
      })
      expect(busEmit.mock.calls.filter((call) => call[0] === 'workflows.instance.paused')).toHaveLength(0)
    })

    it('emits nothing when a concurrent delivery already won the claim', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
      mockEm.nativeUpdate.mockResolvedValueOnce(0)

      await expect(deliver()).rejects.toMatchObject({ code: 'WORKFLOW_NOT_PAUSED' })

      expect(resumedCalls()).toHaveLength(0)
    })

    it('emits nothing when the claimed delivery is handed back after a failure', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ ...mockInstance } as any)
        .mockResolvedValueOnce({ ...mockDefinition } as any)
      mockLogWorkflowEvent.mockRejectedValueOnce(new Error('audit write failed'))

      await expect(deliver()).rejects.toThrow('audit write failed')

      expect(resumedCalls()).toHaveLength(0)
    })
  })
})
