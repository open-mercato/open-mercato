/**
 * INVOKE_AGENT async execution tests.
 *
 * Covers the fix that runs an INVOKE_AGENT step's agent OUTSIDE the workflow
 * transaction: `executeInvokeAgent` enqueues a job + parks, and the worker's
 * `handleInvokeAgentJob` runs the agent and resumes the parked step.
 */

import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'

const enqueueMock = jest.fn<Promise<string>, [unknown, unknown?]>()
const sendSignalMock = jest.fn<Promise<void>, [unknown, unknown, unknown]>()
const completeWorkflowMock = jest.fn<Promise<void>, [unknown, unknown, string, string, unknown?]>()

const mockInactiveActorIds = new Set<string>()
jest.mock('../../../auth/lib/activeStaffUser', () => ({
  resolveActiveStaffActorId: async (_em: unknown, actorId?: string | null) => {
    const candidate = actorId?.trim()
    return candidate && !mockInactiveActorIds.has(candidate) ? candidate : null
  },
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: enqueueMock })),
}))

jest.mock('../signal-handler', () => ({
  sendSignal: (...args: unknown[]) => sendSignalMock(args[0], args[1], args[2]),
}))

jest.mock('../workflow-executor', () => ({
  completeWorkflow: (...args: unknown[]) =>
    completeWorkflowMock(args[0], args[1], args[2] as string, args[3] as string, args[4]),
}))

import {
  executeActivity,
  executeInvokeAgent,
  INVOKE_AGENT_SIGNAL_NAME,
  type ActivityContext,
} from '../activity-executor'
import { handleInvokeAgentJob } from '../activity-worker-handler'
import {
  INVOKE_AGENT_INPUT_UNRESOLVED,
  INVOKE_AGENT_TRIGGER_GRANT_REQUIRED,
  INVOKE_AGENT_TRIGGER_GRANT_MESSAGE_KEY,
  INVOKE_AGENT_TRIGGER_GRANT_FALLBACK,
  resolveWorkflowFailureMessage,
} from '../workflow-failure-message'
import type { WorkflowActivityJobInvokeAgent } from '../activity-queue-types'
import { StepInstance, WorkflowInstance } from '../../data/entities'
import type { StepInstanceStatus } from '../../data/entities'

const tenantId = 'tenant-1'
const organizationId = 'org-1'
const stepId = 'check_policy'

function makeContext(): ActivityContext {
  return {
    workflowInstance: {
      id: 'instance-1',
      tenantId,
      organizationId,
      currentStepId: stepId,
      // executeInvokeAgent resolves the traceable principal from the instance
      // (initiatedBy); without one it refuses to run.
      metadata: { initiatedBy: 'user-1' },
    } as any,
    workflowContext: {},
    stepContext: { stepId },
    stepInstanceId: 'step-instance-1',
    userId: 'user-1',
  }
}

function makeJob(): WorkflowActivityJobInvokeAgent {
  return {
    kind: 'invoke_agent',
    workflowInstanceId: 'instance-1',
    stepInstanceId: 'step-instance-1',
    stepId,
    signalName: INVOKE_AGENT_SIGNAL_NAME,
    agentId: 'claims.liability.policy_check',
    input: { orderId: 'claim-1' },
    onResult: { autoApproveThreshold: 0 },
    tenantId,
    organizationId,
    userId: 'user-1',
  }
}

beforeEach(() => {
  mockInactiveActorIds.clear()
  enqueueMock.mockReset().mockResolvedValue('job-1')
  sendSignalMock.mockReset().mockResolvedValue(undefined)
  completeWorkflowMock.mockReset().mockResolvedValue(undefined)
})

describe('executeInvokeAgent (enqueue + park)', () => {
  it.each([
    ['strict', undefined],
    ['lenient', undefined],
    ['lenient', 'branch-1'],
  ] as const)('refuses unresolved %s input without retrying (branch %s)', async (interpolationMode, branchInstanceId) => {
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'research', data: {} })
    const em = {} as EntityManager
    const container = {
      resolve: jest.fn((name: string) => name === 'agentWorkflowBridge' ? { invokeAgentForWorkflow } : em),
    } as unknown as AwilixContainer

    const result = await executeActivity(em, container, {
      activityId: 'invoke',
      activityName: 'Invoke',
      activityType: 'INVOKE_AGENT',
      config: {
        agentId: 'a',
        input: { deals: [{ id: '{{context.dealId}}' }] },
        onResult: { alwaysAsk: true },
      },
      retryPolicy: { maxAttempts: 3, initialIntervalMs: 1, backoffCoefficient: 1, maxIntervalMs: 1 },
    }, { ...makeContext(), interpolationMode, branchInstanceId })

    expect(result).toMatchObject({
      success: false,
      retryCount: 1,
      error: expect.stringContaining('context.dealId'),
      errorCode: INVOKE_AGENT_INPUT_UNRESOLVED,
    })
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
  })

  it('passes resolved context values as data even when they contain template syntax', async () => {
    const em = {} as EntityManager
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer
    const context = {
      ...makeContext(),
      workflowContext: { notes: 'Keep {{literal.example}} in the notes' },
    }

    const result = await executeActivity(em, container, {
      activityId: 'invoke',
      activityName: 'Invoke',
      activityType: 'INVOKE_AGENT',
      config: {
        agentId: 'a',
        input: { notes: '{{context.notes}}', status: '{{context.status | default("open")}}' },
        onResult: { alwaysAsk: true },
      },
    }, context)

    expect(result.success).toBe(true)
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ input: { notes: context.workflowContext.notes, status: 'open' } }),
      expect.anything(),
    )
  })

  it('does not retry an invoke-agent activity without a traceable principal', async () => {
    const context = makeContext()
    context.workflowInstance.metadata = {}
    const em = { findOne: jest.fn().mockResolvedValue(null) } as unknown as EntityManager
    const container = {
      resolve: jest.fn((name: string) => name === 'em' ? em : {}),
    } as unknown as AwilixContainer

    const result = await executeActivity(em, container, {
      activityId: 'invoke',
      activityName: 'Invoke',
      activityType: 'INVOKE_AGENT',
      config: { agentId: 'claims.liability.policy_check', input: {}, onResult: { alwaysAsk: true } },
      retryPolicy: { maxAttempts: 3, initialIntervalMs: 1, backoffCoefficient: 1, maxIntervalMs: 1 },
    }, context)

    expect(result).toMatchObject({ success: false, retryCount: 1, error: expect.stringContaining('no traceable user') })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('enqueues an invoke_agent job and parks the step on the proposal-ready signal', async () => {
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer

    const result = await executeInvokeAgent(
      { agentId: 'claims.liability.policy_check', input: { orderId: 'claim-1' }, onResult: { autoApproveThreshold: 0 } },
      makeContext(),
      container,
    )

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [job, options] = enqueueMock.mock.calls[0] as [WorkflowActivityJobInvokeAgent, { delayMs?: number }]
    expect(job.kind).toBe('invoke_agent')
    expect(job.stepId).toBe(stepId)
    expect(job.stepInstanceId).toBe('step-instance-1')
    expect(job.agentId).toBe('claims.liability.policy_check')
    expect(job.input).toEqual({ orderId: 'claim-1' })
    expect(job.signalName).toBe(INVOKE_AGENT_SIGNAL_NAME)
    expect(job.userId).toBe('user-1')
    expect(options?.delayMs).toBeGreaterThan(0)

    expect(result).toMatchObject({
      kind: 'pending_agent',
      __park: { signalName: INVOKE_AGENT_SIGNAL_NAME },
    })
  })

  it('passes business context to the generated single-agent activity and preserves explicitly mapped inputs', async () => {
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer
    const context = { ...makeContext(), workflowContext: { claimId: 'claim-1', __trigger: { private: true } } }

    await executeInvokeAgent(
      { agentId: 'a', inputFromWorkflowContext: true, onResult: { alwaysAsk: true } },
      context,
      container,
    )
    await executeInvokeAgent(
      { agentId: 'a', input: { orderId: 'mapped' }, inputFromWorkflowContext: true, onResult: { alwaysAsk: true } },
      context,
      container,
    )
    await executeInvokeAgent(
      { agentId: 'a', input: {}, onResult: { alwaysAsk: true } },
      context,
      container,
    )

    expect(enqueueMock.mock.calls.map(([job]) => (job as WorkflowActivityJobInvokeAgent).input)).toEqual([
      { claimId: 'claim-1' },
      { orderId: 'mapped' },
      {},
    ])
  })

  it('refuses to queue an agent for a starter that is no longer active', async () => {
    mockInactiveActorIds.add('user-1')
    const em = { findOne: jest.fn(async () => null) } as unknown as EntityManager
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer

    const result = await executeActivity(em, container, {
      activityId: 'invoke',
      activityName: 'Invoke',
      activityType: 'INVOKE_AGENT',
      config: { agentId: 'a', input: {}, onResult: { alwaysAsk: true } },
      retryPolicy: { maxAttempts: 3, initialIntervalMs: 1, backoffCoefficient: 1, maxIntervalMs: 1 },
    }, makeContext())

    expect(result).toMatchObject({
      success: false,
      retryCount: 1,
      error: expect.stringContaining('has no active staff account'),
    })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('refuses to queue an event-triggered activity without a workflow definition grant', async () => {
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer
    const context = makeContext()
    context.workflowInstance.metadata = {
      initiatedBy: 'trigger:deal-created',
      labels: { trigger_id: 'deal-created' },
    }

    await expect(executeInvokeAgent(
      { agentId: 'a', input: {}, onResult: { alwaysAsk: true } },
      context,
      container,
    )).rejects.toMatchObject({
      code: INVOKE_AGENT_TRIGGER_GRANT_REQUIRED,
      message: INVOKE_AGENT_TRIGGER_GRANT_FALLBACK,
    })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('carries the step callSettings including reasoningEffort on the job and omits them when the step declares none', async () => {
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer
    await executeInvokeAgent(
      {
        agentId: 'claims.liability.policy_check',
        input: {},
        onResult: { alwaysAsk: true },
        callSettings: { temperature: 0, seed: 9, reasoningEffort: 'medium' },
      },
      makeContext(),
      container,
    )
    await executeInvokeAgent(
      { agentId: 'claims.liability.policy_check', input: {}, onResult: { alwaysAsk: true } },
      makeContext(),
      container,
    )
    const [withSettings] = enqueueMock.mock.calls[0] as [WorkflowActivityJobInvokeAgent]
    const [withoutSettings] = enqueueMock.mock.calls[1] as [WorkflowActivityJobInvokeAgent]
    expect(withSettings.callSettings).toEqual({ temperature: 0, seed: 9, reasoningEffort: 'medium' })
    expect(withoutSettings).not.toHaveProperty('callSettings')
  })

  it('passes callSettings including reasoningEffort to the bridge on the inline parallel-branch path', async () => {
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'research', data: {} })
    const container = {
      resolve: jest.fn((name: string) => (name === 'agentWorkflowBridge' ? { invokeAgentForWorkflow } : {})),
    } as unknown as AwilixContainer
    await executeInvokeAgent(
      { agentId: 'a', input: {}, onResult: { alwaysAsk: true }, callSettings: { topK: 40, reasoningEffort: 'low' } },
      { ...makeContext(), branchInstanceId: 'branch-1' },
      container,
    )
    expect(enqueueMock).not.toHaveBeenCalled()
    const [args] = invokeAgentForWorkflow.mock.calls[0] as [{ ctx: Record<string, unknown> }]
    expect(args.ctx.callSettings).toEqual({ topK: 40, reasoningEffort: 'low' })
    expect(args.ctx.tenantId).toBe(tenantId)
    expect(args.ctx.organizationId).toBe(organizationId)
  })

  it.each([
    ['providerOptions', { providerOptions: { openai: { store: true } } }],
    ['an unknown key', { notASetting: 1 }],
    ['an out-of-range temperature', { temperature: 5 }],
    ['an unsupported reasoningEffort', { reasoningEffort: 'ultra' }],
  ])('refuses a step whose callSettings carry %s, before enqueueing', async (_label, callSettings) => {
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer
    await expect(
      executeInvokeAgent(
        { agentId: 'a', input: {}, onResult: { alwaysAsk: true }, callSettings },
        makeContext(),
        container,
      ),
    ).rejects.toThrow(/INVOKE_AGENT config invalid: callSettings/)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('fails fast when agent_orchestrator is not installed', async () => {
    const container = { resolve: jest.fn(() => { throw new Error('not registered') }) } as unknown as AwilixContainer
    await expect(
      executeInvokeAgent(
        { agentId: 'a', input: {}, onResult: { autoApproveThreshold: 0 } },
        makeContext(),
        container,
      ),
    ).rejects.toThrow(/agent_orchestrator not installed/)
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})

describe('handleInvokeAgentJob (run agent off-transaction + resume)', () => {
  it('fails a previously enqueued event-triggered job carrying a trigger marker instead of a grant principal', async () => {
    const { em, container, invokeAgentForWorkflow } = makeDeps({
      id: 'instance-1',
      status: 'PAUSED',
      currentStepId: stepId,
      tenantId,
      organizationId,
    })
    em.flush = jest.fn()
    await handleInvokeAgentJob(em, container, { ...makeJob(), userId: 'trigger:deal-created' })

    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
    expect(completeWorkflowMock).toHaveBeenCalledWith(
      em, container, 'instance-1', 'FAILED', {
        error: `INVOKE_AGENT step ${stepId} failed: ${INVOKE_AGENT_TRIGGER_GRANT_FALLBACK}`,
        details: { agentId: makeJob().agentId, stepId, code: INVOKE_AGENT_TRIGGER_GRANT_REQUIRED },
      },
    )
  })

  function makeStepAttempt(status: StepInstanceStatus = 'ACTIVE') {
    return { id: 'step-instance-1', workflowInstanceId: 'instance-1', stepId, status }
  }

  function makeDeps(
    instance: Record<string, unknown> | null,
    outcome?: unknown,
    stepAttempt: Record<string, unknown> | null = makeStepAttempt(),
  ) {
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue(outcome)
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === StepInstance) return stepAttempt
        if (entity === WorkflowInstance) return instance
        return null
      }),
    } as unknown as EntityManager
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'agentWorkflowBridge') return { invokeAgentForWorkflow }
        throw new Error(`unexpected resolve(${name})`)
      }),
    } as unknown as AwilixContainer
    return { em, container, invokeAgentForWorkflow }
  }

  it('fails a queued job whose starter was deactivated after it was enqueued', async () => {
    mockInactiveActorIds.add('user-1')
    const { em, container, invokeAgentForWorkflow } = makeDeps({
      id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId,
    })
    em.flush = jest.fn()

    await handleInvokeAgentJob(em, container, makeJob())

    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(completeWorkflowMock).toHaveBeenCalledWith(
      em, container, 'instance-1', 'FAILED',
      expect.objectContaining({ error: expect.stringContaining('has no active staff account') }),
    )
  })

  it('refuses a persisted legacy actor before dispatching a previously queued agent', async () => {
    const { em, container, invokeAgentForWorkflow } = makeDeps({
      id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId,
      metadata: { initiatedBy: 'user-1', labels: { trigger_id: 'old-trigger' } },
    })

    await expect(handleInvokeAgentJob(em, container, makeJob()))
      .rejects.toThrow('Untrusted legacy event-triggered workflow identity')

    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
    expect(container.resolve).not.toHaveBeenCalled()
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('skips (idempotent) when this step attempt already resolved', async () => {
    const { em, container, invokeAgentForWorkflow } = makeDeps(
      { id: 'instance-1', currentStepId: 'next_step', status: 'RUNNING', tenantId, organizationId },
      undefined,
      makeStepAttempt('COMPLETED'),
    )
    await handleInvokeAgentJob(em, container, makeJob())
    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('still skips a duplicate delivery when a loop re-entered the SAME step id under a new attempt', async () => {
    // `currentStepId` is back on this step (a new attempt is parked there), so an
    // equality check on it would happily re-run the agent for the OLD attempt.
    const { em, container, invokeAgentForWorkflow } = makeDeps(
      { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId },
      { kind: 'research', data: {} },
      makeStepAttempt('COMPLETED'),
    )
    await handleInvokeAgentJob(em, container, makeJob())
    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('re-delivers (throws) instead of dropping when the instance has not reached the step yet', async () => {
    // Issue #5986: the job was picked up before the parking transaction became
    // visible — the instance still reads as the PREVIOUS step and the attempt row
    // does not exist yet. Dropping the job here parks the instance forever.
    const { em, container, invokeAgentForWorkflow } = makeDeps(
      { id: 'instance-1', currentStepId: 'start', status: 'RUNNING', tenantId, organizationId },
      undefined,
      null,
    )
    await expect(handleInvokeAgentJob(em, container, makeJob())).rejects.toThrow(/not visible yet/)
    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('waits for the parking transaction to commit before deciding (issue #5986)', async () => {
    // The barrier takes the same PESSIMISTIC_WRITE lock on the instance row that
    // the executor holds for the length of its transaction, so the guard below
    // never reads a pre-commit snapshot.
    let parkingCommitted = false
    const lockModes: unknown[] = []
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'research', data: { coverage: 'OC' } })
    const em = {
      isInTransaction: () => false,
      transactional: jest.fn(async (callback: (trx: EntityManager) => Promise<unknown>) => {
        const trx = {
          findOne: jest.fn(async (_entity: unknown, _where: unknown, options?: { lockMode?: unknown }) => {
            lockModes.push(options?.lockMode)
            parkingCommitted = true
            return { id: 'instance-1' }
          }),
        } as unknown as EntityManager
        return await callback(trx)
      }),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === StepInstance) return parkingCommitted ? makeStepAttempt() : null
        return parkingCommitted
          ? { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId }
          : { id: 'instance-1', currentStepId: 'start', status: 'RUNNING', tenantId, organizationId }
      }),
    } as unknown as EntityManager
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'agentWorkflowBridge') return { invokeAgentForWorkflow }
        throw new Error(`unexpected resolve(${name})`)
      }),
    } as unknown as AwilixContainer

    await handleInvokeAgentJob(em, container, makeJob())

    expect(lockModes).toEqual([LockMode.PESSIMISTIC_WRITE])
    expect(invokeAgentForWorkflow).toHaveBeenCalledTimes(1)
    expect(sendSignalMock).toHaveBeenCalledTimes(1)
  })

  it('retries (throws) before running the agent when the step has not parked yet', async () => {
    const { em, container, invokeAgentForWorkflow } = makeDeps({
      id: 'instance-1', currentStepId: stepId, status: 'RUNNING', tenantId, organizationId,
    })
    await expect(handleInvokeAgentJob(em, container, makeJob())).rejects.toThrow(/not parked yet/)
    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
  })

  it('resumes via signal for a researcher outcome', async () => {
    const { em, container, invokeAgentForWorkflow } = makeDeps(
      { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId },
      { kind: 'research', data: { coverage: 'OC' } },
    )
    await handleInvokeAgentJob(em, container, makeJob())
    expect(invokeAgentForWorkflow).toHaveBeenCalledTimes(1)
    expect(sendSignalMock).toHaveBeenCalledTimes(1)
    const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { signalName: string; payload: Record<string, unknown>; agentOutcome: string }]
    expect(options.signalName).toBe(INVOKE_AGENT_SIGNAL_NAME)
    expect(options.agentOutcome).toBe('researcher')
    expect(options.payload.disposition).toBe('researcher')
    expect(options.payload[`${stepId}_agent`]).toEqual({ coverage: 'OC' })
  })

  it('forwards the job callSettings including reasoningEffort to the bridge ctx', async () => {
    const { em, container, invokeAgentForWorkflow } = makeDeps(
      { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId },
      { kind: 'research', data: {} },
    )
    await handleInvokeAgentJob(em, container, {
      ...makeJob(),
      callSettings: { maxOutputTokens: 64, reasoningEffort: 'high' },
    })
    const [args] = invokeAgentForWorkflow.mock.calls[0] as [{ ctx: Record<string, unknown> }]
    expect(args.ctx.callSettings).toEqual({ maxOutputTokens: 64, reasoningEffort: 'high' })
    expect(args.ctx.tenantId).toBe(tenantId)
    expect(args.ctx.organizationId).toBe(organizationId)
  })

  it('resumes via signal with the proposal payload for an auto_approved outcome', async () => {
    const { em, container } = makeDeps(
      { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId },
      { kind: 'auto_approved', proposalId: 'prop-1', payload: { liabilityFlag: true } },
    )
    await handleInvokeAgentJob(em, container, makeJob())
    expect(sendSignalMock).toHaveBeenCalledTimes(1)
    const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { payload: Record<string, unknown> }]
    expect(options.payload.disposition).toBe('auto_approved')
    expect(options.payload.agentProposalId).toBe('prop-1')
    expect(options.payload.proposalPayload).toEqual({ liabilityFlag: true })
  })

  it('keeps outcome routing metadata when outputMapping replaces the visible payload', async () => {
    const { em, container } = makeDeps(
      { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId },
      { kind: 'research', data: { coverage: 'OC' } },
    )

    await handleInvokeAgentJob(em, container, {
      ...makeJob(),
      outputMapping: { coverage: 'data.coverage' },
    })

    const [, , options] = sendSignalMock.mock.calls[0] as [
      unknown,
      unknown,
      { payload: Record<string, unknown>; agentOutcome: string },
    ]
    expect(options.payload).toEqual({ coverage: 'OC' })
    expect(options.agentOutcome).toBe('researcher')
  })

  it('leaves the step parked for a user_task outcome (human dispose resumes it)', async () => {
    const { em, container } = makeDeps(
      { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId },
      { kind: 'user_task', proposalId: 'prop-2' },
    )
    await handleInvokeAgentJob(em, container, makeJob())
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('fail-stops the instance (no resume, no rethrow) when the agent run throws', async () => {
    const invokeAgentForWorkflow = jest.fn().mockRejectedValue(new Error('unknown agent id "claims.liability.policy_check"'))
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === StepInstance) return makeStepAttempt()
        return { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId }
      }),
      flush: jest.fn(),
    } as unknown as EntityManager
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'agentWorkflowBridge') return { invokeAgentForWorkflow }
        throw new Error(`unexpected resolve(${name})`)
      }),
    } as unknown as AwilixContainer

    // A missing/erroring agent must NOT resume the workflow and must NOT rethrow
    // (rethrow → endless queue retry of an unwinnable job); it fails the instance.
    await expect(handleInvokeAgentJob(em, container, makeJob())).resolves.toBeUndefined()
    expect(invokeAgentForWorkflow).toHaveBeenCalledTimes(1)
    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(completeWorkflowMock).toHaveBeenCalledTimes(1)
    const [, , instanceId, status] = completeWorkflowMock.mock.calls[0]
    expect(instanceId).toBe('instance-1')
    expect(status).toBe('FAILED')
  })

  it('records the typed reason of a coded agent failure on the failed step and instance', async () => {
    const denial = Object.assign(new Error('[internal] invoker may not run agent "claims.liability.policy_check"'), {
      code: 'agent_invoke_denied',
      agentId: 'claims.liability.policy_check',
    })
    const invokeAgentForWorkflow = jest.fn().mockRejectedValue(denial)
    const stepAttempt: Record<string, unknown> = makeStepAttempt()
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === StepInstance) return stepAttempt
        return { id: 'instance-1', currentStepId: stepId, status: 'PAUSED', tenantId, organizationId }
      }),
      flush: jest.fn(),
    } as unknown as EntityManager
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'agentWorkflowBridge') return { invokeAgentForWorkflow }
        throw new Error(`unexpected resolve(${name})`)
      }),
    } as unknown as AwilixContainer

    await expect(handleInvokeAgentJob(em, container, makeJob())).resolves.toBeUndefined()
    expect(stepAttempt.status).toBe('FAILED')
    expect(stepAttempt.errorData).toMatchObject({ agentId: 'claims.liability.policy_check', code: 'agent_invoke_denied' })
    const [, , , status, result] = completeWorkflowMock.mock.calls[0]
    expect(status).toBe('FAILED')
    expect(result).toMatchObject({ details: { code: 'agent_invoke_denied' } })
  })
})

describe('workflow grant failure presentation', () => {
  it('uses the viewer translation only for the known structured error', () => {
    const translate = jest.fn(() => 'Translated grant guidance')
    const raw = 'Activity failed: ' + INVOKE_AGENT_TRIGGER_GRANT_FALLBACK

    expect(resolveWorkflowFailureMessage(raw, { code: INVOKE_AGENT_TRIGGER_GRANT_REQUIRED }, translate))
      .toBe('Translated grant guidance')
    expect(translate).toHaveBeenCalledWith(
      INVOKE_AGENT_TRIGGER_GRANT_MESSAGE_KEY,
      INVOKE_AGENT_TRIGGER_GRANT_FALLBACK,
    )
    expect(resolveWorkflowFailureMessage(raw, null, translate)).toBe(raw)
    expect(resolveWorkflowFailureMessage(raw, { code: 'agent_invoke_denied' }, translate)).toBe(raw)
    expect(resolveWorkflowFailureMessage(null, { code: INVOKE_AGENT_TRIGGER_GRANT_REQUIRED }, translate))
      .toBeNull()
    expect(translate).toHaveBeenCalledTimes(1)
  })
})

describe('unresolved agent input failure presentation', () => {
  it.each([
    'INVOKE_AGENT could not resolve the input reference "context.dealId". Check the workflow context and input mapping.',
    'INVOKE_AGENT nie może rozpoznać odwołania wejściowego "context.dealId". Sprawdź kontekst.',
  ])('uses the viewer locale for a coded server diagnostic: %s', (diagnostic) => {
    const translate = jest.fn(() => 'Przetłumaczone odwołanie "{reference}"')
    const raw = 'Activity failed after 1 attempts: ' + diagnostic
    expect(resolveWorkflowFailureMessage(raw, { code: INVOKE_AGENT_INPUT_UNRESOLVED }, translate))
      .toBe('Przetłumaczone odwołanie "context.dealId"')
    expect(resolveWorkflowFailureMessage(raw, null, translate)).toBe(raw)
    expect(resolveWorkflowFailureMessage('Unrelated failure', { code: INVOKE_AGENT_INPUT_UNRESOLVED }, translate))
      .toBe('Unrelated failure')
    expect(translate).toHaveBeenCalledTimes(1)
  })
})


describe('unresolved reference display preserves authored paths', () => {
  it('keeps quoted path characters and replacement tokens as plain data', () => {
    const reference = 'context["deal$&"]'
    const raw = `INVOKE_AGENT could not resolve the input reference "${reference}". Check input.`
    expect(resolveWorkflowFailureMessage(raw, { code: INVOKE_AGENT_INPUT_UNRESOLVED }, () => 'Reference: {reference}'))
      .toBe(`Reference: ${reference}`)
  })
})
