/**
 * WAIT_FOR_CONDITION tests
 *
 * Covers the step-entry evaluation (`handleWaitForConditionStep` via
 * `executeStep`), the polled backstop (`evaluateWaitCondition`) and the
 * event-driven wake (`wakeConditionWaiters`).
 */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../event-logger', () => ({
  logWorkflowEvent: jest.fn(),
  logWorkflowEvents: jest.fn(),
}))

jest.mock('../parallel-handler', () => ({
  resumeBranch: jest.fn(),
}))

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events') as Record<string, unknown>
  return { ...actual, emitWorkflowsEvent: jest.fn() }
})

import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { logWorkflowEvent } from '../event-logger'
import { emitWorkflowsEvent } from '../../events'
import { resumeBranch } from '../parallel-handler'
import * as stepHandler from '../step-handler'
import {
  ConditionWaitError,
  DEFAULT_MAX_CONDITION_ATTEMPTS,
  evaluateWaitCondition,
  readWaitForConditionConfig,
  resolveConditionAttemptCap,
  resolveMaxConditionAttempts,
  wakeConditionWaiters,
} from '../condition-handler'
import { enqueueConditionCheckJob } from '../activity-executor'
import type { WorkflowDefinition, WorkflowInstance, StepInstance } from '../../data/entities'

jest.mock('../activity-executor', () => {
  const actual = jest.requireActual('../activity-executor') as Record<string, unknown>
  return {
    ...actual,
    enqueueConditionCheckJob: jest.fn(),
  }
})

const mockEnqueueConditionCheckJob = enqueueConditionCheckJob as jest.MockedFunction<
  typeof enqueueConditionCheckJob
>
const mockFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockLogWorkflowEvent = logWorkflowEvent as jest.MockedFunction<typeof logWorkflowEvent>
const mockResumeBranch = resumeBranch as jest.MockedFunction<typeof resumeBranch>
const mockEmitWorkflowsEvent = emitWorkflowsEvent as jest.MockedFunction<typeof emitWorkflowsEvent>

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'
const definitionId = '00000000-0000-4000-8000-000000000003'
const instanceId = '00000000-0000-4000-8000-000000000004'
const stepInstanceId = '00000000-0000-4000-8000-000000000005'
const branchInstanceId = '00000000-0000-4000-8000-000000000006'

const paymentCapturedCondition = {
  operator: 'AND',
  rules: [{ field: 'payment.status', operator: '==', value: 'captured' }],
}

function makeDefinition(config: Record<string, unknown>): WorkflowDefinition {
  return {
    id: definitionId,
    workflowId: 'condition-workflow',
    version: 1,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'wait_for_payment',
          stepName: 'Wait for payment',
          stepType: 'WAIT_FOR_CONDITION',
          config,
        },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 't1', fromStepId: 'wait_for_payment', toStepId: 'end', trigger: 'auto' },
      ],
    },
    tenantId,
    organizationId,
  } as unknown as WorkflowDefinition
}

function makeInstance(overrides: Partial<WorkflowInstance> = {}): WorkflowInstance {
  return {
    id: instanceId,
    definitionId,
    workflowId: 'condition-workflow',
    version: 1,
    status: 'RUNNING',
    currentStepId: 'wait_for_payment',
    context: {},
    tenantId,
    organizationId,
    startedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    retryCount: 0,
    ...overrides,
  } as unknown as WorkflowInstance
}

function makeStepInstance(overrides: Partial<StepInstance> = {}): StepInstance {
  return {
    id: stepInstanceId,
    workflowInstanceId: instanceId,
    branchInstanceId: null,
    stepId: 'wait_for_payment',
    stepName: 'Wait for payment',
    stepType: 'WAIT_FOR_CONDITION',
    status: 'ACTIVE',
    enteredAt: new Date(Date.now() - 1000),
    tenantId,
    organizationId,
    ...overrides,
  } as unknown as StepInstance
}

describe('WAIT_FOR_CONDITION', () => {
  let mockEm: jest.Mocked<EntityManager>
  let mockExitStep: jest.Mock
  let mockFindValidTransitions: jest.Mock
  let mockExecuteTransition: jest.Mock
  let mockExecuteWorkflow: jest.Mock
  let mockCompleteWorkflow: jest.Mock
  let mockContainer: any
  let mockClaimSql: jest.Mock
  let mockLockSql: jest.Mock
  let mockTransactional: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()

    mockClaimSql = jest.fn().mockResolvedValue({ affectedRows: 1 } as never)
    mockLockSql = jest.fn().mockResolvedValue([] as never)
    mockTransactional = jest.fn(async (callback: any) => callback(mockEm))

    mockEm = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      persist: jest.fn(function persist(this: any) {
        return this
      }),
      persistAndFlush: jest.fn(),
      flush: jest.fn(),
      nativeUpdate: jest.fn().mockResolvedValue(1),
      execute: jest.fn((sql: string, ...rest: unknown[]) =>
        /\bfor update\b/.test(sql) ? mockLockSql(sql, ...rest) : mockClaimSql(sql, ...rest)
      ),
      transactional: mockTransactional,
    } as any

    mockExitStep = jest.fn().mockResolvedValue(undefined)
    mockFindValidTransitions = jest.fn().mockResolvedValue([
      { transition: { fromStepId: 'wait_for_payment', toStepId: 'end', trigger: 'auto' }, isValid: true },
    ])
    mockExecuteTransition = jest.fn().mockResolvedValue({ success: true })
    mockExecuteWorkflow = jest.fn().mockResolvedValue({})
    mockCompleteWorkflow = jest.fn().mockResolvedValue(undefined)

    mockContainer = {
      resolve: jest.fn((token: string) => {
        switch (token) {
          case 'eventLogger':
            return { logWorkflowEvent: mockLogWorkflowEvent }
          case 'stepHandler':
            return { exitStep: mockExitStep }
          case 'transitionHandler':
            return {
              findValidTransitions: mockFindValidTransitions,
              executeTransition: mockExecuteTransition,
            }
          case 'workflowExecutor':
            return { executeWorkflow: mockExecuteWorkflow, completeWorkflow: mockCompleteWorkflow }
          default:
            throw new Error(`Unexpected DI token in test: ${token}`)
        }
      }),
    }

    mockLogWorkflowEvent.mockResolvedValue({} as any)
    mockEnqueueConditionCheckJob.mockResolvedValue('condition-job-1' as any)
    mockResumeBranch.mockResolvedValue(true)
  })

  describe('readWaitForConditionConfig', () => {
    test('rejects a missing condition', () => {
      expect(() => readWaitForConditionConfig({ stepId: 'wait', config: { timeout: 'PT30M' } })).toThrow(
        ConditionWaitError
      )
    })

    test('rejects a missing timeout', () => {
      expect(() =>
        readWaitForConditionConfig({ stepId: 'wait', config: { condition: paymentCapturedCondition } })
      ).toThrow(/timeout/i)
    })

    test('clamps the poll interval into its supported range and under the timeout', () => {
      const belowFloor = readWaitForConditionConfig({
        config: { condition: paymentCapturedCondition, timeout: 'PT30M', pollIntervalMs: 10 },
      })
      expect(belowFloor.pollIntervalMs).toBe(5000)

      const aboveTimeout = readWaitForConditionConfig({
        config: { condition: paymentCapturedCondition, timeout: 'PT10S', pollIntervalMs: 600000 },
      })
      expect(aboveTimeout.pollIntervalMs).toBe(10000)
    })

    test('defaults onTimeout to FAIL and the poll interval to 30s', () => {
      const config = readWaitForConditionConfig({
        config: { condition: paymentCapturedCondition, timeout: 'PT30M' },
      })
      expect(config.onTimeout).toBe('FAIL')
      expect(config.pollIntervalMs).toBe(30000)
    })
  })

  describe('resolveMaxConditionAttempts', () => {
    const original = process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS

    afterEach(() => {
      if (original === undefined) delete process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
      else process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS = original
    })

    test('defaults to 1000 and honours a positive override', () => {
      delete process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
      expect(resolveMaxConditionAttempts()).toBe(DEFAULT_MAX_CONDITION_ATTEMPTS)

      process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS = '7'
      expect(resolveMaxConditionAttempts()).toBe(7)

      process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS = 'not-a-number'
      expect(resolveMaxConditionAttempts()).toBe(DEFAULT_MAX_CONDITION_ATTEMPTS)
    })
  })

  describe('resolveConditionAttemptCap', () => {
    const original = process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS

    afterEach(() => {
      if (original === undefined) delete process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
      else process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS = original
    })

    test('keeps the configured cap when the timeout needs fewer polls', () => {
      delete process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
      expect(resolveConditionAttemptCap({ timeoutMs: 30 * 60_000, pollIntervalMs: 30_000 })).toBe(
        DEFAULT_MAX_CONDITION_ATTEMPTS
      )
    })

    test('raises the cap to the polls a 90-day timeout needs', () => {
      delete process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
      const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000
      expect(resolveConditionAttemptCap({ timeoutMs: ninetyDaysMs, pollIntervalMs: 3_600_000 })).toBe(2161)
    })

    test('falls back to the configured cap for a non-positive interval', () => {
      process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS = '7'
      expect(resolveConditionAttemptCap({ timeoutMs: 60_000, pollIntervalMs: 0 })).toBe(7)
    })
  })

  describe('step entry (handleWaitForConditionStep via executeStep)', () => {
    test('completes immediately without enqueueing a job when the condition already holds', async () => {
      const definition = makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' })
      const instance = makeInstance({ context: { payment: { status: 'captured' } } } as any)
      mockEm.findOne.mockResolvedValue(definition as any)
      mockEm.create.mockReturnValue(makeStepInstance() as any)

      const result = await stepHandler.executeStep(mockEm, instance, 'wait_for_payment', {
        workflowContext: { payment: { status: 'captured' } },
      })

      expect(result.status).toBe('COMPLETED')
      expect(result.outputData?.conditionMet).toBe(true)
      expect(result.outputData?.wokenBy).toBe('immediate')
      expect(mockEnqueueConditionCheckJob).not.toHaveBeenCalled()
      expect(instance.status).toBe('RUNNING')
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ eventType: 'CONDITION_MET' })
      )
    })

    test('pauses, logs CONDITION_AWAITING and enqueues a poll job with an absolute deadline', async () => {
      const definition = makeDefinition({
        condition: paymentCapturedCondition,
        timeout: 'PT30M',
        pollIntervalMs: 60000,
      })
      const instance = makeInstance({ context: { payment: { status: 'pending' } } } as any)
      mockEm.findOne.mockResolvedValue(definition as any)
      mockEm.create.mockReturnValue(makeStepInstance() as any)

      const before = Date.now()
      const result = await stepHandler.executeStep(mockEm, instance, 'wait_for_payment', {
        workflowContext: { payment: { status: 'pending' } },
        userId: 'user-1',
      })
      const after = Date.now()

      expect(result.status).toBe('WAITING')
      expect(result.waitReason).toBe('CONDITION')
      expect(instance.status).toBe('PAUSED')

      expect(mockEnqueueConditionCheckJob).toHaveBeenCalledTimes(1)
      const enqueued = mockEnqueueConditionCheckJob.mock.calls[0][0]
      expect(enqueued.attempt).toBe(1)
      expect(enqueued.delayMs).toBe(60000)
      const deadlineMs = Date.parse(enqueued.deadlineAt)
      expect(deadlineMs).toBeGreaterThanOrEqual(before + 30 * 60 * 1000)
      expect(deadlineMs).toBeLessThanOrEqual(after + 30 * 60 * 1000)

      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          eventType: 'CONDITION_AWAITING',
          eventData: expect.objectContaining({ stepId: 'wait_for_payment', pollIntervalMs: 60000 }),
        })
      )
    })

    test('fails the step when the condition config is incomplete', async () => {
      const definition = makeDefinition({ condition: paymentCapturedCondition })
      const instance = makeInstance()
      mockEm.findOne.mockResolvedValue(definition as any)
      mockEm.create.mockReturnValue(makeStepInstance() as any)

      const result = await stepHandler.executeStep(mockEm, instance, 'wait_for_payment', {
        workflowContext: {},
      })

      expect(result.status).toBe('FAILED')
      expect(result.error).toMatch(/timeout/i)
      expect(mockEnqueueConditionCheckJob).not.toHaveBeenCalled()
    })

    test('pauses only the branch and evaluates the branch namespace overlay', async () => {
      const definition = makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' })
      const instance = makeInstance({ status: 'FORKED', context: { payment: { status: 'pending' } } } as any)
      const branch: any = {
        id: branchInstanceId,
        workflowInstanceId: instanceId,
        currentStepId: 'wait_for_payment',
        contextNamespace: { payment: { status: 'pending' } },
        status: 'ACTIVE',
        tenantId,
        organizationId,
      }
      mockEm.findOne.mockResolvedValue(definition as any)
      mockEm.create.mockReturnValue(makeStepInstance({ branchInstanceId } as any) as any)

      const result = await stepHandler.executeStep(
        mockEm,
        instance,
        'wait_for_payment',
        { workflowContext: { payment: { status: 'pending' } } },
        undefined,
        branch
      )

      expect(result.status).toBe('WAITING')
      expect(branch.status).toBe('PAUSED')
      expect(instance.status).toBe('FORKED')
      expect(mockEnqueueConditionCheckJob.mock.calls[0][0].branchInstanceId).toBe(branchInstanceId)
    })
  })

  describe('evaluateWaitCondition (poll backstop)', () => {
    const futureDeadline = () => new Date(Date.now() + 20 * 60 * 1000).toISOString()

    function primeLookups(
      instance: WorkflowInstance,
      stepInstance: StepInstance | null,
      definition: WorkflowDefinition | null
    ) {
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance as any)
        .mockResolvedValueOnce(stepInstance as any)
        .mockResolvedValueOnce(definition as any)
    }

    test('re-enqueues at min(pollInterval, remaining) without extending the deadline', async () => {
      const deadlineAt = new Date(Date.now() + 20_000).toISOString()
      const definition = makeDefinition({
        condition: paymentCapturedCondition,
        timeout: 'PT30M',
        pollIntervalMs: 60000,
      })
      primeLookups(
        makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any),
        makeStepInstance(),
        definition
      )

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt,
        attempt: 3,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('pending')
      const enqueued = mockEnqueueConditionCheckJob.mock.calls[0][0]
      expect(enqueued.deadlineAt).toBe(deadlineAt)
      expect(enqueued.attempt).toBe(4)
      expect(enqueued.delayMs).toBeLessThanOrEqual(20_000)
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          eventType: 'CONDITION_EVALUATED',
          eventData: expect.objectContaining({ met: false, attempt: 3 }),
        })
      )
    })

    test('exits the step and runs the auto transition when the condition became true', async () => {
      primeLookups(
        makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any),
        makeStepInstance(),
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' })
      )

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 2,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('met')
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          eventType: 'CONDITION_MET',
          eventData: expect.objectContaining({ wokenBy: 'poll', attempts: 2 }),
        })
      )
      expect(mockExitStep).toHaveBeenCalled()
      expect(mockExecuteTransition).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        expect.objectContaining({ id: instanceId }),
        'wait_for_payment',
        'end',
        expect.any(Object)
      )
      expect(mockExecuteWorkflow).toHaveBeenCalled()
      expect(mockEnqueueConditionCheckJob).not.toHaveBeenCalled()
    })

    test('fails the workflow when the deadline passed and onTimeout is FAIL', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } })
      const stepInstance = makeStepInstance()
      primeLookups(
        instance,
        stepInstance,
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M', onTimeout: 'FAIL' })
      )

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
        attempt: 5,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('timed_out')
      expect(stepInstance.status).toBe('FAILED')
      expect(instance.status).toBe('PAUSED')
      expect(mockEmitWorkflowsEvent.mock.calls.map(([id]) => id)).toEqual(['workflows.step.changed'])
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ eventType: 'CONDITION_TIMED_OUT' })
      )
      expect(mockCompleteWorkflow).toHaveBeenCalledWith(
        mockEm,
        mockContainer,
        instanceId,
        'FAILED',
        expect.objectContaining({ error: expect.stringContaining('timed out') })
      )
      expect(mockEnqueueConditionCheckJob).not.toHaveBeenCalled()
    })

    test('continues with outputData.timedOut when onTimeout is CONTINUE', async () => {
      primeLookups(
        makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any),
        makeStepInstance(),
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M', onTimeout: 'CONTINUE' })
      )

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
        attempt: 4,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('timed_out')
      expect(mockCompleteWorkflow).not.toHaveBeenCalled()
      expect(mockExitStep).toHaveBeenCalledWith(
        mockEm,
        expect.anything(),
        expect.objectContaining({ timedOut: true, conditionMet: false })
      )
    })

    test('forces a timeout when the attempt cap is reached before the deadline', async () => {
      process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS = '3'
      try {
        primeLookups(
          makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any),
          makeStepInstance(),
          makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT1M', onTimeout: 'CONTINUE' })
        )

        const result = await evaluateWaitCondition(mockEm, mockContainer, {
          instanceId,
          stepInstanceId,
          deadlineAt: futureDeadline(),
          attempt: 3,
          tenantId,
          organizationId,
        })

        expect(result.outcome).toBe('timed_out')
        expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
          mockEm,
          expect.objectContaining({
            eventType: 'CONDITION_TIMED_OUT',
            eventData: expect.objectContaining({ attemptCapReached: true }),
          })
        )
        expect(mockEnqueueConditionCheckJob).not.toHaveBeenCalled()
      } finally {
        delete process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
      }
    })

    test('keeps polling a 90-day wait past the default attempt cap', async () => {
      delete process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
      primeLookups(
        makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any),
        makeStepInstance(),
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'P90D', pollIntervalMs: 3_600_000 })
      )

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1500,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('pending')
      expect(mockEnqueueConditionCheckJob).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1501 }))
    })

    test('is a no-op when the event-driven path already resumed the instance', async () => {
      primeLookups(
        makeInstance({ status: 'RUNNING' } as any),
        makeStepInstance({ status: 'COMPLETED' } as any),
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' })
      )

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 2,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('noop')
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockCompleteWorkflow).not.toHaveBeenCalled()
      expect(mockEnqueueConditionCheckJob).not.toHaveBeenCalled()
    })

    test('is a no-op when the instance belongs to another tenant', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce(null as any)

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('noop')
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        expect.anything(),
        expect.objectContaining({ id: instanceId, tenantId, organizationId }),
        undefined,
        expect.objectContaining({ tenantId, organizationId })
      )
    })

    test('resumes only the owning branch through resumeBranch', async () => {
      const branch: any = {
        id: branchInstanceId,
        workflowInstanceId: instanceId,
        status: 'PAUSED',
        contextNamespace: { payment: { status: 'captured' } },
        tenantId,
        organizationId,
      }
      mockEm.findOne.mockResolvedValue(branch)
      primeLookups(
        makeInstance({ status: 'FORKED', context: {} } as any),
        makeStepInstance({ branchInstanceId } as any),
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' })
      )

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        branchInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('met')
      const [claimSql, claimParams] = mockClaimSql.mock.calls[0]
      expect(claimSql).toMatch(/update workflow_branch_instances/)
      expect(claimSql).toMatch(/status = 'PAUSED'/)
      expect(claimSql).toMatch(/status in \('RUNNING', 'PAUSED', 'FORKED'\)/)
      expect(claimParams).toEqual(expect.arrayContaining([branchInstanceId, stepInstanceId, tenantId, organizationId]))
      expect(branch.status).toBe('ACTIVE')
      expect(mockExitStep).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ id: stepInstanceId }),
        expect.objectContaining({ conditionMet: true, wokenBy: 'poll' })
      )
      expect(mockExecuteWorkflow).toHaveBeenCalled()
      expect(mockResumeBranch).not.toHaveBeenCalled()
    })
  })

  describe('wakeConditionWaiters (event-driven wake)', () => {
    test('resumes the waiters whose predicate now holds and reports their step ids', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance as any)
        .mockResolvedValueOnce(makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }) as any)
      mockFindWithDecryption.mockResolvedValueOnce([makeStepInstance()] as any)

      const result = await wakeConditionWaiters(mockEm, mockContainer, {
        instanceId,
        tenantId,
        organizationId,
        userId: 'user-1',
      })

      expect(result.woken).toEqual(['wait_for_payment'])
      expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({
          eventType: 'CONDITION_MET',
          eventData: expect.objectContaining({ wokenBy: 'context-write' }),
        })
      )
      expect(mockExitStep).toHaveBeenCalled()
    })

    test('logs nothing and wakes nothing when the predicate is still false', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance as any)
        .mockResolvedValueOnce(makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }) as any)
      mockFindWithDecryption.mockResolvedValueOnce([makeStepInstance()] as any)

      const result = await wakeConditionWaiters(mockEm, mockContainer, {
        instanceId,
        tenantId,
        organizationId,
      })

      expect(result.woken).toEqual([])
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockExitStep).not.toHaveBeenCalled()
    })

    test('returns no waiters for a terminal instance', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce(makeInstance({ status: 'COMPLETED' } as any) as any)

      const result = await wakeConditionWaiters(mockEm, mockContainer, {
        instanceId,
        tenantId,
        organizationId,
      })

      expect(result.woken).toEqual([])
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    test('scopes the waiter lookup by tenant and organization', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce(makeInstance({ status: 'PAUSED' } as any) as any)
        .mockResolvedValueOnce(makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }) as any)
      mockFindWithDecryption.mockResolvedValueOnce([] as any)

      await wakeConditionWaiters(mockEm, mockContainer, { instanceId, tenantId, organizationId })

      expect(mockFindWithDecryption).toHaveBeenCalledWith(
        mockEm,
        expect.anything(),
        expect.objectContaining({
          workflowInstanceId: instanceId,
          stepType: 'WAIT_FOR_CONDITION',
          status: 'ACTIVE',
          tenantId,
          organizationId,
        }),
        undefined,
        expect.objectContaining({ tenantId, organizationId })
      )
    })
  })

  describe('resume status flip (#9296)', () => {
    beforeEach(() => {
      mockFindOneWithDecryption.mockReset()
      mockFindWithDecryption.mockReset()
    })

    const futureDeadline = () => new Date(Date.now() + 20 * 60 * 1000).toISOString()

    function primeLookups(instance: WorkflowInstance, definition: WorkflowDefinition) {
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance as any)
        .mockResolvedValueOnce(makeStepInstance() as any)
        .mockResolvedValueOnce(definition as any)
    }

    function captureStatusAtTransition(instance: WorkflowInstance) {
      const seen: { transition?: string; workflow?: string } = {}
      mockExecuteTransition.mockImplementation(async () => {
        seen.transition = instance.status
        return { success: true }
      })
      mockExecuteWorkflow.mockImplementation(async () => {
        seen.workflow = instance.status
        return {}
      })
      return seen
    }

    test('poll met path claims PAUSED -> RUNNING before running the transition', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      primeLookups(instance, makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      const seen = captureStatusAtTransition(instance)

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('met')
      const [claimSql, claimParams] = mockClaimSql.mock.calls[0]
      expect(claimSql).toMatch(/update workflow_instances\s+set status = 'RUNNING'/)
      expect(claimSql).toMatch(/status = 'PAUSED' and current_step_id = \?/)
      expect(claimSql).toMatch(/from step_instances[\s\S]*status = 'ACTIVE'/)
      expect(claimParams).toEqual(
        expect.arrayContaining([instanceId, tenantId, organizationId, 'wait_for_payment', stepInstanceId])
      )
      expect(seen.transition).toBe('RUNNING')
      expect(seen.workflow).toBe('RUNNING')
      expect(mockClaimSql.mock.invocationCallOrder[0]).toBeLessThan(
        mockExecuteTransition.mock.invocationCallOrder[0]
      )
    })

    test('onTimeout CONTINUE path also flips the instance to RUNNING before the transition', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any)
      primeLookups(
        instance,
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M', onTimeout: 'CONTINUE' })
      )
      const seen = captureStatusAtTransition(instance)

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
        attempt: 5,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('timed_out')
      expect(mockClaimSql.mock.calls[0][0]).toMatch(/set status = 'RUNNING'/)
      expect(seen.transition).toBe('RUNNING')
      expect(seen.workflow).toBe('RUNNING')
    })

    test('event-driven wake flips the instance to RUNNING before the transition', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance as any)
        .mockResolvedValueOnce(makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }) as any)
      mockFindWithDecryption.mockResolvedValueOnce([makeStepInstance()] as any)
      const seen = captureStatusAtTransition(instance)

      const result = await wakeConditionWaiters(mockEm, mockContainer, { instanceId, tenantId, organizationId })

      expect(result.woken).toEqual(['wait_for_payment'])
      expect(seen.transition).toBe('RUNNING')
      expect(seen.workflow).toBe('RUNNING')
    })

    test('a concurrent wake that lost the claim neither transitions nor re-enters the executor', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      primeLookups(instance, makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      ;mockClaimSql.mockResolvedValueOnce({ affectedRows: 0 } as never)

      await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
      expect(instance.status).toBe('PAUSED')
    })
  })

  describe('claim gates every side effect of ending the wait', () => {
    const futureDeadline = () => new Date(Date.now() + 20 * 60 * 1000).toISOString()
    const pastDeadline = () => new Date(Date.now() - 1000).toISOString()
    const lostClaim = { affectedRows: 0 }

    beforeEach(() => {
      mockFindOneWithDecryption.mockReset()
      mockFindWithDecryption.mockReset()
    })

    function milestoneDefinition(config: Record<string, unknown>, transitions?: unknown[]): WorkflowDefinition {
      const definition = makeDefinition(config) as any
      definition.definition.steps[1].milestone = 'payment_captured'
      if (transitions) definition.definition.transitions = transitions
      return definition as WorkflowDefinition
    }

    function wireRealExitStep(instance: WorkflowInstance, definition: WorkflowDefinition) {
      ;(mockEm.findOne as jest.Mock).mockImplementation(async (entity: any) =>
        entity?.name === 'WorkflowInstance' ? instance : definition
      )
      mockFindOneWithDecryption.mockImplementation(async (_em: any, entity: any) =>
        entity?.name === 'WorkflowInstance' ? (instance as any) : (definition as any)
      )
      mockExitStep.mockImplementation((em: any, step: any, output: any) => stepHandler.exitStep(em, step, output))
    }

    function primePoll(instance: WorkflowInstance, stepInstance: StepInstance, definition: WorkflowDefinition) {
      mockFindOneWithDecryption
        .mockResolvedValueOnce(instance as any)
        .mockResolvedValueOnce(stepInstance as any)
        .mockResolvedValueOnce(definition as any)
      wireRealExitStep(instance, definition)
    }

    function primeWake(instance: WorkflowInstance, stepInstance: StepInstance, definition: WorkflowDefinition) {
      mockFindOneWithDecryption.mockResolvedValueOnce(instance as any).mockResolvedValueOnce(definition as any)
      mockFindWithDecryption.mockResolvedValueOnce([stepInstance] as any)
      wireRealExitStep(instance, definition)
    }

    function expectNoSideEffects(instance: WorkflowInstance, stepInstance: StepInstance) {
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockEmitWorkflowsEvent).not.toHaveBeenCalled()
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockFindValidTransitions).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
      expect(mockCompleteWorkflow).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(mockClaimSql).toHaveBeenCalledTimes(1)
      expect(stepInstance.status).toBe('ACTIVE')
      expect(stepInstance.exitedAt).toBeUndefined()
      expect(instance.status).toBe('PAUSED')
    }

    test('the winning poll records completion and emits the step milestone exactly once', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(instance, stepInstance, milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('met')
      expect(stepInstance.status).toBe('COMPLETED')
      expect(mockEmitWorkflowsEvent.mock.calls.map(([id]) => id)).toEqual([
        'workflows.step.changed',
        'workflows.instance.milestone_reached',
        'workflows.instance.resumed',
      ])
      expect(mockEmitWorkflowsEvent).toHaveBeenCalledWith(
        'workflows.instance.milestone_reached',
        expect.objectContaining({ milestoneKey: 'payment_captured', instanceId }),
        expect.anything()
      )
      const eventTypes = mockLogWorkflowEvent.mock.calls.map(([, event]) => (event as any).eventType)
      expect(eventTypes).toContain('CONDITION_MET')
      const claimOrder = mockClaimSql.mock.invocationCallOrder[0]
      expect(claimOrder).toBeLessThan(mockLogWorkflowEvent.mock.invocationCallOrder[0])
      expect(claimOrder).toBeLessThan(mockEmitWorkflowsEvent.mock.invocationCallOrder[0])
    })

    test('a poll that loses the claim is a no-op: no event, no step completion, no milestone', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(instance, stepInstance, milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      ;mockClaimSql.mockResolvedValueOnce(lostClaim as never)

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result).toEqual({ outcome: 'noop', reason: 'CLAIMED_BY_CONCURRENT_DELIVERY' })
      expectNoSideEffects(instance, stepInstance)
    })

    test('a run cancelled between the load and the claim is never resumed or completed', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(instance, stepInstance, milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      ;mockClaimSql.mockImplementationOnce(async (sql: string) => {
        expect(sql).toMatch(/status = 'PAUSED'/)
        return lostClaim
      })

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('noop')
      expectNoSideEffects(instance, stepInstance)
    })

    test('a timed-out poll that loses the claim neither logs the timeout nor continues', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(
        instance,
        stepInstance,
        milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M', onTimeout: 'CONTINUE' })
      )
      ;mockClaimSql.mockResolvedValueOnce(lostClaim as never)

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: pastDeadline(),
        attempt: 5,
        tenantId,
        organizationId,
      })

      expect(result).toEqual({ outcome: 'noop', reason: 'CLAIMED_BY_CONCURRENT_DELIVERY' })
      expectNoSideEffects(instance, stepInstance)
    })

    test('a timed-out poll that loses the claim does not fail a wait another delivery resumed', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'pending' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(
        instance,
        stepInstance,
        milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M', onTimeout: 'FAIL' })
      )
      ;mockClaimSql.mockResolvedValueOnce(lostClaim as never)

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: pastDeadline(),
        attempt: 5,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('noop')
      expectNoSideEffects(instance, stepInstance)
    })

    test('a context wake that loses the claim does not report the step as woken', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      const stepInstance = makeStepInstance()
      primeWake(instance, stepInstance, milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      ;mockClaimSql.mockResolvedValueOnce(lostClaim as never)

      const result = await wakeConditionWaiters(mockEm, mockContainer, { instanceId, tenantId, organizationId })

      expect(result.woken).toEqual([])
      expectNoSideEffects(instance, stepInstance)
    })

    test.each([
      ['no auto transition', []],
      [
        'no valid auto transition',
        [{ transitionId: 't1', fromStepId: 'wait_for_payment', toStepId: 'end', trigger: 'auto' }],
      ],
    ])('the %s arm runs behind the claim too', async (_label, transitions) => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(
        instance,
        stepInstance,
        milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }, transitions as unknown[])
      )
      mockFindValidTransitions.mockResolvedValue([{ transition: null, isValid: false }])
      ;mockClaimSql.mockResolvedValueOnce(lostClaim as never)

      const lost = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })
      expect(lost.outcome).toBe('noop')
      expectNoSideEffects(instance, stepInstance)

      primePoll(
        instance,
        stepInstance,
        milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }, transitions as unknown[])
      )
      const won = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 2,
        tenantId,
        organizationId,
      })
      expect(won.outcome).toBe('met')
      expect(instance.status).toBe('PAUSED')
      expect(stepInstance.status).toBe('COMPLETED')
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    test('a branch waiter that loses the claim leaves the branch parked', async () => {
      const branch: any = {
        id: branchInstanceId,
        workflowInstanceId: instanceId,
        status: 'PAUSED',
        contextNamespace: { payment: { status: 'captured' } },
        tenantId,
        organizationId,
      }
      const instance = makeInstance({ status: 'FORKED', context: {} } as any)
      const stepInstance = makeStepInstance({ branchInstanceId } as any)
      primePoll(instance, stepInstance, milestoneDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      ;(mockEm.findOne as jest.Mock).mockImplementation(async (entity: any) =>
        entity?.name === 'WorkflowBranchInstance' ? branch : null
      )
      ;mockClaimSql.mockResolvedValueOnce(lostClaim as never)

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        branchInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('noop')
      expect(branch.status).toBe('PAUSED')
      expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
      expect(mockEmitWorkflowsEvent).not.toHaveBeenCalled()
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
      expect(mockResumeBranch).not.toHaveBeenCalled()
      expect(stepInstance.status).toBe('ACTIVE')
    })

    test('a failure before the step outcome commits rolls the claim back with it, writing no release', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(instance, stepInstance, makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      mockLogWorkflowEvent.mockRejectedValueOnce(new Error('event store down'))

      await expect(
        evaluateWaitCondition(mockEm, mockContainer, {
          instanceId,
          stepInstanceId,
          deadlineAt: futureDeadline(),
          attempt: 1,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('event store down')

      expect(mockTransactional).toHaveBeenCalledTimes(1)
      await expect(mockTransactional.mock.results[0].value).rejects.toThrow('event store down')
      expect(mockLockSql).toHaveBeenCalledTimes(1)
      expect(mockClaimSql).toHaveBeenCalledTimes(1)
      expect(mockClaimSql.mock.calls[0][0]).not.toMatch(/set status = 'PAUSED'/)
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
    })

    test('keeps the claim once the step was exited, even when driving the run on fails', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      const stepInstance = makeStepInstance()
      primePoll(instance, stepInstance, makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }))
      mockExecuteTransition.mockRejectedValueOnce(new Error('transition blew up'))

      await expect(
        evaluateWaitCondition(mockEm, mockContainer, {
          instanceId,
          stepInstanceId,
          deadlineAt: futureDeadline(),
          attempt: 1,
          tenantId,
          organizationId,
        })
      ).rejects.toThrow('transition blew up')

      expect(mockClaimSql).toHaveBeenCalledTimes(1)
      expect(stepInstance.status).toBe('COMPLETED')
      expect(instance.status).toBe('RUNNING')
    })
  })
  describe('the claim and the step outcome are one transaction (#9866 review)', () => {
    const futureDeadline = () => new Date(Date.now() + 20 * 60 * 1000).toISOString()
    const pastDeadline = () => new Date(Date.now() - 1000).toISOString()
    let inTransaction = false
    const seenInTransaction: Record<string, boolean[]> = {}

    function record(name: string) {
      ;(seenInTransaction[name] ??= []).push(inTransaction)
    }

    beforeEach(() => {
      mockFindOneWithDecryption.mockReset()
      mockFindWithDecryption.mockReset()
      inTransaction = false
      for (const key of Object.keys(seenInTransaction)) delete seenInTransaction[key]
      mockTransactional.mockImplementation(async (callback: any) => {
        inTransaction = true
        try {
          return await callback(mockEm)
        } finally {
          inTransaction = false
        }
      })
      mockLockSql.mockImplementation(async () => {
        record('lock')
        return []
      })
      mockClaimSql.mockImplementation(async () => {
        record('claim')
        return { affectedRows: 1 }
      })
      mockLogWorkflowEvent.mockImplementation(async (_em: any, event: any) => {
        record(event.eventType)
        return {} as any
      })
      mockExitStep.mockImplementation(async () => record('exitStep'))
      mockExecuteTransition.mockImplementation(async () => {
        record('executeTransition')
        return { success: true }
      })
      mockExecuteWorkflow.mockImplementation(async () => {
        record('executeWorkflow')
        return {}
      })
      mockCompleteWorkflow.mockImplementation(async () => record('completeWorkflow'))
    })

    function primeBranchPoll(stepInstance: StepInstance, config: Record<string, unknown>) {
      const branch: any = {
        id: branchInstanceId,
        workflowInstanceId: instanceId,
        status: 'PAUSED',
        contextNamespace: { payment: { status: 'captured' } },
        tenantId,
        organizationId,
      }
      mockEm.findOne.mockResolvedValue(branch)
      mockFindOneWithDecryption
        .mockResolvedValueOnce(makeInstance({ status: 'FORKED', context: {} } as any) as any)
        .mockResolvedValueOnce(stepInstance as any)
        .mockResolvedValueOnce(makeDefinition(config) as any)
      return branch
    }

    test('a branch waiter is claimed and exited under the instance lock before the executor runs', async () => {
      const stepInstance = makeStepInstance({ branchInstanceId } as any)
      primeBranchPoll(stepInstance, { condition: paymentCapturedCondition, timeout: 'PT30M' })

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        branchInstanceId,
        deadlineAt: futureDeadline(),
        attempt: 1,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('met')
      expect(mockLockSql.mock.calls[0][0]).toMatch(/from workflow_instances where id = \? and tenant_id = \? and organization_id = \? for update/)
      expect(mockLockSql.mock.calls[0][1]).toEqual([instanceId, tenantId, organizationId])
      expect(seenInTransaction.lock).toEqual([true])
      expect(seenInTransaction.claim).toEqual([true])
      expect(seenInTransaction.CONDITION_MET).toEqual([true])
      expect(seenInTransaction.exitStep).toEqual([true])
      expect(seenInTransaction.executeWorkflow).toEqual([false])
      expect(mockLockSql.mock.invocationCallOrder[0]).toBeLessThan(mockClaimSql.mock.invocationCallOrder[0])
    })

    test('a branch timeout with onTimeout FAIL fails the branch inside the claim transaction', async () => {
      const stepInstance = makeStepInstance({ branchInstanceId } as any)
      const branch = primeBranchPoll(stepInstance, { condition: paymentCapturedCondition, timeout: 'PT30M' })
      branch.contextNamespace = { payment: { status: 'pending' } }

      const result = await evaluateWaitCondition(mockEm, mockContainer, {
        instanceId,
        stepInstanceId,
        branchInstanceId,
        deadlineAt: pastDeadline(),
        attempt: 3,
        tenantId,
        organizationId,
      })

      expect(result.outcome).toBe('timed_out')
      expect(branch.status).toBe('FAILED')
      expect(stepInstance.status).toBe('FAILED')
      expect(seenInTransaction.claim).toEqual([true])
      expect(seenInTransaction.CONDITION_TIMED_OUT).toEqual([true])
      expect(seenInTransaction.STEP_FAILED).toEqual([true])
      expect(seenInTransaction.completeWorkflow).toEqual([false])
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })

    test('a root waiter commits its exit before the transition runs', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      mockFindOneWithDecryption.mockResolvedValueOnce(instance as any).mockResolvedValueOnce(
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }) as any
      )
      mockFindWithDecryption.mockResolvedValueOnce([makeStepInstance()] as any)

      const result = await wakeConditionWaiters(mockEm, mockContainer, { instanceId, tenantId, organizationId })

      expect(result.woken).toEqual(['wait_for_payment'])
      expect(seenInTransaction.claim).toEqual([true])
      expect(seenInTransaction.exitStep).toEqual([true])
      expect(seenInTransaction.executeTransition).toEqual([false])
      expect(seenInTransaction.executeWorkflow).toEqual([false])
    })

    test('a context wake that fails before exiting leaves nothing to release and reports no woken step', async () => {
      const instance = makeInstance({ status: 'PAUSED', context: { payment: { status: 'captured' } } } as any)
      mockFindOneWithDecryption.mockResolvedValueOnce(instance as any).mockResolvedValueOnce(
        makeDefinition({ condition: paymentCapturedCondition, timeout: 'PT30M' }) as any
      )
      mockFindWithDecryption.mockResolvedValueOnce([makeStepInstance()] as any)
      mockExitStep.mockRejectedValueOnce(new Error('step store down'))

      await expect(
        wakeConditionWaiters(mockEm, mockContainer, { instanceId, tenantId, organizationId })
      ).rejects.toThrow('step store down')

      expect(mockClaimSql).toHaveBeenCalledTimes(1)
      expect(seenInTransaction.claim).toEqual([true])
      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    })
  })
})
