import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { createQueue, type EnqueueOptions, type Queue, type QueuedJob } from '@open-mercato/queue'
import type { EmitOptions } from '@open-mercato/shared/modules/events'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import {
  StepInstance, UserTask, WorkflowBranchInstance, WorkflowDefinition, WorkflowEvent, WorkflowInstance,
} from '@open-mercato/core/modules/workflows/data/entities'
import { executeWorkflow, startWorkflow } from '@open-mercato/core/modules/workflows/lib/workflow-executor'
import { startProcessExecutionCommand } from '../commands/processes'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import { sweepProcessStarts, tryPublishProcessStart } from '../lib/processes/startPublication'
import { activeProcessSchedules } from '../lib/tasks/schedule'
import type { ProcessExecutionJobPayload } from '../lib/queue'
import handleStarter from '../workers/process-execution-starter'

const mockContainer = jest.fn<Promise<AwilixContainer>, []>()
const mockEnqueue = jest.fn<Promise<string>, [ProcessExecutionJobPayload, EnqueueOptions?]>()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/di/container'),
  createRequestContainer: () => mockContainer(),
}))
jest.mock('../lib/queue', () => ({
  ...jest.requireActual('../lib/queue'),
  getAgentOrchestratorQueue: () => ({ enqueue: mockEnqueue }),
}))

const clientUrl = process.env.OM_PROCESS_START_TEST_DATABASE_URL
const redisUrl = process.env.OM_QUEUE_TEST_REDIS_URL
const strategies = redisUrl ? ['local', 'async'] as const : ['local'] as const
const describeWithPostgres = clientUrl ? describe : describe.skip

describeWithPostgres.each(strategies)('process start recovery with PostgreSQL and %s queues', (strategy) => {
  let orm: MikroORM
  let schema: string
  let baseDir: string
  let starterQueue: Queue<ProcessExecutionJobPayload>
  let eventQueue: Queue<{ name: string; payload: unknown }>
  let container: AwilixContainer
  let ctx: CommandRuntimeContext
  let input: Parameters<typeof startProcessExecutionCommand.execute>[0]
  let interruptAfterEvent: boolean
  let interruptAfterStarter: boolean
  let interruptBeforeLink: boolean
  let publishedWorkflowEvents: string[]

  function queue<Payload>(): Queue<Payload> {
    const name = `test-process-start-${randomUUID()}`
    return strategy === 'local'
      ? createQueue<Payload>(name, 'local', { baseDir })
      : createQueue<Payload>(name, 'async', { connection: { url: redisUrl } })
  }

  beforeEach(async () => {
    schema = `test_process_start_${randomUUID().replaceAll('-', '')}`
    baseDir = await mkdtemp(join(tmpdir(), 'test-process-start-'))
    orm = await MikroORM.init({
      clientUrl,
      schema,
      driverOptions: { options: `-c search_path=${schema},public` },
      entities: [
        ProcessDefinition, ProcessInstance, WorkflowDefinition, WorkflowInstance, WorkflowEvent,
        StepInstance, UserTask, WorkflowBranchInstance,
      ],
    })
    await orm.schema.create()
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const workflowId = 'process-start-test'
    const definition = em.create(ProcessDefinition, {
      ...scope, workflowId, name: 'Process start test', triggers: [{ kind: 'manual' }],
    })
    em.persist(definition)
    em.persist(em.create(WorkflowDefinition, {
      ...scope, workflowId, workflowName: 'Process start test',
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [{ transitionId: 'finish', fromStepId: 'start', toStepId: 'end', trigger: 'auto', priority: 0 }],
      },
    }))
    await em.flush()
    input = { ...scope, processDefinitionId: definition.id, triggeredBy: { kind: 'manual', ref: randomUUID() }, idempotencyKey: 'request' }
    starterQueue = queue()
    eventQueue = queue()
    interruptAfterEvent = false
    interruptAfterStarter = false
    interruptBeforeLink = false
    publishedWorkflowEvents = []
    mockEnqueue.mockReset().mockImplementation(async (payload, options) => {
      const id = await starterQueue.enqueue(payload, options)
      if (interruptAfterStarter) throw new Error('starter acknowledgement lost')
      return id
    })
    container = createContainer().register({
      em: asValue(orm.em),
      eventBus: asValue({
        async emit(name: string, payload: unknown, options?: EmitOptions) {
          if (name !== 'agent_orchestrator.process.execution.started') {
            publishedWorkflowEvents.push(name)
            return
          }
          await eventQueue.enqueue({ name, payload }, options?.enqueue)
          if (interruptAfterEvent) throw new Error('event acknowledgement lost')
        },
      }),
      workflowExecutor: asValue({
        async startWorkflow(...args: Parameters<typeof startWorkflow>) {
          const instance = await startWorkflow(...args)
          if (interruptBeforeLink) throw new Error('worker interrupted before linking')
          return instance
        },
        executeWorkflow,
      }),
    })
    mockContainer.mockResolvedValue(container)
    ctx = { container, auth: null, organizationScope: null, selectedOrganizationId: input.organizationId, organizationIds: [input.organizationId] }
  }, 20_000)

  afterEach(async () => {
    try {
      for (const queue of [starterQueue, eventQueue]) {
        if (!queue) continue
        await queue.close()
        await queue.clear()
        await queue.close()
      }
    } finally {
      if (orm) {
        await orm.em.execute(`drop schema if exists "${schema}" cascade`)
        await orm.close(true)
      }
      if (baseDir) await rm(baseDir, { recursive: true, force: true })
    }
  })

  function startJob(payload: ProcessExecutionJobPayload) {
    return runWithRequestScopeContainer(container, () => handleStarter(
      { payload } as QueuedJob<ProcessExecutionJobPayload>,
      {} as Parameters<typeof handleStarter>[1],
    ))
  }

  async function drainStarter(consume: (payload: ProcessExecutionJobPayload) => Promise<void>) {
    let acknowledge!: () => void
    let reject!: (error: unknown) => void
    const handled = new Promise<void>((resolve, fail) => { acknowledge = resolve; reject = fail })
    await starterQueue.process(async (job) => {
      try {
        await consume(job.payload)
        acknowledge()
      } catch (error) {
        reject(error)
        throw error
      }
    })
    await handled
  }

  test.each(['commit', 'event acknowledgement', 'starter acknowledgement'])(
    'resumes after interruption at %s without a client retry',
    async (interruption) => {
      const em = orm.em.fork()
      let id: string
      if (interruption === 'commit') {
        const pending = em.create(ProcessInstance, {
          tenantId: input.tenantId, organizationId: input.organizationId,
          processDefinitionId: input.processDefinitionId, workflowId: 'process-start-test',
          triggeredBy: input.triggeredBy, startPublishAfter: new Date(), openedAt: new Date(),
        })
        await em.persist(pending).flush()
        id = pending.id
      } else {
        interruptAfterEvent = interruption === 'event acknowledgement'
        interruptAfterStarter = interruption === 'starter acknowledgement'
        const attempts = await Promise.all([0, 1, 2].map(() => startProcessExecutionCommand.execute(input, ctx)))
        id = attempts[0].executionId
        expect(attempts.every((attempt) => attempt.executionId === id)).toBe(true)
        expect(attempts.filter((attempt) => !attempt.deduplicated)).toHaveLength(1)
      }
      interruptAfterEvent = false
      interruptAfterStarter = false
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
      await em.nativeUpdate(ProcessInstance, { id, ...scope }, { startPublishAfter: new Date(0) })
      await tryPublishProcessStart(container, { id, ...scope, organizationId: randomUUID() })
      expect((await em.findOneOrFail(ProcessInstance, { id }, { refresh: true })).startPublishAfter).toEqual(new Date(0))
      await Promise.all([0, 1, 2].map(() => sweepProcessStarts(container, new AbortController().signal)))

      expect((await eventQueue.getJobCounts()).waiting).toBe(1)
      expect((await starterQueue.getJobCounts()).waiting).toBe(1)
      expect(await em.count(ProcessInstance, scope)).toBe(1)
      expect(await em.findOneOrFail(ProcessInstance, { id }, { refresh: true })).toMatchObject({
        startPublishAfter: null, startEventPublishedAt: expect.any(Date), starterEnqueuedAt: expect.any(Date),
      })

      await em.nativeUpdate(ProcessDefinition, { id: input.processDefinitionId, ...scope }, { workflowId: 'rebound' })
      interruptBeforeLink = true
      await expect(startJob({ executionId: id })).rejects.toThrow('worker interrupted before linking')
      expect(await em.count(WorkflowInstance, scope)).toBe(0)
      expect(await em.count(WorkflowEvent, scope)).toBe(0)
      expect(publishedWorkflowEvents).toEqual([])
      interruptBeforeLink = false

      await drainStarter(async (payload) => {
        expect(payload).toEqual({ executionId: id })
        await Promise.all([startJob(payload), startJob(payload)])
      })
      const instance = await em.findOneOrFail(WorkflowInstance, scope)
      expect(instance.status).toBe('COMPLETED')
      expect(instance.workflowId).toBe('process-start-test')
      expect(await em.count(WorkflowInstance, scope)).toBe(1)
      expect(await em.count(WorkflowEvent, { ...scope, eventType: 'WORKFLOW_STARTED' })).toBe(1)
      expect(await em.findOneOrFail(ProcessInstance, { id }, { refresh: true })).toMatchObject({
        workflowInstanceId: instance.id, triggeredBy: input.triggeredBy,
      })
    },
    15_000,
  )

  test('ignores a queued tick when the schedule is replaced between validation and admission', async () => {
    const em = orm.em.fork()
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const definition = await em.findOneOrFail(ProcessDefinition, { ...scope, id: input.processDefinitionId })
    const first = { kind: 'schedule' as const, cron: '0 7 * * *', timezone: 'UTC', enabled: true }
    const second = { ...first, cron: '0 8 * * *' }
    definition.triggers = [first, second]
    await em.flush()
    const { scheduleId, scheduleRevision } = activeProcessSchedules(definition)[0]
    const payload = {
      ...scope, scheduledProcessDefinitionId: definition.id, scheduleId, scheduleRevision, _idempotencyKey: randomUUID(),
    }
    const execute = jest.fn(async (_name: string, args: { input: typeof input }) => {
      definition.triggers = [second]
      definition.workflowId = 'rebound'
      await em.flush()
      return startProcessExecutionCommand.execute(args.input, ctx)
    })
    container.register({ commandBus: asValue({ execute }) })
    await handleStarter({ payload } as Parameters<typeof handleStarter>[0], {} as Parameters<typeof handleStarter>[1])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await em.count(ProcessInstance, scope)).toBe(0)
    expect((await starterQueue.getJobCounts()).waiting).toBe(0)
  })

  test('publishes a start that a pre-upgrade starter can consume', async () => {
    const { executionId } = await startProcessExecutionCommand.execute(input, ctx)
    const em = orm.em.fork()
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

    await drainStarter(async (payload) => {
      // Use only the old worker's payload, projection fields and executor calls.
      expect(payload).toEqual({ executionId })
      const execution = await em.findOneOrFail(ProcessInstance, {
        id: payload.executionId, ...scope, workflowInstanceId: null,
      }, { fields: ['id', 'workflowId'] })
      if (!execution.workflowId) throw new Error('[internal] Expected a workflow ID in the legacy projection')
      const instance = await startWorkflow(em, {
        ...scope, workflowId: execution.workflowId, correlationKey: `process_execution:${execution.id}`,
      })
      await em.nativeUpdate(ProcessInstance, { id: execution.id, ...scope }, { workflowInstanceId: instance.id })
      await executeWorkflow(em.fork(), container, instance.id)
    })

    expect(await em.count(WorkflowInstance, { ...scope, status: 'COMPLETED' })).toBe(1)
    expect(await em.findOneOrFail(ProcessInstance, { id: executionId, ...scope }, { refresh: true })).toMatchObject({
      starterEnqueuedAt: expect.any(Date),
      workflowInstanceId: expect.any(String),
    })
  }, 15_000)
})
