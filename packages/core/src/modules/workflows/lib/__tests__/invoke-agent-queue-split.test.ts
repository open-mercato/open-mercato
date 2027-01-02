/**
 * INVOKE_AGENT queue-split tests (performance hardening Phase 1).
 *
 * Covers the dedicated 'workflow-invoke-agent' queue: `executeInvokeAgent`
 * enqueues there (not on 'workflow-activities'), the new dedicated worker
 * delegates invoke_agent jobs to `handleInvokeAgentJob`, and the old
 * workflow-activities worker keeps a drain bridge for pre-cutover jobs.
 */

import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import type { QueuedJob, JobContext } from '@open-mercato/queue'

const enqueueMocksByQueueName = new Map<string, jest.Mock>()
const createModuleQueueMock = jest.fn((name: string) => {
  let enqueue = enqueueMocksByQueueName.get(name)
  if (!enqueue) {
    enqueue = jest.fn().mockResolvedValue(`job-${name}`)
    enqueueMocksByQueueName.set(name, enqueue)
  }
  return { enqueue }
})

// The worker reports the skip through the structured-logging facade, not a raw
// `console.warn`, so the assertion has to observe the facade.
const loggerWarnMock = jest.fn()
jest.mock('../../../auth/lib/activeStaffUser', () => ({
  resolveActiveStaffActorId: async (_em: unknown, actorId?: string | null) => actorId?.trim() || null,
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const stub = {
    warn: (...args: unknown[]) => loggerWarnMock(...args),
    info: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: () => stub,
  }
  return { createLogger: () => stub }
})

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: (name: string, options?: { concurrency?: number }) =>
    createModuleQueueMock(name, options),
}))

const handleInvokeAgentJobMock = jest.fn<Promise<void>, [unknown, unknown, unknown, unknown]>()

jest.mock('../activity-worker-handler', () => ({
  ...jest.requireActual('../activity-worker-handler'),
  handleInvokeAgentJob: (...args: unknown[]) =>
    handleInvokeAgentJobMock(args[0], args[1], args[2], args[3]),
  resumeParentAfterSubWorkflow: jest.fn(),
}))

import {
  executeInvokeAgent,
  INVOKE_AGENT_SIGNAL_NAME,
  type ActivityContext,
} from '../activity-executor'
import {
  WORKFLOW_ACTIVITIES_QUEUE_NAME,
  WORKFLOW_INVOKE_AGENT_QUEUE_NAME,
  type WorkflowActivityJob,
  type WorkflowActivityJobInvokeAgent,
} from '../activity-queue-types'
import invokeAgentWorkerHandle, {
  metadata as invokeAgentWorkerMetadata,
} from '../../workers/workflow-invoke-agent.worker'
import activitiesWorkerHandle from '../../workers/workflow-activities.worker'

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
      metadata: { initiatedBy: 'user-1' },
    } as any,
    workflowContext: {},
    stepContext: { stepId },
    stepInstanceId: 'step-instance-1',
    userId: 'user-1',
  }
}

function makeInvokeAgentPayload(): WorkflowActivityJobInvokeAgent {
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

function makeQueuedJob(payload: WorkflowActivityJob): QueuedJob<WorkflowActivityJob> {
  return { id: 'queued-job-1', payload, createdAt: new Date().toISOString() }
}

type HandlerContext = JobContext & { resolve: <T = unknown>(name: string) => T }

function makeWorkerCtx(queueName: string): { ctx: HandlerContext; em: EntityManager } {
  const em = { findOne: jest.fn() } as unknown as EntityManager
  const ctx = {
    jobId: 'queued-job-1',
    attemptNumber: 1,
    queueName,
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      throw new Error(`unexpected resolve(${name})`)
    }),
  } as unknown as HandlerContext
  return { ctx, em }
}

beforeEach(() => {
  for (const enqueue of enqueueMocksByQueueName.values()) enqueue.mockClear()
  handleInvokeAgentJobMock.mockReset().mockResolvedValue(undefined)
})

describe('executeInvokeAgent queue routing', () => {
  it('enqueues to the dedicated workflow-invoke-agent queue and still parks the step', async () => {
    const container = { resolve: jest.fn(() => ({})) } as unknown as AwilixContainer

    const result = await executeInvokeAgent(
      { agentId: 'claims.liability.policy_check', input: { orderId: 'claim-1' }, onResult: { autoApproveThreshold: 0 } },
      makeContext(),
      container,
    )

    const createdQueueNames = createModuleQueueMock.mock.calls.map(([name]) => name)
    expect(createdQueueNames).toContain(WORKFLOW_INVOKE_AGENT_QUEUE_NAME)

    const invokeAgentEnqueue = enqueueMocksByQueueName.get(WORKFLOW_INVOKE_AGENT_QUEUE_NAME)
    expect(invokeAgentEnqueue).toBeDefined()
    expect(invokeAgentEnqueue).toHaveBeenCalledTimes(1)
    const [job] = invokeAgentEnqueue!.mock.calls[0] as [WorkflowActivityJobInvokeAgent]
    expect(job.kind).toBe('invoke_agent')
    expect(job.agentId).toBe('claims.liability.policy_check')
    expect(job.signalName).toBe(INVOKE_AGENT_SIGNAL_NAME)

    const activitiesEnqueue = enqueueMocksByQueueName.get(WORKFLOW_ACTIVITIES_QUEUE_NAME)
    if (activitiesEnqueue) expect(activitiesEnqueue).not.toHaveBeenCalled()

    expect(result).toMatchObject({
      kind: 'pending_agent',
      __park: { signalName: INVOKE_AGENT_SIGNAL_NAME },
    })
  })
})

describe('workflow-invoke-agent worker', () => {
  it('declares the dedicated queue in its metadata', () => {
    expect(invokeAgentWorkerMetadata.queue).toBe(WORKFLOW_INVOKE_AGENT_QUEUE_NAME)
    expect(invokeAgentWorkerMetadata.id).toBe('workflows:workflow-invoke-agent')
  })

  it('delegates invoke_agent jobs to handleInvokeAgentJob', async () => {
    const payload = makeInvokeAgentPayload()
    const { ctx, em } = makeWorkerCtx(WORKFLOW_INVOKE_AGENT_QUEUE_NAME)

    await invokeAgentWorkerHandle(makeQueuedJob(payload), { ...ctx, attemptNumber: 3 })

    expect(handleInvokeAgentJobMock).toHaveBeenCalledTimes(1)
    const [passedEm, , passedPayload] = handleInvokeAgentJobMock.mock.calls[0]
    expect(passedEm).toBe(em)
    expect(passedPayload).toBe(payload)
    expect(handleInvokeAgentJobMock.mock.calls[0][3]).toEqual({ attemptNumber: 3, maxAttempts: 3 })
  })

  it('warns and skips (no throw) on a non-invoke_agent job kind', async () => {
    loggerWarnMock.mockClear()
    const timerPayload: WorkflowActivityJob = {
      kind: 'timer',
      workflowInstanceId: 'instance-1',
      stepInstanceId: 'step-instance-1',
      tenantId,
      organizationId,
      fireAt: new Date().toISOString(),
    }
    const { ctx } = makeWorkerCtx(WORKFLOW_INVOKE_AGENT_QUEUE_NAME)

    await expect(invokeAgentWorkerHandle(makeQueuedJob(timerPayload), ctx)).resolves.toBeUndefined()

    expect(handleInvokeAgentJobMock).not.toHaveBeenCalled()
    expect(loggerWarnMock).toHaveBeenCalledTimes(1)
    expect(String(loggerWarnMock.mock.calls[0][0])).toContain('unexpected kind')
  })
})

describe('workflow-activities worker drain bridge', () => {
  it.each(['PAUSED', 'FORKED'])('runs the queued agent through the real dispatcher for a %s instance', async status => {
    const payload = makeInvokeAgentPayload()
    const { ctx, em } = makeWorkerCtx(WORKFLOW_ACTIVITIES_QUEUE_NAME)
    const findOne = em.findOne as jest.Mock
    findOne.mockResolvedValueOnce({ id: payload.workflowInstanceId, tenantId, organizationId, status })
      .mockResolvedValueOnce({ id: payload.stepInstanceId, stepId, status: 'ACTIVE', branchInstanceId: status === 'FORKED' ? 'branch-1' : null })
      .mockResolvedValueOnce({ id: 'branch-1', currentStepId: stepId, status: 'PAUSED' })
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'user_task', proposalId: 'proposal' })
    const container = { resolve: () => ({ invokeAgentForWorkflow }) } as unknown as AwilixContainer

    await activitiesWorkerHandle(makeQueuedJob(payload), { ...ctx, container })

    expect(findOne).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ id: payload.workflowInstanceId, tenantId, organizationId }))
    if (status === 'FORKED') {
      expect(findOne).toHaveBeenNthCalledWith(3, expect.anything(), {
        id: 'branch-1', workflowInstanceId: payload.workflowInstanceId, tenantId, organizationId,
        currentStepId: stepId, status: 'PAUSED',
      })
    }
    expect(invokeAgentForWorkflow).toHaveBeenCalledTimes(1)
    expect(invokeAgentForWorkflow).toHaveBeenCalledWith({
      agentId: payload.agentId, input: payload.input, onResult: payload.onResult,
      ctx: expect.objectContaining({ workflowInstanceId: payload.workflowInstanceId, invocationId: payload.stepInstanceId, stepId }),
    })
  })

  it('skips an agent job belonging to a replaced fork generation', async () => {
    const payload = makeInvokeAgentPayload()
    const { ctx, em } = makeWorkerCtx(WORKFLOW_ACTIVITIES_QUEUE_NAME)
    const findOne = em.findOne as jest.Mock
    findOne.mockResolvedValueOnce({
      id: payload.workflowInstanceId, tenantId, organizationId, status: 'FORKED',
      metadata: { activeFork: { generationId: 'new', forkStepId: 'fork', branchIds: ['new-branch'] } },
    }).mockResolvedValueOnce({ id: payload.stepInstanceId, stepId, status: 'ACTIVE', branchInstanceId: 'old-branch' })
    const resolve = jest.fn()
    await activitiesWorkerHandle(makeQueuedJob(payload), { ...ctx, container: { resolve } as unknown as AwilixContainer })
    expect(findOne).toHaveBeenCalledTimes(2)
    expect(resolve).not.toHaveBeenCalled()
  })
})
