const mockCreateRequestContainer = jest.fn()
const mockEmitEvent = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_PROCESS_EXECUTION_QUEUE: 'agent-process-executions',
}))

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => mockEmitEvent(...args),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import handle from '../workers/process-execution-starter'
import { syncProcessSchedule } from '../lib/tasks/schedule'
import projectWorkflowProgress from '../subscribers/process-workflow-started'

function buildHarness(registrations: Record<string, unknown>) {
  const execution = {
    id: 'exec-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    processDefinitionId: 'def-1',
    workflowId: 'wf-1',
    workflowInstanceId: null,
    startEventPublishedAt: new Date(),
    status: 'running',
    input: {},
    triggeredBy: null,
    failureReason: null as string | null,
    completedAt: null as Date | null,
  }
  const definition = Object.assign(new ProcessDefinition(), {
    id: 'def-1', workflowId: 'wf-1', enabled: true, tenantId: execution.tenantId, organizationId: execution.organizationId,
  })
  const em = {
    fork: jest.fn(),
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === ProcessInstance) return execution
      if (entity === ProcessDefinition) return definition
      return null
    }),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const transactional = jest.fn(async (callback: (trx: typeof em) => Promise<unknown>) => {
    const before = { ...execution }
    try {
      const result = await callback(em)
      await em.flush()
      return result
    } catch (error) {
      Object.assign(execution, before)
      throw error
    }
  })
  Object.assign(em, { transactional })
  em.fork.mockReturnValue(em)
  const all: Record<string, unknown> = { em, ...registrations }
  const container = {
    hasRegistration: jest.fn((name: string) => name in all),
    resolve: jest.fn((name: string) => {
      if (!(name in all)) throw new Error(`Could not resolve '${name}'`)
      return all[name]
    }),
  }
  mockCreateRequestContainer.mockResolvedValue(container)
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
    if (entity === ProcessInstance && execution.status === (where as { status: string }).status) return execution as never
    if (entity === ProcessDefinition) return definition as never
    return null
  })
  return { execution, definition, em, container, transactional }
}

type HandlerArgs = Parameters<typeof handle>
const job = { payload: { executionId: 'exec-1' } } as unknown as HandlerArgs[0]
const ctx = {} as HandlerArgs[1]

describe('process-execution-starter without the workflows module (#9188)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('marks the execution failed with a readable reason instead of throwing', async () => {
    const { execution, em, container } = buildHarness({})

    await expect(handle(job, ctx)).resolves.toBeUndefined()

    expect(container.resolve).not.toHaveBeenCalledWith('workflowExecutor')
    expect(execution.status).toBe('failed')
    expect(execution.failureReason).toBe('Workflows module is not enabled')
    expect(execution.completedAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalled()
    expect(mockEmitEvent).toHaveBeenCalledWith(
      'agent_orchestrator.process.execution.failed',
      expect.objectContaining({ id: 'exec-1', status: 'failed' }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  test('starts the workflow when the executor is registered', async () => {
    const workflowExecutor = {
      startWorkflow: jest.fn().mockResolvedValue({ id: 'instance-1', version: 3, currentStepId: 'start' }),
      executeWorkflow: jest.fn().mockResolvedValue(undefined),
    }
    const { execution, container } = buildHarness({ workflowExecutor })

    await handle(job, ctx)

    expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        workflowId: 'wf-1',
        correlationKey: 'process_execution:exec-1',
        metadata: { initiatedBy: 'process:exec-1' },
        deferLifecycleEventsUntilCommit: true,
      }),
      container,
    )
    expect(workflowExecutor.executeWorkflow).toHaveBeenCalledWith(
      expect.anything(), container, 'instance-1', { initialExecutionOnly: true, userId: 'process:exec-1' },
    )
    expect(execution.workflowInstanceId).toBe('instance-1')
    expect(execution).toMatchObject({ currentStage: 'start' })
    expect(execution.status).toBe('running')
    expect(mockEmitEvent).not.toHaveBeenCalled()
  })

  test('redelivery after a definition rebind starts only the workflow captured at enqueue', async () => {
    const workflowExecutor = {
      startWorkflow: jest.fn().mockResolvedValue({ id: 'instance-1' }),
      executeWorkflow: jest.fn().mockResolvedValue(undefined),
    }
    const { execution, definition } = buildHarness({ workflowExecutor })
    definition.workflowId = 'wf-2'

    await handle(job, ctx)
    await handle(job, ctx)

    expect(workflowExecutor.startWorkflow).toHaveBeenCalledTimes(1)
    expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ workflowId: execution.workflowId }), expect.anything(),
    )
    expect(execution.workflowId).toBe('wf-1')
  })

  test('only accepts ticks matching a live slot and its registered timing, including legacy slots', async () => {
    const commandBus = { execute: jest.fn() }
    const schedulerService = { register: jest.fn(), unregister: jest.fn() }
    const { definition, container } = buildHarness({ commandBus, schedulerService })
    const first = { kind: 'schedule' as const, cron: '0 7 * * *', timezone: 'UTC', enabled: true }
    const second = { ...first, cron: '0 8 * * *' }
    definition.triggers = [first, second]
    await syncProcessSchedule(container as unknown as Parameters<typeof syncProcessSchedule>[0], definition)
    const { targetPayload } = schedulerService.register.mock.calls[1][0]
    const tick = (payload: unknown, createdAt = new Date().toISOString()) => handle({ payload, createdAt } as HandlerArgs[0], ctx)
    const legacy = { scheduledProcessDefinitionId: definition.id, scheduleId: targetPayload.scheduleId }
    expect(targetPayload.scheduleRevision).toEqual(expect.any(String))

    definition.triggers = [first, { ...second, enabled: false }]
    await tick(targetPayload)
    await tick(legacy)
    definition.triggers = [second, first]
    await tick(targetPayload)
    await tick(legacy, new Date(definition.updatedAt.getTime() - 1).toISOString())
    definition.triggers = [first, { ...second, cron: '0 9 * * *' }]
    await tick(targetPayload)
    definition.triggers = [first, { ...second, timezone: 'Europe/Warsaw' }]
    await tick(targetPayload)
    expect(commandBus.execute).not.toHaveBeenCalled()

    definition.triggers = [first, second]
    await tick({ ...targetPayload, _idempotencyKey: 'scheduler-firing' })
    await tick(legacy)
    expect(commandBus.execute).toHaveBeenCalledTimes(2)
    expect(commandBus.execute).toHaveBeenCalledWith('agent_orchestrator.processes.startExecution', expect.objectContaining({
      input: expect.objectContaining({
        triggeredBy: { kind: 'schedule', ref: targetPayload.scheduleId },
        scheduleRevision: targetPayload.scheduleRevision,
        idempotencyKey: 'scheduler-firing',
      }),
    }))
  })

  test('a delayed initial lifecycle event leaves the current stage alone', async () => {
    const resolve = jest.fn()
    await projectWorkflowProgress({ id: 'instance-1', stepId: 'start' }, { resolve })
    expect(resolve).not.toHaveBeenCalled()
  })

  test('replays kickoff of the same instance after interruption at the committed link', async () => {
    const workflowExecutor = {
      startWorkflow: jest.fn().mockResolvedValue({ id: 'instance-1', version: 3 }),
      executeWorkflow: jest.fn().mockRejectedValueOnce(new Error('interrupted after commit')).mockResolvedValue(undefined),
    }
    const { execution } = buildHarness({ workflowExecutor })

    await expect(handle(job, ctx)).rejects.toThrow('interrupted after commit')
    expect(execution.workflowInstanceId).toBe('instance-1')
    await handle(job, ctx)

    expect(workflowExecutor.startWorkflow).toHaveBeenCalledTimes(1)
    expect(workflowExecutor.executeWorkflow.mock.calls.map((call) => call[2])).toEqual(['instance-1', 'instance-1'])
  })

  test('retries a transient workflow creation error without making the projection terminal', async () => {
    const workflowExecutor = {
      startWorkflow: jest.fn().mockRejectedValueOnce(new Error('database connection lost')).mockResolvedValue({ id: 'instance-1' }),
      executeWorkflow: jest.fn().mockResolvedValue(undefined),
    }
    const { execution } = buildHarness({ workflowExecutor })

    await expect(handle(job, ctx)).rejects.toThrow('database connection lost')
    expect(execution.status).toBe('running')
    expect(execution.workflowInstanceId).toBeNull()
    expect(mockEmitEvent).not.toHaveBeenCalled()
    await handle(job, ctx)
    expect(execution.workflowInstanceId).toBe('instance-1')
  })

  test('ignores delayed jobs for a terminal execution', async () => {
    const workflowExecutor = { startWorkflow: jest.fn(), executeWorkflow: jest.fn() }
    const { execution } = buildHarness({ workflowExecutor })
    execution.status = 'completed'

    await handle(job, ctx)

    expect(workflowExecutor.startWorkflow).not.toHaveBeenCalled()
    expect(workflowExecutor.executeWorkflow).not.toHaveBeenCalled()
  })

  test('falls back to process:<executionId> when manual triggeredBy.ref is blank and trims valid refs', async () => {
    const workflowExecutor = {
      startWorkflow: jest.fn().mockResolvedValue({ id: 'instance-1', version: 1 }),
      executeWorkflow: jest.fn().mockResolvedValue(undefined),
    }
    const blankHarness = buildHarness({ workflowExecutor })
    blankHarness.execution.triggeredBy = { kind: 'manual', ref: '   ' } as never

    await handle(job, ctx)

    expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ metadata: { initiatedBy: 'process:exec-1' } }),
      blankHarness.container,
    )

    workflowExecutor.startWorkflow.mockClear()
    workflowExecutor.executeWorkflow.mockClear()

    const paddedHarness = buildHarness({ workflowExecutor })
    paddedHarness.execution.triggeredBy = { kind: 'manual', ref: '  user-42  ' } as never

    await handle(job, ctx)

    expect(workflowExecutor.startWorkflow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ metadata: { initiatedBy: 'user-42' } }),
      paddedHarness.container,
    )
  })
})
