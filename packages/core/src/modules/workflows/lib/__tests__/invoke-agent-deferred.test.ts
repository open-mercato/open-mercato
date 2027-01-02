/**
 * Deferred INVOKE_AGENT outcome (spec 2026-12-11-workflows-invoke-agent-deferred-outcome).
 *
 * Covers the worker's envelope lifecycle (`invoking` → `pending` → cleared), the
 * inline-path refusal, and the completion service's claim/apply matrix. The
 * step-attempt row is simulated in memory so the conditional SQL statements are
 * exercised by their effect, not by string matching alone.
 */

import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'

const sendSignalMock = jest.fn<Promise<void>, [unknown, unknown, unknown]>()
const completeWorkflowMock = jest.fn<Promise<void>, [unknown, unknown, string, string, unknown?]>()
const findDefinitionForInstanceMock = jest.fn<Promise<unknown>, [unknown, unknown]>()
const reportErrorMock = jest.fn()

jest.mock('../../../auth/lib/activeStaffUser', () => ({
  resolveActiveStaffActorId: async (_em: unknown, actorId?: string | null) => actorId?.trim() || null,
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn() })),
}))

jest.mock('../signal-handler', () => ({
  sendSignal: (...args: unknown[]) => sendSignalMock(args[0], args[1], args[2]),
}))

jest.mock('../workflow-executor', () => ({
  completeWorkflow: (...args: unknown[]) =>
    completeWorkflowMock(args[0], args[1], args[2] as string, args[3] as string, args[4]),
}))

jest.mock('../find-definition', () => ({
  ...jest.requireActual('../find-definition'),
  findDefinitionForInstance: (...args: unknown[]) => findDefinitionForInstanceMock(args[0], args[1]),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import { executeInvokeAgent, INVOKE_AGENT_SIGNAL_NAME, type ActivityContext } from '../activity-executor'
import { handleInvokeAgentJob } from '../activity-worker-handler'
import {
  createWorkflowDeferredAgentCompletion,
  type DeferredInvokeAgentCompletionInput,
  type DeferredInvokeAgentResult,
} from '../invoke-agent-deferred-completion'
import {
  DEFERRED_INVOKE_AGENT_KEY,
  EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE,
  readDeferredEnvelope,
  stripDeferredEnvelope,
  summarizeDeferredEnvelope,
} from '../invoke-agent-deferred-envelope'
import { OUTCOME_TRANSITION_KIND } from '../outcome-routing'
import type { WorkflowActivityJobInvokeAgent } from '../activity-queue-types'
import { StepInstance, WorkflowInstance } from '../../data/entities'
import type { StepInstanceStatus, WorkflowInstanceStatus } from '../../data/entities'

const tenantId = 'tenant-1'
const organizationId = 'org-1'
const instanceId = 'instance-1'
const stepInstanceId = 'step-instance-1'
const stepId = 'call_customer'

type AttemptRow = {
  id: string
  workflowInstanceId: string
  stepId: string
  status: StepInstanceStatus
  outputData: Record<string, unknown> | null
  errorData?: unknown
  exitedAt?: Date
  createdAt?: Date
}

type InstanceRow = {
  id: string
  tenantId: string
  organizationId: string
  status: WorkflowInstanceStatus
  currentStepId: string
  definitionId: string
}

const RESOLVED = new Set(['COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED'])

function makeJob(overrides: Partial<WorkflowActivityJobInvokeAgent> = {}): WorkflowActivityJobInvokeAgent {
  return {
    kind: 'invoke_agent',
    workflowInstanceId: instanceId,
    stepInstanceId,
    stepId,
    signalName: INVOKE_AGENT_SIGNAL_NAME,
    agentId: 'voice.caller',
    input: { phone: '+48 600 000 000' },
    onResult: { autoApproveThreshold: 0 },
    tenantId,
    organizationId,
    userId: 'user-1',
    ...overrides,
  }
}

function hasEnvelope(row: AttemptRow): boolean {
  return !!row.outputData && DEFERRED_INVOKE_AGENT_KEY in row.outputData
}

function envelopeOf(row: AttemptRow): Record<string, unknown> {
  return (row.outputData as Record<string, Record<string, unknown>>)[DEFERRED_INVOKE_AGENT_KEY]
}

/**
 * An entity manager over one instance row and one attempt row. The SQL the
 * envelope helpers issue is interpreted against the attempt row so races can be
 * staged step by step.
 */
function makeStore(options: { instanceStatus?: WorkflowInstanceStatus; attemptStatus?: StepInstanceStatus } = {}) {
  const instance: InstanceRow = {
    id: instanceId,
    tenantId,
    organizationId,
    status: options.instanceStatus ?? 'PAUSED',
    currentStepId: stepId,
    definitionId: 'definition-1',
  }
  const attempt: AttemptRow = {
    id: stepInstanceId,
    workflowInstanceId: instanceId,
    stepId,
    status: options.attemptStatus ?? 'ACTIVE',
    outputData: null,
  }
  const statements: string[] = []

  const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
    statements.push(sql)
    if (sql.includes('jsonb_build_object')) {
      if (RESOLVED.has(attempt.status)) return []
      if (sql.includes('not jsonb_exists') && hasEnvelope(attempt)) return []
      attempt.outputData = {
        ...(attempt.outputData ?? {}),
        [DEFERRED_INVOKE_AGENT_KEY]: JSON.parse(params[0] as string),
      }
      return [{ id: attempt.id }]
    }
    if (sql.includes('jsonb_set')) {
      if (!hasEnvelope(attempt)) return []
      attempt.outputData = {
        ...(attempt.outputData ?? {}),
        [DEFERRED_INVOKE_AGENT_KEY]: { ...envelopeOf(attempt), ...JSON.parse(params[0] as string) },
      }
      return [{ id: attempt.id }]
    }
    if (sql.includes('nullif(output_data -')) {
      if (!hasEnvelope(attempt)) return []
      if (params.length === 4) {
        const storedRunId = envelopeOf(attempt).runId
        if (storedRunId !== undefined && storedRunId !== params[3]) return []
      }
      attempt.outputData = stripDeferredEnvelope(attempt.outputData) as Record<string, unknown> | null
      return [{ id: attempt.id }]
    }
    throw new Error(`unexpected SQL: ${sql}`)
  })

  const em = {
    getConnection: () => ({ execute }),
    getTransactionContext: () => undefined,
    fork: (): EntityManager => em as unknown as EntityManager,
    isInTransaction: () => false,
    transactional: jest.fn(async (callback: (trx: EntityManager) => Promise<unknown>): Promise<unknown> => (
      callback(em as unknown as EntityManager)
    )),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (where.tenantId !== undefined && where.tenantId !== tenantId) return null
      if (where.organizationId !== undefined && where.organizationId !== organizationId) return null
      if (entity === WorkflowInstance) return where.id === instance.id ? instance : null
      if (entity === StepInstance) return where.id === attempt.id ? attempt : null
      return null
    }),
    flush: jest.fn(async () => undefined),
  }

  return { em: em as unknown as EntityManager, instance, attempt, execute, statements, findOne: em.findOne }
}

function makeContainer(em: EntityManager, invokeAgentForWorkflow?: jest.Mock) {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'agentWorkflowBridge' && invokeAgentForWorkflow) return { invokeAgentForWorkflow }
      throw new Error(`unexpected resolve(${name})`)
    }),
  } as unknown as AwilixContainer
}

function completionInput(result: DeferredInvokeAgentResult, overrides: Partial<DeferredInvokeAgentCompletionInput> = {}): DeferredInvokeAgentCompletionInput {
  return {
    tenantId,
    organizationId,
    workflowInstanceId: instanceId,
    invocationId: stepInstanceId,
    runId: 'run-1',
    result,
    ...overrides,
  }
}

function definitionWithOutcomeRoutes(...outcomes: string[]) {
  return {
    definition: {
      steps: [
        { stepId, stepName: 'Call customer', stepType: 'AUTOMATED' },
        { stepId: 'handle', stepName: 'Handle', stepType: 'USER_TASK' },
      ],
      transitions: outcomes.map((outcome) => ({
        transitionId: `t_${outcome}`,
        fromStepId: stepId,
        toStepId: 'handle',
        trigger: 'auto',
        kind: OUTCOME_TRANSITION_KIND,
        outcomeKind: outcome,
      })),
    },
  }
}

async function parkPending(store: ReturnType<typeof makeStore>, runId = 'run-1', job: WorkflowActivityJobInvokeAgent = makeJob()) {
  const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'pending', runId, expiresAt: '2026-12-11T12:00:00.000Z' })
  await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), job)
  return invokeAgentForWorkflow
}

beforeEach(() => {
  sendSignalMock.mockReset().mockResolvedValue(undefined)
  completeWorkflowMock.mockReset().mockImplementation(async () => undefined)
  findDefinitionForInstanceMock.mockReset().mockResolvedValue(definitionWithOutcomeRoutes())
  reportErrorMock.mockReset()
})

describe('worker envelope lifecycle', () => {
  it('records invoking before the bridge call, passes deferrable, then moves to pending with the run id', async () => {
    const store = makeStore()
    let envelopeDuringCall: unknown = null
    const invokeAgentForWorkflow = jest.fn(async () => {
      envelopeDuringCall = readDeferredEnvelope(store.attempt.outputData)
      return { kind: 'pending', runId: 'run-1', expiresAt: '2026-12-11T12:00:00.000Z' }
    })

    await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob())

    expect(envelopeDuringCall).toMatchObject({ version: 1, state: 'invoking', job: { agentId: 'voice.caller', stepInstanceId } })
    const [args] = invokeAgentForWorkflow.mock.calls[0] as unknown as [{ ctx: Record<string, unknown> }]
    expect(args.ctx.deferrable).toBe(true)
    expect(args.ctx.invocationId).toBe(stepInstanceId)
    const envelope = readDeferredEnvelope(store.attempt.outputData)
    expect(envelope).toMatchObject({ state: 'pending', runId: 'run-1', expiresAt: '2026-12-11T12:00:00.000Z' })
    expect(envelope?.job).not.toHaveProperty('input')
    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(completeWorkflowMock).not.toHaveBeenCalled()
  })

  it('clears the envelope on a synchronous outcome and resumes as before', async () => {
    const store = makeStore()
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'research', data: { coverage: 'OC' } })

    await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob())

    expect(store.attempt.outputData).toBeNull()
    expect(sendSignalMock).toHaveBeenCalledTimes(1)
  })

  it('clears the envelope when the attempt is routed to a human', async () => {
    const store = makeStore()
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'user_task', proposalId: 'prop-1' })

    await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob())

    expect(hasEnvelope(store.attempt)).toBe(false)
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('clears the envelope when the agent fails and fail-stops', async () => {
    const store = makeStore()
    const invokeAgentForWorkflow = jest.fn().mockRejectedValue(new Error('agent failed'))

    await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob())

    expect(hasEnvelope(store.attempt)).toBe(false)
    expect(store.attempt.status).toBe('FAILED')
    expect(completeWorkflowMock).toHaveBeenCalledWith(store.em, expect.anything(), instanceId, 'FAILED', expect.anything())
  })

  it('does not run the agent when the attempt resolved before the envelope could be written', async () => {
    const store = makeStore()
    const invokeAgentForWorkflow = jest.fn()
    store.execute.mockImplementationOnce(async () => [])

    await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob())

    expect(invokeAgentForWorkflow).not.toHaveBeenCalled()
  })

  it('never rethrows once the external run started, even when the pending write fails', async () => {
    const store = makeStore()
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'pending', runId: 'run-1' })
    const failure = new Error('connection reset')
    store.execute.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('jsonb_set')) throw failure
      store.attempt.outputData = { [DEFERRED_INVOKE_AGENT_KEY]: JSON.parse(params[0] as string) }
      return [{ id: stepInstanceId }]
    })

    await expect(
      handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob()),
    ).resolves.toBeUndefined()
    expect(reportErrorMock).toHaveBeenCalledWith(failure, expect.objectContaining({ module: 'workflows' }))
    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(completeWorkflowMock).not.toHaveBeenCalled()
  })

  it('does not offer deferral to an entity manager that cannot record the envelope', async () => {
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'pending', runId: 'run-1' })
    const attempt = { id: stepInstanceId, workflowInstanceId: instanceId, stepId, status: 'ACTIVE' as StepInstanceStatus }
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === StepInstance) return attempt
        return { id: instanceId, currentStepId: stepId, status: 'PAUSED', tenantId, organizationId }
      }),
      flush: jest.fn(),
    } as unknown as EntityManager

    await handleInvokeAgentJob(em, makeContainer(em, invokeAgentForWorkflow), makeJob())

    const [args] = invokeAgentForWorkflow.mock.calls[0] as [{ ctx: Record<string, unknown> }]
    expect(args.ctx).not.toHaveProperty('deferrable')
    expect(attempt.status).toBe('FAILED')
    const [, , , status, result] = completeWorkflowMock.mock.calls[0]
    expect(status).toBe('FAILED')
    expect(result).toMatchObject({ details: { code: EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE } })
  })

  it('drops its own outcome when a completion already claimed the attempt', async () => {
    const store = makeStore()
    const invokeAgentForWorkflow = jest.fn(async () => {
      store.attempt.outputData = null
      return { kind: 'research', data: {} }
    })

    await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob())

    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(completeWorkflowMock).not.toHaveBeenCalled()
  })
})

describe('inline (parallel-branch) path', () => {
  it('never offers deferral and fails with external_runtime_not_deferrable on a pending answer', async () => {
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'pending', runId: 'run-1' })
    const container = {
      resolve: jest.fn((name: string) => (name === 'agentWorkflowBridge' ? { invokeAgentForWorkflow } : {})),
    } as unknown as AwilixContainer
    const context: ActivityContext = {
      workflowInstance: {
        id: instanceId,
        tenantId,
        organizationId,
        currentStepId: stepId,
        metadata: { initiatedBy: 'user-1' },
      } as unknown as ActivityContext['workflowInstance'],
      workflowContext: {},
      stepContext: { stepId },
      stepInstanceId,
      branchInstanceId: 'branch-1',
      userId: 'user-1',
    }

    await expect(
      executeInvokeAgent({ agentId: 'voice.caller', input: {}, onResult: { alwaysAsk: true } }, context, container),
    ).rejects.toMatchObject({ code: EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE })
    const [args] = invokeAgentForWorkflow.mock.calls[0] as [{ ctx: Record<string, unknown> }]
    expect(args.ctx).not.toHaveProperty('deferrable')
  })
})

describe('workflowDeferredAgentCompletion', () => {
  it.each<[string, DeferredInvokeAgentResult, Record<string, string>, Record<string, unknown>, string]>([
    ['research', { kind: 'research', data: { verdict: 'ok' } }, { verdict: 'data.verdict' }, { verdict: 'ok' }, 'researcher'],
    [
      'auto_approved',
      { kind: 'auto_approved', proposalId: 'prop-1', payload: { amount: 5 } },
      { amount: 'proposalPayload.amount' },
      { amount: 5 },
      'approved',
    ],
    [
      'none_proposed',
      { kind: 'none_proposed', proposalId: 'prop-2', payload: { reason: 'nothing' } },
      { reason: 'proposalPayload.reason' },
      { reason: 'nothing' },
      'researcher',
    ],
    [
      'artifact',
      { kind: 'artifact', artifacts: [{ id: 'file-1' }], summary: 'transcript' },
      { files: 'artifacts' },
      { files: [{ id: 'file-1' }] },
      'researcher',
    ],
  ])('resumes a %s result with outputMapping applied', async (_label, result, outputMapping, expectedPayload, agentOutcome) => {
    const store = makeStore()
    await parkPending(store, 'run-1', makeJob({ outputMapping }))
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(service.complete(completionInput(result))).resolves.toEqual({ status: 'resumed' })

    expect(hasEnvelope(store.attempt)).toBe(false)
    expect(sendSignalMock).toHaveBeenCalledTimes(1)
    const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, Record<string, unknown>]
    expect(options).toMatchObject({
      instanceId,
      signalName: INVOKE_AGENT_SIGNAL_NAME,
      payload: expectedPayload,
      agentOutcome,
      tenantId,
      organizationId,
      userId: 'user-1',
    })
  })

  it('restores the envelope when applying the outcome throws, so a retry can complete the step', async () => {
    const store = makeStore()
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))
    sendSignalMock.mockRejectedValueOnce(new Error('signal store unavailable'))
    findDefinitionForInstanceMock.mockResolvedValue({ definition: { steps: [], transitions: [] } })

    await expect(service.complete(completionInput({ kind: 'research', data: { verdict: 'ok' } }))).rejects.toMatchObject({
      code: 'deferred_invoke_agent_not_applied',
      retryable: true,
      envelopeRestored: true,
    })
    expect(hasEnvelope(store.attempt)).toBe(true)
    expect(envelopeOf(store.attempt)).toMatchObject({ state: 'pending', runId: 'run-1' })

    await expect(service.complete(completionInput({ kind: 'research', data: { verdict: 'ok' } }))).resolves.toEqual({
      status: 'resumed',
    })
    expect(hasEnvelope(store.attempt)).toBe(false)
  })

  it('does not restore the envelope when the attempt resolved before the failure surfaced', async () => {
    const store = makeStore()
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))
    sendSignalMock.mockImplementationOnce(async () => {
      store.attempt.status = 'COMPLETED'
      throw new Error('post-claim failure')
    })
    findDefinitionForInstanceMock.mockResolvedValue({ definition: { steps: [], transitions: [] } })

    await expect(service.complete(completionInput({ kind: 'research', data: {} }))).rejects.toMatchObject({
      code: 'deferred_invoke_agent_not_applied',
      envelopeRestored: false,
    })
    expect(hasEnvelope(store.attempt)).toBe(false)
  })

  it('restores a claimed envelope if the instance cannot be reloaded and the attempt remains', async () => {
    const store = makeStore()
    await parkPending(store)
    store.findOne
      .mockResolvedValueOnce(store.instance)
      .mockResolvedValueOnce(store.attempt)
      .mockResolvedValueOnce(null)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(service.complete(completionInput({ kind: 'research', data: {} }))).resolves.toEqual({ status: 'ignored' })

    expect(store.attempt.outputData).toMatchObject({
      [DEFERRED_INVOKE_AGENT_KEY]: { state: 'pending', runId: 'run-1' },
    })
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('leaves the step parked for a user_task result', async () => {
    const store = makeStore()
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(service.complete(completionInput({ kind: 'user_task', proposalId: 'prop-9' }))).resolves.toEqual({ status: 'parked' })
    expect(hasEnvelope(store.attempt)).toBe(false)
    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(completeWorkflowMock).not.toHaveBeenCalled()
  })

  it('routes an error to the wired error handle', async () => {
    const store = makeStore()
    findDefinitionForInstanceMock.mockResolvedValue(definitionWithOutcomeRoutes('error'))
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(
      service.complete(completionInput({ kind: 'error', code: 'external_run_timeout', message: 'call timed out' })),
    ).resolves.toEqual({ status: 'resumed' })

    const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, Record<string, unknown>]
    expect(options.agentOutcome).toBe('error')
    expect(options.payload).toMatchObject({ __error: expect.objectContaining({ stepId }) })
    expect(completeWorkflowMock).not.toHaveBeenCalled()
  })

  it('fail-stops an unwired error with its code', async () => {
    const store = makeStore()
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(
      service.complete(completionInput({ kind: 'error', code: 'external_run_timeout' })),
    ).resolves.toEqual({ status: 'failed' })

    expect(store.attempt.status).toBe('FAILED')
    expect(store.attempt.errorData).toMatchObject({ code: 'external_run_timeout' })
    expect(hasEnvelope(store.attempt)).toBe(false)
    expect(completeWorkflowMock).toHaveBeenCalledWith(
      store.em,
      expect.anything(),
      instanceId,
      'FAILED',
      expect.objectContaining({ details: expect.objectContaining({ code: 'external_run_timeout' }) }),
    )
  })

  it('routes a guardrail block to its handle with the evidence reference only', async () => {
    const store = makeStore()
    findDefinitionForInstanceMock.mockResolvedValue(definitionWithOutcomeRoutes('guardrailBlocked'))
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(
      service.complete(
        completionInput({ kind: 'guardrail_blocked', evidenceRef: { phase: 'output', checkId: 'check-1', evidence: 'raw pii' } }),
      ),
    ).resolves.toEqual({ status: 'resumed' })

    const [, , options] = sendSignalMock.mock.calls[0] as [unknown, unknown, { agentOutcome: string; payload: Record<string, unknown> }]
    expect(options.agentOutcome).toBe('guardrailBlocked')
    expect(options.payload.__guardrailBlock).toEqual({ stepId, phase: 'output', checkId: 'check-1' })
  })

  it('ignores a duplicate completion', async () => {
    const store = makeStore()
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(service.complete(completionInput({ kind: 'research', data: {} }))).resolves.toEqual({ status: 'resumed' })
    await expect(service.complete(completionInput({ kind: 'research', data: {} }))).resolves.toEqual({ status: 'ignored' })
    expect(sendSignalMock).toHaveBeenCalledTimes(1)
  })

  it('ignores a completion carrying the wrong run id and keeps the envelope', async () => {
    const store = makeStore()
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(
      service.complete(completionInput({ kind: 'research', data: {} }, { runId: 'run-other' })),
    ).resolves.toEqual({ status: 'ignored' })
    expect(readDeferredEnvelope(store.attempt.outputData)).toMatchObject({ state: 'pending', runId: 'run-1' })
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('ignores a late error after the instance was cancelled and leaves it CANCELLED', async () => {
    const store = makeStore()
    await parkPending(store)
    store.instance.status = 'CANCELLED'
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(
      service.complete(completionInput({ kind: 'error', code: 'external_run_timeout' })),
    ).resolves.toEqual({ status: 'ignored' })
    expect(store.instance.status).toBe('CANCELLED')
    expect(store.attempt.status).toBe('ACTIVE')
    expect(completeWorkflowMock).not.toHaveBeenCalled()
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('ignores a completion for an attempt that is no longer the current step', async () => {
    const store = makeStore()
    await parkPending(store)
    store.instance.currentStepId = 'another_step'
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(service.complete(completionInput({ kind: 'research', data: {} }))).resolves.toEqual({ status: 'ignored' })
    expect(sendSignalMock).not.toHaveBeenCalled()
  })

  it('ignores a late completion for an attempt superseded by a newer attempt of the same step', async () => {
    const store = makeStore()
    await parkPending(store)
    store.attempt.createdAt = new Date('2026-12-11T10:00:00.000Z')
    const newerAttempt = { id: 'step-instance-newer', workflowInstanceId: instanceId, stepId, status: 'ACTIVE' }
    const findOne = store.em.findOne as unknown as jest.Mock
    const originalFindOne = findOne.getMockImplementation()!
    findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === StepInstance && typeof where.id === 'object' && where.stepId === stepId) {
        expect(where.createdAt).toEqual({ $gt: store.attempt.createdAt })
        return newerAttempt
      }
      return originalFindOne(entity, where)
    })
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(service.complete(completionInput({ kind: 'research', data: {} }))).resolves.toEqual({ status: 'ignored' })
    expect(sendSignalMock).not.toHaveBeenCalled()
    expect(hasEnvelope(store.attempt)).toBe(true)
  })

  it('ignores a completion from another tenant or organization', async () => {
    const store = makeStore()
    await parkPending(store)
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(
      service.complete(completionInput({ kind: 'research', data: {} }, { organizationId: 'org-2' })),
    ).resolves.toEqual({ status: 'ignored' })
    await expect(
      service.complete(completionInput({ kind: 'research', data: {} }, { tenantId: 'tenant-2' })),
    ).resolves.toEqual({ status: 'ignored' })
    expect(hasEnvelope(store.attempt)).toBe(true)
  })

  it('resolves a completion that arrives while the envelope is still invoking; the later pending update is a no-op', async () => {
    const store = makeStore()
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))
    let completionStatus: unknown = null
    const invokeAgentForWorkflow = jest.fn(async () => {
      expect(readDeferredEnvelope(store.attempt.outputData)?.state).toBe('invoking')
      completionStatus = await service.complete(completionInput({ kind: 'error', code: 'call_refused' }))
      return { kind: 'pending', runId: 'run-1' }
    })

    await handleInvokeAgentJob(store.em, makeContainer(store.em, invokeAgentForWorkflow), makeJob())

    expect(completionStatus).toEqual({ status: 'failed' })
    expect(store.attempt.status).toBe('FAILED')
    expect(hasEnvelope(store.attempt)).toBe(false)
    expect(completeWorkflowMock).toHaveBeenCalledTimes(1)
    expect(store.statements.filter((sql) => sql.includes('jsonb_set'))).toHaveLength(1)
  })

  it('runs the claim in a transaction and the outcome outside it', async () => {
    const store = makeStore()
    await parkPending(store)
    let insideClaim = false
    const transactional = store.em.transactional as jest.Mock
    transactional.mockClear()
    transactional.mockImplementation(async (callback: (trx: EntityManager) => Promise<unknown>) => {
      insideClaim = true
      try {
        return await callback(store.em)
      } finally {
        insideClaim = false
      }
    })
    sendSignalMock.mockImplementation(async () => {
      expect(insideClaim).toBe(false)
    })
    const service = createWorkflowDeferredAgentCompletion(makeContainer(store.em))

    await expect(service.complete(completionInput({ kind: 'research', data: {} }))).resolves.toEqual({ status: 'resumed' })
    expect(transactional).toHaveBeenCalledTimes(1)
    expect(sendSignalMock).toHaveBeenCalledTimes(1)
  })
})

describe('envelope redaction helpers', () => {
  it('strips the reserved key and summarises state and run id', () => {
    const outputData = { kept: 1, [DEFERRED_INVOKE_AGENT_KEY]: { version: 1, state: 'pending', runId: 'run-1', job: {} } }
    expect(stripDeferredEnvelope(outputData)).toEqual({ kept: 1 })
    expect(stripDeferredEnvelope({ [DEFERRED_INVOKE_AGENT_KEY]: {} })).toBeNull()
    expect(stripDeferredEnvelope({ other: true })).toEqual({ other: true })
    expect(summarizeDeferredEnvelope(outputData)).toEqual({ state: 'pending', runId: 'run-1' })
    expect(summarizeDeferredEnvelope({ other: true })).toBeNull()
    expect(summarizeDeferredEnvelope(null)).toBeNull()
  })
})
