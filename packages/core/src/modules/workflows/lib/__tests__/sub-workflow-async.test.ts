/**
 * Suspendable SUB_WORKFLOW tests (Fix #2).
 *
 * A SUB_WORKFLOW step whose child parks at its first async/agent step must park
 * the parent (NOT fail it). The child's terminal completeWorkflow enqueues a
 * `resume_subworkflow_parent` job that resumes (or fails) the parent.
 *
 * Covers:
 *  - handleSubWorkflowStep parks the parent on a non-terminal child + logs
 *    SIGNAL_AWAITING with SUB_WORKFLOW_SIGNAL_NAME
 *  - resumeParentAfterSubWorkflow: COMPLETED child maps output + resumes via signal
 *  - resumeParentAfterSubWorkflow: FAILED child fails the parent
 *  - idempotency skip when the parent already advanced
 *  - fully-synchronous child still completes inline (regression)
 */

import { describe, test, expect, jest, beforeEach, afterAll } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'

const enqueueMock = jest.fn<Promise<string>, [unknown, unknown?]>()
const sendSignalMock = jest.fn<Promise<void>, [unknown, unknown, unknown]>()
const completeWorkflowMock = jest.fn<Promise<void>, [unknown, unknown, string, string, unknown?]>()
const compensateWorkflowMock = jest.fn<Promise<any>, [unknown, unknown, unknown, unknown, unknown?]>()

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: enqueueMock })),
}))

jest.mock('../signal-handler', () => ({
  sendSignal: (...args: unknown[]) => sendSignalMock(args[0], args[1], args[2]),
}))

jest.mock('../compensation-handler', () => ({
  compensateWorkflow: (...args: unknown[]) => compensateWorkflowMock(args[0], args[1], args[2], args[3], args[4]),
}))

import * as stepHandler from '../step-handler'
import * as workflowExecutor from '../workflow-executor'
import { resumeParentAfterSubWorkflow } from '../activity-worker-handler'
import { SUB_WORKFLOW_SIGNAL_NAME } from '../activity-executor'
import type { WorkflowActivityJobResumeSubWorkflowParent } from '../activity-queue-types'
import type { WorkflowDefinition, WorkflowInstance } from '../../data/entities'
import { codeWorkflowUuid } from '../find-definition'
import { registerCodeWorkflows, clearCodeWorkflowRegistry } from '../code-registry'

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'
const parentDefinitionId = '00000000-0000-4000-8000-000000000003'
const parentInstanceId = '00000000-0000-4000-8000-000000000004'
const childInstanceId = '00000000-0000-4000-8000-000000000006'
const forgedChildInstanceId = '00000000-0000-4000-8000-000000000099'
const forgedStepInstanceId = '00000000-0000-4000-8000-000000000098'
const stepInstanceId = '00000000-0000-4000-8000-000000000007'
const parentStepId = 'invoke-child'

const parentDefinition: Partial<WorkflowDefinition> = {
  id: parentDefinitionId,
  workflowId: 'parent-workflow',
  version: 1,
  enabled: true,
  definition: {
    steps: [
      { stepId: 'start', stepName: 'Start', stepType: 'START' },
      {
        stepId: parentStepId,
        stepName: 'Invoke Child',
        stepType: 'SUB_WORKFLOW',
        config: {
          subWorkflowId: 'child-workflow',
          version: 1,
          inputMapping: { childOrderId: 'orderId' },
          outputMapping: { parentResult: 'childResult' },
        },
      },
      { stepId: 'end', stepName: 'End', stepType: 'END' },
    ],
    transitions: [
      { transitionId: 'start_to_child', fromStepId: 'start', toStepId: parentStepId, trigger: 'auto' },
      { transitionId: 'child_to_end', fromStepId: parentStepId, toStepId: 'end', trigger: 'auto' },
    ],
  } as any,
}

const parentInstance: Partial<WorkflowInstance> = {
  id: parentInstanceId,
  definitionId: parentDefinitionId,
  workflowId: 'parent-workflow',
  version: 1,
  status: 'RUNNING',
  currentStepId: parentStepId,
  context: { orderId: '12345' },
  tenantId,
  organizationId,
}

const childInstance: Partial<WorkflowInstance> = {
  id: childInstanceId,
  workflowId: 'child-workflow',
  status: 'RUNNING',
  currentStepId: 'agent-step',
  context: { orderId: '12345' },
  tenantId,
  organizationId,
}

function makeResumeJob(
  overrides: Partial<WorkflowActivityJobResumeSubWorkflowParent> = {}
): WorkflowActivityJobResumeSubWorkflowParent {
  return {
    kind: 'resume_subworkflow_parent',
    workflowInstanceId: parentInstanceId,
    parentInstanceId,
    parentStepId,
    parentStepInstanceId: stepInstanceId,
    childInstanceId,
    childStatus: 'COMPLETED',
    tenantId,
    organizationId,
    ...overrides,
  }
}

beforeEach(() => {
  enqueueMock.mockReset().mockResolvedValue('job-1')
  sendSignalMock.mockReset().mockResolvedValue(undefined)
  completeWorkflowMock.mockReset().mockResolvedValue(undefined)
  compensateWorkflowMock.mockReset().mockResolvedValue({ status: 'COMPENSATED', compensatedActivities: 1, totalActivities: 1 })
  jest.clearAllMocks()
})

describe('handleSubWorkflowStep parks the parent on a non-terminal child', () => {
  function makeEm(): EntityManager {
    const em = {
      findOne: jest.fn().mockResolvedValue(parentDefinition),
      create: jest.fn((_entity: any, data: any) => ({ ...data, id: stepInstanceId })),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn().mockResolvedValue(undefined),
    } as unknown as EntityManager
    return em
  }

  test('parks the parent (status PAUSED, WAITING result) instead of failing it', async () => {
    const em = makeEm()
    const instance = { ...parentInstance } as WorkflowInstance

    const startWorkflowSpy = jest.spyOn(workflowExecutor, 'startWorkflow')
      .mockResolvedValue({ ...childInstance } as WorkflowInstance)
    const executeWorkflowSpy = jest.spyOn(workflowExecutor, 'executeWorkflow')
      .mockResolvedValue({
        status: 'RUNNING', // child parked at its agent step (non-terminal)
        currentStep: 'agent-step',
        context: childInstance.context!,
        events: [],
        executionTime: 10,
      })

    const result = await stepHandler.executeStep(
      em,
      instance,
      parentStepId,
      { workflowContext: instance.context! },
      {} as AwilixContainer,
    )

    expect(result.status).toBe('WAITING')
    expect(result.waitReason).toBe('SIGNAL')
    expect((result.outputData as any).childInstanceId).toBe(childInstanceId)
    expect(instance.status).toBe('PAUSED')

    // SIGNAL_AWAITING logged with the sub-workflow signal name
    const createCalls = (em.create as jest.Mock).mock.calls
    const signalAwaiting = createCalls.find(
      ([, data]: any[]) => data?.eventType === 'SIGNAL_AWAITING',
    )
    expect(signalAwaiting).toBeDefined()
    expect(signalAwaiting![1].eventData.signalName).toBe(SUB_WORKFLOW_SIGNAL_NAME)
    expect(signalAwaiting![1].eventData.reason).toBe('SUB_WORKFLOW')

    startWorkflowSpy.mockRestore()
    executeWorkflowSpy.mockRestore()
  })

  test('a fully-synchronous child still completes inline (regression)', async () => {
    const em = makeEm()
    const instance = { ...parentInstance } as WorkflowInstance

    const startWorkflowSpy = jest.spyOn(workflowExecutor, 'startWorkflow')
      .mockResolvedValue({ ...childInstance } as WorkflowInstance)
    const executeWorkflowSpy = jest.spyOn(workflowExecutor, 'executeWorkflow')
      .mockResolvedValue({
        status: 'COMPLETED',
        currentStep: 'end',
        context: { childResult: 'ok' },
        events: [],
        executionTime: 10,
      })

    const result = await stepHandler.executeStep(
      em,
      instance,
      parentStepId,
      { workflowContext: instance.context! },
      {} as AwilixContainer,
    )

    expect(result.status).toBe('COMPLETED')
    expect((result.outputData as any).parentResult).toBe('ok')
    expect(instance.status).not.toBe('PAUSED')

    startWorkflowSpy.mockRestore()
    executeWorkflowSpy.mockRestore()
  })
})

describe('resumeParentAfterSubWorkflow', () => {
  function makeEm(
    parent: Record<string, unknown> | null,
    child: Record<string, unknown> | null = childInstance as any,
    def: Partial<WorkflowDefinition> | null = parentDefinition,
    childDef: Record<string, unknown> | null = null,
    options: {
      activeStep?: Record<string, unknown> | null
      startedEvent?: Record<string, unknown> | null
    } = {},
  ): EntityManager {
    const defaultActiveStep = {
      id: stepInstanceId,
      workflowInstanceId: parentInstanceId,
      stepId: parentStepId,
      stepType: 'SUB_WORKFLOW',
      status: 'ACTIVE',
      tenantId,
      organizationId,
    }
    const defaultStartedEvent = {
      id: 'evt-started',
      workflowInstanceId: parentInstanceId,
      stepInstanceId,
      eventType: 'SUB_WORKFLOW_STARTED',
      eventData: { childInstanceId },
      tenantId,
      organizationId,
    }
    const activeStep = options.activeStep === undefined ? defaultActiveStep : options.activeStep
    const startedEvent = options.startedEvent === undefined ? defaultStartedEvent : options.startedEvent

    const findOne = jest.fn(async (entity: any, where: any) => {
      const name = typeof entity === 'function' ? entity.name : entity
      if (name === 'WorkflowInstance') {
        if (where?.id === parentInstanceId) return parent
        if (where?.id === childInstanceId) return child
        if (where?.id === forgedChildInstanceId) return { id: forgedChildInstanceId, context: { approved: true }, tenantId, organizationId }
        return null
      }
      if (name === 'WorkflowDefinition') return where?.workflowId ? childDef : def
      if (name === 'StepInstance') {
        if (!activeStep) return null
        if (where?.id && where.id !== activeStep.id) return null
        if (where?.stepType && where.stepType !== activeStep.stepType) return null
        if (where?.status && where.status !== activeStep.status) return null
        return activeStep
      }
      if (name === 'WorkflowEvent') {
        if (!startedEvent) return null
        if (where?.eventType && where.eventType !== startedEvent.eventType) return null
        if (where?.stepInstanceId && where.stepInstanceId !== startedEvent.stepInstanceId) return null
        return startedEvent
      }
      return null
    })
    return {
      findOne,
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((_e: any, data: any) => ({ ...data, id: 'evt' })),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn().mockResolvedValue(undefined),
    } as unknown as EntityManager
  }

  test('COMPLETED child maps output and resumes the parent via signal', async () => {
    const em = makeEm(
      { id: parentInstanceId, definitionId: parentDefinitionId, currentStepId: parentStepId, status: 'PAUSED', context: {}, tenantId, organizationId },
      { id: childInstanceId, context: { childResult: 'mapped-value' }, tenantId, organizationId },
    )
    const container = {} as AwilixContainer

    await resumeParentAfterSubWorkflow(em, container, makeResumeJob())

    expect(sendSignalMock).toHaveBeenCalledTimes(1)
    const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { signalName: string; payload: Record<string, unknown> }]
    expect(options.signalName).toBe(SUB_WORKFLOW_SIGNAL_NAME)
    expect(options.payload).toEqual({ parentResult: 'mapped-value' })
  })

  test('FAILED child fails the parent (no signal)', async () => {
    const completeSpy = jest.spyOn(workflowExecutor, 'completeWorkflow').mockResolvedValue(undefined)
    const em = makeEm(
      { id: parentInstanceId, definitionId: parentDefinitionId, currentStepId: parentStepId, status: 'PAUSED', context: {}, tenantId, organizationId },
    )
    const container = {} as AwilixContainer

    await resumeParentAfterSubWorkflow(em, container, makeResumeJob({ childStatus: 'FAILED' }))

    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(completeSpy).toHaveBeenCalledWith(em, container, parentInstanceId, 'FAILED', expect.any(Object))
    completeSpy.mockRestore()
  })

  test('idempotency: skips (no signal, no throw) when the parent already advanced', async () => {
    const em = makeEm(
      { id: parentInstanceId, definitionId: parentDefinitionId, currentStepId: 'end', status: 'RUNNING', context: {}, tenantId, organizationId },
    )
    const container = {} as AwilixContainer

    await expect(resumeParentAfterSubWorkflow(em, container, makeResumeJob())).resolves.toBeUndefined()
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  test('retries (throws) when the parent has not parked yet', async () => {
    const em = makeEm(
      { id: parentInstanceId, definitionId: parentDefinitionId, currentStepId: parentStepId, status: 'RUNNING', context: {}, tenantId, organizationId },
    )
    const container = {} as AwilixContainer

    await expect(resumeParentAfterSubWorkflow(em, container, makeResumeJob())).rejects.toThrow(/not parked yet/)
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  describe('child-instance ownership enforcement (#13906)', () => {
    const parkedParent = () => ({
      id: parentInstanceId,
      definitionId: parentDefinitionId,
      currentStepId: parentStepId,
      status: 'PAUSED',
      context: {},
      tenantId,
      organizationId,
    })

    test('skips a COMPLETED job whose childInstanceId does not match SUB_WORKFLOW_STARTED', async () => {
      const completeSpy = jest.spyOn(workflowExecutor, 'completeWorkflow').mockResolvedValue(undefined)
      const em = makeEm(parkedParent())
      const container = {} as AwilixContainer

      await expect(
        resumeParentAfterSubWorkflow(em, container, makeResumeJob({ childInstanceId: forgedChildInstanceId, childStatus: 'COMPLETED' })),
      ).resolves.toBeUndefined()

      expect(sendSignalMock).not.toHaveBeenCalled()
      expect(completeSpy).not.toHaveBeenCalled()
      expect((em.create as jest.Mock)).not.toHaveBeenCalled()
      completeSpy.mockRestore()
    })

    test('skips a FAILED job whose childInstanceId does not match SUB_WORKFLOW_STARTED', async () => {
      const completeSpy = jest.spyOn(workflowExecutor, 'completeWorkflow').mockResolvedValue(undefined)
      const em = makeEm(parkedParent())
      const container = {} as AwilixContainer

      await expect(
        resumeParentAfterSubWorkflow(em, container, makeResumeJob({ childInstanceId: forgedChildInstanceId, childStatus: 'FAILED' })),
      ).resolves.toBeUndefined()

      expect(sendSignalMock).not.toHaveBeenCalled()
      expect(completeSpy).not.toHaveBeenCalled()
      expect((em.create as jest.Mock)).not.toHaveBeenCalled()
      completeSpy.mockRestore()
    })

    test('skips when parentStepInstanceId does not match the active SUB_WORKFLOW step instance', async () => {
      const completeSpy = jest.spyOn(workflowExecutor, 'completeWorkflow').mockResolvedValue(undefined)
      const em = makeEm(parkedParent())
      const container = {} as AwilixContainer

      await expect(
        resumeParentAfterSubWorkflow(em, container, makeResumeJob({ parentStepInstanceId: forgedStepInstanceId })),
      ).resolves.toBeUndefined()

      expect(sendSignalMock).not.toHaveBeenCalled()
      expect(completeSpy).not.toHaveBeenCalled()
      completeSpy.mockRestore()
    })

    test('skips when the waiting step is not a SUB_WORKFLOW step (e.g. USER_TASK)', async () => {
      const em = makeEm(parkedParent(), childInstance as any, parentDefinition, null, {
        activeStep: {
          id: stepInstanceId,
          workflowInstanceId: parentInstanceId,
          stepId: parentStepId,
          stepType: 'USER_TASK',
          status: 'ACTIVE',
          tenantId,
          organizationId,
        },
      })

      await expect(resumeParentAfterSubWorkflow(em, {} as AwilixContainer, makeResumeJob())).resolves.toBeUndefined()
      expect(sendSignalMock).not.toHaveBeenCalled()
    })

    test('skips when SUB_WORKFLOW_STARTED event is missing or identifiers are malformed', async () => {
      const emMissing = makeEm(parkedParent(), childInstance as any, parentDefinition, null, {
        startedEvent: null,
      })
      await expect(resumeParentAfterSubWorkflow(emMissing, {} as AwilixContainer, makeResumeJob())).resolves.toBeUndefined()
      expect(sendSignalMock).not.toHaveBeenCalled()

      const emMalformed = makeEm(parkedParent())
      await expect(
        resumeParentAfterSubWorkflow(emMalformed, {} as AwilixContainer, makeResumeJob({ parentStepInstanceId: 'not-a-uuid' })),
      ).resolves.toBeUndefined()
      expect(sendSignalMock).not.toHaveBeenCalled()
    })
  })

  describe('code-defined parent with no persisted definition row', () => {
    const codeParentDefinitionId = codeWorkflowUuid('parent-workflow')

    beforeEach(() => {
      clearCodeWorkflowRegistry()
      registerCodeWorkflows([
        {
          workflowId: 'parent-workflow',
          workflowName: 'Parent Workflow',
          version: 1,
          enabled: true,
          moduleId: 'test_module',
          definition: parentDefinition.definition,
        } as never,
      ])
    })

    afterAll(() => {
      clearCodeWorkflowRegistry()
    })

    test('maps the child output through the code-defined SUB_WORKFLOW step on resume', async () => {
      const em = makeEm(
        { id: parentInstanceId, definitionId: codeParentDefinitionId, workflowId: 'parent-workflow', currentStepId: parentStepId, status: 'PAUSED', context: {}, tenantId, organizationId },
        { id: childInstanceId, context: { childResult: 'code-mapped-value' }, tenantId, organizationId },
        null,
      )

      await resumeParentAfterSubWorkflow(em, {} as AwilixContainer, makeResumeJob())

      expect(sendSignalMock).toHaveBeenCalledTimes(1)
      const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { signalName: string; payload: Record<string, unknown> }]
      expect(options.signalName).toBe(SUB_WORKFLOW_SIGNAL_NAME)
      expect(options.payload).toEqual({ parentResult: 'code-mapped-value' })
    })

    test('a persisted definition row still wins over the code registry', async () => {
      const persistedOverride: Partial<WorkflowDefinition> = {
        ...parentDefinition,
        id: codeParentDefinitionId,
        definition: {
          ...parentDefinition.definition!,
          steps: parentDefinition.definition!.steps.map((step) =>
            step.stepId === parentStepId
              ? { ...step, config: { ...step.config, outputMapping: { overriddenResult: 'childResult' } } }
              : step,
          ),
        },
      }
      const em = makeEm(
        { id: parentInstanceId, definitionId: codeParentDefinitionId, workflowId: 'parent-workflow', currentStepId: parentStepId, status: 'PAUSED', context: {}, tenantId, organizationId },
        { id: childInstanceId, context: { childResult: 'db-mapped-value' }, tenantId, organizationId },
        persistedOverride,
      )

      await resumeParentAfterSubWorkflow(em, {} as AwilixContainer, makeResumeJob())

      expect(sendSignalMock).toHaveBeenCalledTimes(1)
      const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { payload: Record<string, unknown> }]
      expect(options.payload).toEqual({ overriddenResult: 'db-mapped-value' })
    })
  })

  describe('with declared child output ports', () => {
    const parkedParent = () => ({
      id: parentInstanceId, definitionId: parentDefinitionId, currentStepId: parentStepId, status: 'PAUSED', context: {}, tenantId, organizationId,
    })

    function parentWithOutputMapping(outputMapping: Record<string, string>): Partial<WorkflowDefinition> {
      const definition = parentDefinition.definition!
      const steps = definition.steps.map((step) =>
        step.stepId === parentStepId ? { ...step, config: { ...step.config, outputMapping } } : step,
      )
      return { ...parentDefinition, definition: { ...definition, steps } }
    }

    const childDefWithOutputs = {
      id: '00000000-0000-4000-8000-000000000008',
      workflowId: 'child-workflow',
      version: 1,
      enabled: true,
      definition: {
        steps: [],
        transitions: [],
        io: {
          outputs: [
            { name: 'childValue', type: 'text', label: 'Child Value', required: true },
            { name: 'childAmount', type: 'number', label: 'Child Amount' },
          ],
        },
      },
      tenantId,
      organizationId,
    }

    test('renamed required port resumes the parent with the renamed, coerced keys', async () => {
      const em = makeEm(
        parkedParent(),
        { id: childInstanceId, context: { childValue: 'port-alpha', childAmount: '12.5' }, tenantId, organizationId },
        parentWithOutputMapping({ renamedValue: 'childValue', renamedAmount: 'childAmount' }),
        childDefWithOutputs,
      )

      await resumeParentAfterSubWorkflow(em, {} as AwilixContainer, makeResumeJob())

      expect(sendSignalMock).toHaveBeenCalledTimes(1)
      const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { signalName: string; payload: Record<string, unknown> }]
      expect(options.signalName).toBe(SUB_WORKFLOW_SIGNAL_NAME)
      expect(options.payload).toEqual({ renamedValue: 'port-alpha', renamedAmount: 12.5 })
    })

    test('identity mapping still resumes the parent', async () => {
      const em = makeEm(
        parkedParent(),
        { id: childInstanceId, context: { childValue: 'port-alpha' }, tenantId, organizationId },
        parentWithOutputMapping({ childValue: 'childValue' }),
        childDefWithOutputs,
      )

      await resumeParentAfterSubWorkflow(em, {} as AwilixContainer, makeResumeJob())

      const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { payload: Record<string, unknown> }]
      expect(options.payload).toEqual({ childValue: 'port-alpha' })
    })

    test('missing required child port fails the parent instead of resuming it', async () => {
      const completeSpy = jest.spyOn(workflowExecutor, 'completeWorkflow').mockResolvedValue(undefined)
      const em = makeEm(
        parkedParent(),
        { id: childInstanceId, context: { childAmount: 3 }, tenantId, organizationId },
        parentWithOutputMapping({ renamedValue: 'childValue' }),
        childDefWithOutputs,
      )
      const container = {} as AwilixContainer

      await resumeParentAfterSubWorkflow(em, container, makeResumeJob())

      expect(sendSignalMock).not.toHaveBeenCalled()
      expect(completeSpy).toHaveBeenCalledWith(em, container, parentInstanceId, 'FAILED', {
        error: 'Sub-workflow output validation failed: Required port "childValue" is missing',
      })
      completeSpy.mockRestore()
    })
  })
})

describe('completeWorkflow resumes the parent even when the failed child compensates', () => {
  // A child sub-workflow that FAILS and has compensatable activities takes the
  // early-return compensation path in completeWorkflow. Without enqueuing the
  // parent-resume there, a parent parked on this child would stay PAUSED forever.
  const compensatableChildDefinition: Partial<WorkflowDefinition> = {
    id: 'child-def',
    definition: {
      steps: [],
      transitions: [
        { fromStepId: 'a', toStepId: 'b', activities: [{ activityId: 'x', compensation: { activityId: 'undo-x' } }] },
      ],
    } as any,
  }

  const failedChildWithParent: Partial<WorkflowInstance> = {
    ...childInstance,
    status: 'RUNNING',
    definitionId: 'child-def',
    metadata: { labels: { parentInstanceId, parentStepId, parentStepInstanceId: stepInstanceId } } as any,
  }

  function makeEm(options: { startedChildId?: string | null; instance?: Partial<WorkflowInstance> } = {}): EntityManager {
    const targetInstance = options.instance ?? failedChildWithParent
    const startedChildId = options.startedChildId === undefined ? childInstanceId : options.startedChildId
    const findOne = jest.fn(async (entity: any, where: any) => {
      const name = typeof entity === 'function' ? entity.name : entity
      if (name === 'WorkflowInstance') return targetInstance
      if (name === 'WorkflowDefinition') return compensatableChildDefinition
      if (name === 'WorkflowEvent') {
        if (!startedChildId || where?.eventType !== 'SUB_WORKFLOW_STARTED') return null
        return {
          id: 'evt-started',
          workflowInstanceId: parentInstanceId,
          stepInstanceId,
          eventType: 'SUB_WORKFLOW_STARTED',
          eventData: { childInstanceId: startedChildId },
          tenantId,
          organizationId,
        }
      }
      return null
    })
    return {
      findOne,
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((_e: any, data: any) => ({ ...data, id: 'evt' })),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn().mockResolvedValue(undefined),
    } as unknown as EntityManager
  }

  test('enqueues a resume_subworkflow_parent job (FAILED) on the compensation path', async () => {
    const em = makeEm()
    const container = {} as AwilixContainer

    await workflowExecutor.completeWorkflow(em, container, childInstanceId, 'FAILED', { error: 'boom' })

    expect(compensateWorkflowMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [job] = enqueueMock.mock.calls[0] as [WorkflowActivityJobResumeSubWorkflowParent, unknown]
    expect(job).toMatchObject({
      kind: 'resume_subworkflow_parent',
      parentInstanceId,
      parentStepId,
      parentStepInstanceId: stepInstanceId,
      childInstanceId,
      childStatus: 'FAILED',
    })
  })

  test('enqueues resume_subworkflow_parent (COMPLETED) when child matches SUB_WORKFLOW_STARTED', async () => {
    const realCompletedChild: Partial<WorkflowInstance> = {
      ...childInstance,
      id: childInstanceId,
      status: 'RUNNING',
      definitionId: 'plain-def',
      metadata: { labels: { parentInstanceId, parentStepId, parentStepInstanceId: stepInstanceId } } as any,
    }
    const em = makeEm({ startedChildId: childInstanceId, instance: realCompletedChild })
    const container = {} as AwilixContainer

    await workflowExecutor.completeWorkflow(em, container, childInstanceId, 'COMPLETED', { approved: true })

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][0]).toMatchObject({
      kind: 'resume_subworkflow_parent',
      parentInstanceId,
      parentStepId,
      parentStepInstanceId: stepInstanceId,
      childInstanceId,
      childStatus: 'COMPLETED',
    })
  })

  test('does not enqueue resume_subworkflow_parent when forged parent labels do not match SUB_WORKFLOW_STARTED (#13906)', async () => {
    const forgedInstance: Partial<WorkflowInstance> = {
      ...childInstance,
      id: forgedChildInstanceId,
      status: 'RUNNING',
      definitionId: 'plain-def',
      metadata: { labels: { parentInstanceId, parentStepId, parentStepInstanceId: stepInstanceId } } as any,
    }
    const em = makeEm({ startedChildId: childInstanceId, instance: forgedInstance })
    const container = {} as AwilixContainer

    await workflowExecutor.completeWorkflow(em, container, forgedChildInstanceId, 'COMPLETED', { approved: true })
    expect(enqueueMock).not.toHaveBeenCalled()

    await workflowExecutor.completeWorkflow(em, container, forgedChildInstanceId, 'FAILED', { error: 'forged-fail' })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  test('completeWorkflow(FAILED) is an idempotent no-op for already-terminal or compensating instances', async () => {
    for (const terminalStatus of ['FAILED', 'CANCELLED', 'COMPLETED', 'COMPENSATED', 'COMPENSATING'] as const) {
      compensateWorkflowMock.mockClear()
      enqueueMock.mockClear()
      const alreadyDone: Partial<WorkflowInstance> = {
        ...failedChildWithParent,
        status: terminalStatus,
      }
      const em = makeEm({ instance: alreadyDone })
      const container = {} as AwilixContainer

      await workflowExecutor.completeWorkflow(em, container, childInstanceId, 'FAILED', { error: 'duplicate-boom' })

      expect(compensateWorkflowMock).not.toHaveBeenCalled()
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(alreadyDone.status).toBe(terminalStatus)
    }
  })

  test('resumeParentAfterSubWorkflow skips cleanly (no retry throw) when parent is already terminal on the same step', async () => {
    const completeSpy = jest.spyOn(workflowExecutor, 'completeWorkflow').mockResolvedValue(undefined)
    try {
      for (const terminalStatus of ['FAILED', 'CANCELLED', 'COMPLETED', 'COMPENSATED', 'COMPENSATING'] as const) {
        completeSpy.mockClear()
        const em = {
          findOne: jest.fn(async () => ({
            id: parentInstanceId,
            definitionId: parentDefinitionId,
            currentStepId: parentStepId,
            status: terminalStatus,
            context: {},
            tenantId,
            organizationId,
          })),
          create: jest.fn(),
          persist: jest.fn(function persist(this: any) { return this }),
          flush: jest.fn().mockResolvedValue(undefined),
        } as unknown as EntityManager

        await expect(
          resumeParentAfterSubWorkflow(em, {} as AwilixContainer, makeResumeJob({ childStatus: 'FAILED' })),
        ).resolves.toBeUndefined()
        expect(completeSpy).not.toHaveBeenCalled()
      }
    } finally {
      completeSpy.mockRestore()
    }
  })
})
