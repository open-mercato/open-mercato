/**
 * Timers Feature Tests - WAIT_FOR_TIMER step type
 *
 * Tests for:
 *  - handleWaitForTimerStep (via executeStep): immediate fire, PAUSED + enqueue, validation
 *  - fireTimer: happy path, rejects if not PAUSED, rejects if wrong step type
 */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

import { describe, test, expect, jest, beforeEach, afterAll } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import * as stepHandler from '../step-handler'
import { fireTimer, TimerError } from '../timer-handler'
import { enqueueTimerJob } from '../activity-executor'
import type {
  WorkflowDefinition,
  WorkflowInstance,
  StepInstance,
} from '../../data/entities'

jest.mock('../activity-executor', () => {
  const actual = jest.requireActual('../activity-executor') as Record<string, unknown>
  return {
    ...actual,
    enqueueTimerJob: jest.fn(),
  }
})

const mockEnqueueTimerJob = enqueueTimerJob as jest.MockedFunction<typeof enqueueTimerJob>
const mockFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

describe('WAIT_FOR_TIMER step', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const organizationId = '00000000-0000-4000-8000-000000000002'
  const definitionId = '00000000-0000-4000-8000-000000000003'
  const instanceId = '00000000-0000-4000-8000-000000000004'

  const makeDefinition = (stepConfig: any): Partial<WorkflowDefinition> => ({
    id: definitionId,
    workflowId: 'timer-workflow',
    version: 1,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'timer_step',
          stepName: 'Wait for Timer',
          stepType: 'WAIT_FOR_TIMER',
          config: stepConfig,
        },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 't1', fromStepId: 'timer_step', toStepId: 'end', trigger: 'auto' },
      ],
    },
    tenantId,
    organizationId,
  })

  const makeInstance = (overrides: Partial<WorkflowInstance> = {}): WorkflowInstance =>
    ({
      id: instanceId,
      definitionId,
      workflowId: 'timer-workflow',
      version: 1,
      status: 'RUNNING',
      currentStepId: 'timer_step',
      context: {},
      tenantId,
      organizationId,
      startedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      retryCount: 0,
      ...overrides,
    } as unknown as WorkflowInstance)

  let mockEm: jest.Mocked<EntityManager>
  let mockLogWorkflowEvent: jest.Mock
  let mockExitStep: jest.Mock
  let mockFindValidTransitions: jest.Mock
  let mockExecuteTransition: jest.Mock
  let mockExecuteWorkflow: jest.Mock
  let mockContainer: any

  beforeEach(() => {
    mockEm = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      persist: jest.fn(function persist(this: any) { return this }),
      persistAndFlush: jest.fn(),
      flush: jest.fn(),
      nativeUpdate: jest.fn(async () => 1),
      transactional: jest.fn(async (work: (trx: EntityManager) => Promise<unknown>) => work(mockEm)),
      refresh: jest.fn(),
    } as any

    jest.clearAllMocks()

    // Shared mocks reused by both executeStep (real implementation) and fireTimer (DI-resolved)
    mockLogWorkflowEvent = jest.fn().mockResolvedValue({} as any)
    mockExitStep = jest.fn().mockResolvedValue(undefined)
    mockFindValidTransitions = jest.fn().mockResolvedValue([
      { transition: { toStepId: 'end', fromStepId: 'timer_step', trigger: 'auto' }, isValid: true },
    ])
    mockExecuteTransition = jest.fn().mockResolvedValue({ success: true })
    mockExecuteWorkflow = jest.fn().mockResolvedValue({} as any)

    mockContainer = {
      resolve: jest.fn((token: string) => {
        switch (token) {
          case 'eventLogger': return { logWorkflowEvent: mockLogWorkflowEvent }
          case 'stepHandler': return { exitStep: mockExitStep }
          case 'transitionHandler': return {
            findValidTransitions: mockFindValidTransitions,
            executeTransition: mockExecuteTransition,
          }
          case 'workflowExecutor': return { executeWorkflow: mockExecuteWorkflow }
          default: throw new Error(`Unexpected DI token in test: ${token}`)
        }
      }),
    }

    mockEnqueueTimerJob.mockResolvedValue('job-xyz' as any)
  })

  describe('handleWaitForTimerStep (via executeStep)', () => {
    test('fires immediately when until is in the past', async () => {
      const definition = makeDefinition({ until: new Date(Date.now() - 60_000).toISOString() })
      const instance = makeInstance()
      mockEm.findOne.mockResolvedValue(definition as WorkflowDefinition)

      const mockStepInstance = {
        id: 'step-instance-1',
        workflowInstanceId: instanceId,
        stepId: 'timer_step',
        stepType: 'WAIT_FOR_TIMER',
        status: 'ACTIVE',
        enteredAt: new Date(),
        tenantId,
        organizationId,
      } as unknown as StepInstance
      mockEm.create.mockReturnValue(mockStepInstance)

      const result = await stepHandler.executeStep(mockEm, instance, 'timer_step', {
        workflowContext: {},
      })

      expect(result.status).toBe('COMPLETED')
      expect(result.outputData?.timerFiredImmediately).toBe(true)
      expect(result.outputData?.stepType).toBe('WAIT_FOR_TIMER')
      expect(mockEnqueueTimerJob).not.toHaveBeenCalled()
      expect(instance.status).toBe('RUNNING')
    })

    test('fires immediately when duration resolves to 0', async () => {
      const definition = makeDefinition({ duration: 'PT0S' })
      const instance = makeInstance()
      mockEm.findOne.mockResolvedValue(definition as WorkflowDefinition)

      const mockStepInstance = {
        id: 'step-instance-1',
        workflowInstanceId: instanceId,
        stepId: 'timer_step',
        stepType: 'WAIT_FOR_TIMER',
        status: 'ACTIVE',
        enteredAt: new Date(),
        tenantId,
        organizationId,
      } as unknown as StepInstance
      mockEm.create.mockReturnValue(mockStepInstance)

      const result = await stepHandler.executeStep(mockEm, instance, 'timer_step', {
        workflowContext: {},
      })

      expect(result.status).toBe('COMPLETED')
      expect(result.outputData?.timerFiredImmediately).toBe(true)
      expect(mockEnqueueTimerJob).not.toHaveBeenCalled()
    })

    test('pauses workflow and enqueues delayed timer job for future fire', async () => {
      const definition = makeDefinition({ duration: 'PT5M' })
      const instance = makeInstance()
      mockEm.findOne.mockResolvedValue(definition as WorkflowDefinition)

      const mockStepInstance = {
        id: 'step-instance-1',
        workflowInstanceId: instanceId,
        stepId: 'timer_step',
        stepType: 'WAIT_FOR_TIMER',
        status: 'ACTIVE',
        enteredAt: new Date(),
        tenantId,
        organizationId,
      } as unknown as StepInstance
      mockEm.create.mockReturnValue(mockStepInstance)

      const result = await stepHandler.executeStep(mockEm, instance, 'timer_step', {
        workflowContext: {},
        userId: 'user-1',
      })

      expect(result.status).toBe('WAITING')
      expect(result.waitReason).toBe('TIMER')
      expect(result.outputData?.jobId).toBe('job-xyz')
      expect(result.outputData?.duration).toBe('PT5M')
      expect(instance.status).toBe('PAUSED')
      expect(instance.pausedAt).toBeDefined()

      expect(mockEnqueueTimerJob).toHaveBeenCalledWith(
        expect.objectContaining({
          workflowInstanceId: instanceId,
          stepInstanceId: mockStepInstance.id,
          tenantId,
          organizationId,
          userId: 'user-1',
        })
      )

      const enqueueCallArgs = mockEnqueueTimerJob.mock.calls[0][0]
      expect(enqueueCallArgs.delayMs).toBeGreaterThan(0)
      expect(enqueueCallArgs.delayMs).toBeLessThanOrEqual(5 * 60 * 1000)
    })

    test('fails with TIMER_CONFIG_MISSING when no duration/until is provided', async () => {
      const definition = makeDefinition({})
      const instance = makeInstance()
      mockEm.findOne.mockResolvedValue(definition as WorkflowDefinition)

      const mockStepInstance = {
        id: 'step-instance-1',
        workflowInstanceId: instanceId,
        stepId: 'timer_step',
        stepType: 'WAIT_FOR_TIMER',
        status: 'ACTIVE',
        enteredAt: new Date(),
        tenantId,
        organizationId,
      } as unknown as StepInstance
      mockEm.create.mockReturnValue(mockStepInstance)

      const result = await stepHandler.executeStep(mockEm, instance, 'timer_step', {
        workflowContext: {},
      })

      expect(result.status).toBe('FAILED')
      expect(result.error).toMatch(/duration|until/i)
      expect(mockEnqueueTimerJob).not.toHaveBeenCalled()
    })

    describe('{{...}} templates in the timer config', () => {
      const enterTimerStep = async (
        stepConfig: Record<string, unknown>,
        workflowContext: Record<string, unknown>,
        interpolationMode?: 'lenient' | 'strict',
      ) => {
        const definition = makeDefinition(stepConfig)
        if (interpolationMode) {
          definition.definition = { ...definition.definition, interpolation: interpolationMode } as WorkflowDefinition['definition']
        }
        const instance = makeInstance({ context: workflowContext })
        mockEm.findOne.mockResolvedValue(definition as WorkflowDefinition)
        mockEm.create.mockReturnValue({
          id: 'step-instance-1',
          workflowInstanceId: instanceId,
          stepId: 'timer_step',
          stepType: 'WAIT_FOR_TIMER',
          status: 'ACTIVE',
          enteredAt: new Date(),
          tenantId,
          organizationId,
        } as unknown as StepInstance)
        const result = await stepHandler.executeStep(mockEm, instance, 'timer_step', { workflowContext })
        return { result, instance }
      }

      test('resolves a templated duration before scheduling the timer', async () => {
        const { result, instance } = await enterTimerStep(
          { duration: '{{context.reminderDelay}}' },
          { reminderDelay: 'PT10M' },
        )

        expect(result.status).toBe('WAITING')
        expect(result.outputData?.duration).toBe('PT10M')
        expect(instance.status).toBe('PAUSED')
        const { delayMs } = mockEnqueueTimerJob.mock.calls[0][0]
        expect(delayMs).toBeGreaterThan(9 * 60 * 1000)
        expect(delayMs).toBeLessThanOrEqual(10 * 60 * 1000)
      })

      test('resolves a templated until before scheduling the timer', async () => {
        const followUpAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
        const { result } = await enterTimerStep({ until: '{{context.followUpAt}}' }, { followUpAt })

        expect(result.status).toBe('WAITING')
        expect(result.outputData?.until).toBe(followUpAt)
        expect(mockEnqueueTimerJob).toHaveBeenCalledWith(expect.objectContaining({ fireAt: followUpAt }))
      })

      test('fires immediately when a templated until resolves to the past', async () => {
        const { result } = await enterTimerStep(
          { until: '{{context.followUpAt}}' },
          { followUpAt: new Date(Date.now() - 60_000).toISOString() },
        )

        expect(result.status).toBe('COMPLETED')
        expect(result.outputData?.timerFiredImmediately).toBe(true)
        expect(mockEnqueueTimerJob).not.toHaveBeenCalled()
      })

      test('fails with an invalid-duration error naming the template when it does not resolve', async () => {
        const { result } = await enterTimerStep({ duration: '{{context.missingDelay}}' }, {})

        expect(result.status).toBe('FAILED')
        expect(result.error).toContain('WAIT_FOR_TIMER invalid "duration"')
        expect(result.error).toContain('{{context.missingDelay}}')
        expect(mockEnqueueTimerJob).not.toHaveBeenCalled()
      })

      test('fails with an invalid-duration error when a template resolves to a non-string value', async () => {
        const { result } = await enterTimerStep({ duration: '{{context.delayMs}}' }, { delayMs: 600_000 })

        expect(result.status).toBe('FAILED')
        expect(result.error).toContain('WAIT_FOR_TIMER invalid "duration"')
        expect(mockEnqueueTimerJob).not.toHaveBeenCalled()
      })

      test('honours strict interpolation mode', async () => {
        const { result } = await enterTimerStep({ duration: '{{context.missingDelay}}' }, {}, 'strict')

        expect(result.status).toBe('FAILED')
        expect(result.error).toContain('Cannot interpolate {{context.missingDelay}}')
        expect(mockEnqueueTimerJob).not.toHaveBeenCalled()
      })
    })
  })

  describe('fireTimer', () => {
    const makePausedInstance = (): any =>
      ({
        id: instanceId,
        definitionId,
        workflowId: 'timer-workflow',
        version: 1,
        status: 'PAUSED',
        currentStepId: 'timer_step',
        context: {},
        tenantId,
        organizationId,
        startedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        retryCount: 0,
      })

    test('fires timer, exits step, and resumes workflow', async () => {
      const instance = makePausedInstance()
      const definition = makeDefinition({ duration: 'PT5M' })
      const stepInstance = {
        id: 'step-instance-1',
        workflowInstanceId: instanceId,
        stepId: 'timer_step',
        status: 'ACTIVE',
        enteredAt: new Date(),
        tenantId,
        organizationId,
      } as any

      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance)
        .mockResolvedValueOnce(definition as any)
        .mockResolvedValueOnce(stepInstance)

      await fireTimer(mockEm, mockContainer, {
        instanceId,
        stepInstanceId: stepInstance.id,
        tenantId,
        organizationId,
      })

      // TIMER_FIRED event logged
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          workflowInstanceId: instanceId,
          eventType: 'TIMER_FIRED',
          eventData: expect.objectContaining({ stepId: 'timer_step' }),
        })
      )

      expect(mockExecuteTransition).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        expect.objectContaining({ id: instanceId }),
        'timer_step',
        'end',
        expect.any(Object)
      )

      expect(mockExecuteWorkflow).toHaveBeenCalled()
    })

    test('rejects when instance is not PAUSED', async () => {
      const runningInstance = { ...makePausedInstance(), status: 'RUNNING' }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(runningInstance)
        .mockResolvedValueOnce(runningInstance)

      await expect(
        fireTimer(mockEm, mockContainer, {
          instanceId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow(TimerError)
      await expect(
        fireTimer(mockEm, mockContainer, {
          instanceId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow(/not paused/i)
    })

    test('rejects when current step is not WAIT_FOR_TIMER', async () => {
      const instance = makePausedInstance()
      const wrongStepDef = {
        id: definitionId,
        workflowId: 'timer-workflow',
        definition: {
          steps: [
            { stepId: 'timer_step', stepType: 'AUTOMATED' },
          ],
          transitions: [],
        },
      }
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance)
        .mockResolvedValueOnce(wrongStepDef as any)

      await expect(
        fireTimer(mockEm, mockContainer, {
          instanceId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow(/not waiting for timer/i)
    })

    test('rejects when instance is not found', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce(null)

      await expect(
        fireTimer(mockEm, mockContainer, {
          instanceId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow(/not found/i)
    })

    test('loads definition with tenant scope and deletedAt: null', async () => {
      const instance = makePausedInstance()
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance)
        .mockResolvedValueOnce(null) // definition not found

      await expect(
        fireTimer(mockEm, mockContainer, {
          instanceId,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow(/definition not found/i)

      expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
        2,
        mockEm,
        expect.anything(),
        expect.objectContaining({
          id: definitionId,
          tenantId,
          organizationId,
          deletedAt: null,
        }),
        undefined,
        expect.objectContaining({ tenantId, organizationId }),
      )
    })
  })

  describe('workflows.instance.resumed bus emission (#7186)', () => {
    afterAll(() => {
      setGlobalEventBus({ emit: async () => {} })
    })

    test('firing a timer emits resumed exactly once with an identity-only payload', async () => {
      const busEmit = jest.fn(async () => {})
      setGlobalEventBus({ emit: busEmit as never })
      const instance = makeInstance({ status: 'PAUSED' })
      const stepInstance = {
        id: 'step-instance-1',
        workflowInstanceId: instanceId,
        stepId: 'timer_step',
        status: 'ACTIVE',
        tenantId,
        organizationId,
      } as any
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance as any)
        .mockResolvedValueOnce(makeDefinition({ duration: 'PT5M' }) as any)
        .mockResolvedValueOnce(stepInstance)

      await fireTimer(mockEm, mockContainer, {
        instanceId,
        stepInstanceId: stepInstance.id,
        tenantId,
        organizationId,
      })

      const resumed = busEmit.mock.calls.filter((call: unknown[]) => call[0] === 'workflows.instance.resumed')
      expect(resumed).toHaveLength(1)
      expect(resumed[0][1]).toEqual({
        id: instanceId,
        tenantId,
        organizationId,
        workflowId: 'timer-workflow',
        version: 1,
        status: 'RUNNING',
        stepId: 'timer_step',
      })
    })

    test('two deliveries of one timer: only the winning resume write drives the run and publishes resumed', async () => {
      const busEmit = jest.fn(async () => {})
      setGlobalEventBus({ emit: busEmit as never })
      let row: Record<string, unknown> = { ...makeInstance({ status: 'PAUSED' }), waitVersion: 7 }
      const definition = makeDefinition({ duration: 'PT5M' })
      mockFindOneWithDecryption.mockImplementation((async (_em: unknown, entity: { name?: string }) => {
        if (entity?.name === 'WorkflowInstance') return { ...row }
        if (entity?.name === 'WorkflowDefinition') return definition
        return { id: 'step-instance-1', stepId: 'timer_step', status: 'ACTIVE' }
      }) as never)
      ;(mockEm.nativeUpdate as jest.Mock).mockImplementation((async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
        if (!Object.entries(where).every(([key, value]) => row[key] === value)) return 0
        row = { ...row, status: data.status, waitVersion: (row.waitVersion as number) + 1 }
        return 1
      }) as never)

      const fire = () => fireTimer(mockEm, mockContainer, { instanceId, stepInstanceId: 'step-instance-1', tenantId, organizationId })
      await Promise.all([fire(), fire()])

      expect(busEmit.mock.calls.filter((call: unknown[]) => call[0] === 'workflows.instance.resumed')).toHaveLength(1)
      // The losing delivery writes nothing: the claim precedes the audit row
      // and the step exit, so neither is recorded twice.
      expect(mockLogWorkflowEvent.mock.calls.filter((call: unknown[]) => (call[1] as { eventType?: string }).eventType === 'TIMER_FIRED')).toHaveLength(1)
      expect(mockExitStep).toHaveBeenCalledTimes(1)
      expect(mockExecuteTransition).toHaveBeenCalledTimes(1)
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1)
      expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        { id: instanceId, tenantId, organizationId, status: 'PAUSED', currentStepId: 'timer_step', waitVersion: 7 },
        expect.objectContaining({ status: 'RUNNING' }),
      )
    })

    test('a delivery that loses the claim records no TIMER_FIRED and exits no step', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce(makeInstance({ status: 'PAUSED' }) as any)
        .mockResolvedValueOnce(makeDefinition({ duration: 'PT5M' }) as any)
        .mockResolvedValueOnce({ id: 'step-instance-1', stepId: 'timer_step', status: 'ACTIVE' })
      ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(0 as never)

      await fireTimer(mockEm, mockContainer, { instanceId, stepInstanceId: 'step-instance-1', tenantId, organizationId })

      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    test('a failure while recording the fire rolls back the claim and publishes nothing', async () => {
      const busEmit = jest.fn(async () => {})
      setGlobalEventBus({ emit: busEmit as never })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(makeInstance({ status: 'PAUSED' }) as any)
        .mockResolvedValueOnce(makeDefinition({ duration: 'PT5M' }) as any)
        .mockResolvedValueOnce({ id: 'step-instance-1', stepId: 'timer_step', status: 'ACTIVE' })
      mockLogWorkflowEvent.mockRejectedValueOnce(new Error('audit write failed'))

      await expect(
        fireTimer(mockEm, mockContainer, { instanceId, stepInstanceId: 'step-instance-1', tenantId, organizationId }),
      ).rejects.toThrow('audit write failed')

      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: instanceId, status: 'PAUSED' }),
        expect.objectContaining({ status: 'RUNNING' }),
      )
      expect(mockEm.refresh).toHaveBeenCalled()
      expect(busEmit.mock.calls.filter((call: unknown[]) => call[0] === 'workflows.instance.resumed')).toHaveLength(0)
      expect(mockExecuteTransition).not.toHaveBeenCalled()
    })

    test('a delivery for an older timer occurrence leaves the current wait alone', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce(makeInstance({ status: 'PAUSED' }))
        .mockResolvedValueOnce(makeDefinition({ duration: 'PT5M' }))
        .mockResolvedValueOnce(null)

      await fireTimer(mockEm, mockContainer, { instanceId, stepInstanceId: 'older-timer', tenantId, organizationId })

      expect(mockFindOneWithDecryption).toHaveBeenLastCalledWith(
        mockEm,
        expect.anything(),
        expect.objectContaining({ id: 'older-timer', workflowInstanceId: instanceId, status: 'ACTIVE' }),
        undefined,
        { tenantId, organizationId },
      )
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
    })

    test('parking on a future timer emits paused exactly once', async () => {
      const busEmit = jest.fn(async () => {})
      setGlobalEventBus({ emit: busEmit as never })
      const instance = makeInstance()
      mockEm.findOne.mockResolvedValue(makeDefinition({ duration: 'PT5M' }) as WorkflowDefinition)
      mockEm.create.mockReturnValue({ id: 'step-instance-1', stepId: 'timer_step', status: 'ACTIVE' } as any)

      await stepHandler.executeStep(mockEm, instance, 'timer_step', { workflowContext: {} }, mockContainer)

      expect(instance.status).toBe('PAUSED')
      expect(busEmit.mock.calls.filter((call: unknown[]) => call[0] === 'workflows.instance.paused')).toHaveLength(1)
    })

    describe('branch-scoped timers', () => {
      const branchInstanceId = '00000000-0000-4000-8000-000000000099'

      test('claims the branch before logging TIMER_FIRED inside one transaction and resumes after commit', async () => {
        const order: string[] = []
        const parallelHandler = await import('../parallel-handler')
        const resumeSpy = jest.spyOn(parallelHandler, 'resumeBranch').mockImplementation(async () => {
          order.push('resumeBranch')
          return true
        })
        mockLogWorkflowEvent.mockImplementation(async () => {
          order.push('logWorkflowEvent')
        })
        mockExecuteWorkflow.mockImplementation(async () => {
          order.push('executeWorkflow')
        })

        try {
          await fireTimer(mockEm, mockContainer, {
            instanceId,
            stepInstanceId: 'step-instance-1',
            branchInstanceId,
            userId: 'user-1',
            tenantId,
            organizationId,
          })

          expect(order).toEqual(['resumeBranch', 'logWorkflowEvent', 'executeWorkflow'])
          expect(resumeSpy).toHaveBeenCalledWith(
            mockEm,
            expect.objectContaining({
              instanceId,
              branchInstanceId,
              tenantId,
              organizationId,
              exitStepInstanceId: 'step-instance-1',
              requireActiveExitStep: true,
              expectedStepType: 'WAIT_FOR_TIMER',
              expectedBranchStatuses: ['PAUSED'],
            }),
          )
          expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
            mockEm,
            expect.objectContaining({
              workflowInstanceId: instanceId,
              stepInstanceId: 'step-instance-1',
              branchInstanceId,
              eventType: 'TIMER_FIRED',
              eventData: expect.objectContaining({ branch: true }),
            }),
          )
        } finally {
          resumeSpy.mockRestore()
        }
      })

      test('does not log TIMER_FIRED or call executeWorkflow when resumeBranch declines', async () => {
        const parallelHandler = await import('../parallel-handler')
        const resumeSpy = jest.spyOn(parallelHandler, 'resumeBranch').mockResolvedValueOnce(false)

        try {
          await fireTimer(mockEm, mockContainer, {
            instanceId,
            stepInstanceId: 'step-instance-1',
            branchInstanceId,
            tenantId,
            organizationId,
          })

          expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
          expect(mockExecuteWorkflow).not.toHaveBeenCalled()
        } finally {
          resumeSpy.mockRestore()
        }
      })

      test('propagates audit failure from the transaction without calling executeWorkflow', async () => {
        const parallelHandler = await import('../parallel-handler')
        const resumeSpy = jest.spyOn(parallelHandler, 'resumeBranch').mockResolvedValueOnce(true)
        mockLogWorkflowEvent.mockRejectedValueOnce(new Error('branch audit failed'))

        try {
          await expect(
            fireTimer(mockEm, mockContainer, {
              instanceId,
              stepInstanceId: 'step-instance-1',
              branchInstanceId,
              tenantId,
              organizationId,
            }),
          ).rejects.toThrow('branch audit failed')

          expect(mockExecuteWorkflow).not.toHaveBeenCalled()
        } finally {
          resumeSpy.mockRestore()
        }
      })
    })
  })
})
