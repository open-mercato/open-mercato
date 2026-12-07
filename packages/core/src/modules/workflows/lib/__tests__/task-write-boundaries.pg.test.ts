import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import type { AwilixContainer } from 'awilix'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { POST as reassignTask } from '../../api/tasks/[id]/reassign/route'
import { reassignUserTask } from '../task-handler'
import { runTaskSlaJob } from '../task-sla'
import { completeWorkflow, executeWorkflow } from '../workflow-executor'
import { SLA_BREACH_TRANSITION_KIND } from '../breach-routing'
import { WorkflowDefinition, WorkflowInstance, WorkflowBranchInstance, WorkflowEvent, StepInstance, UserTask } from '../../data/entities'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveOrganizationScopeForRequest: jest.fn() }))
jest.mock('../../events', () => ({
  ...jest.requireActual<typeof import('../../events')>('../../events'),
  emitWorkflowsEvent: jest.fn(async () => undefined),
}))

const tenantId = randomUUID()
const organizationId = randomUUID()
const userId = randomUUID()
const scope = { tenantId, organizationId }
const maybe = runsAgainstPostgres ? describe : describe.skip

maybe('workflow task write boundaries against PostgreSQL', () => {
  let orm: MikroORM
  let database: WorkflowsPgDatabase | undefined
  const queryStatements: string[] = []

  beforeAll(async () => {
    database = await acquireWorkflowsPgDatabase()
    orm = await MikroORM.init({
      clientUrl: database.url,
      entities: [WorkflowDefinition, WorkflowInstance, WorkflowBranchInstance, WorkflowEvent, StepInstance, UserTask],
      metadataProvider: ReflectMetadataProvider,
      debug: ['query'],
      logger: (message) => { queryStatements.push(message) },
    })
    await orm.schema.refresh()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await database?.release()
  }, 30_000)

  async function seed() {
    const em = orm.em.fork()
    const definition = em.create(WorkflowDefinition, {
      ...scope,
      workflowId: `task_boundary_${randomUUID()}`,
      workflowName: 'Task write boundary',
      version: 1,
      definition: {
        steps: [{ stepId: 'review', stepType: 'USER_TASK', userTaskConfig: {} }, { stepId: 'end', stepType: 'END' }],
        transitions: [{ transitionId: 'breach', fromStepId: 'review', toStepId: 'end', trigger: 'auto', kind: SLA_BREACH_TRANSITION_KIND }],
      },
    } as never)
    em.persist(definition)
    await em.flush()
    const instance = em.create(WorkflowInstance, {
      ...scope, definitionId: definition.id, workflowId: definition.workflowId, version: 1,
      status: 'PAUSED', currentStepId: 'review', context: {}, startedAt: new Date(),
    } as never)
    em.persist(instance)
    await em.flush()
    const step = em.create(StepInstance, {
      ...scope, workflowInstanceId: instance.id, stepId: 'review', stepName: 'Review',
      stepType: 'USER_TASK', status: 'ACTIVE', enteredAt: new Date(),
    } as never)
    em.persist(step)
    await em.flush()
    const task = em.create(UserTask, {
      ...scope, workflowInstanceId: instance.id, stepInstanceId: step.id, taskName: 'Review',
      status: 'PENDING', assignedTo: userId, updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    } as never)
    em.persist(task)
    await em.flush()
    return { taskId: task.id, instanceId: instance.id, stepInstanceId: task.stepInstanceId, version: task.updatedAt.toISOString() }
  }

  function container(services: Record<string, unknown>): AwilixContainer {
    return { resolve: <Service>(name: string): Service => services[name] as Service } as AwilixContainer
  }

  it('returns a structured conflict to the second contender instead of overwriting the accepted reassignment', async () => {
    const fixture = await seed()
    const firstOwner = randomUUID()
    const secondOwner = randomUUID()
    let releaseFirst: () => void = () => undefined
    const mayWrite = new Promise<void>((resolve) => { releaseFirst = resolve })
    let notifyStarted: () => void = () => undefined
    const firstStarted = new Promise<void>((resolve) => { notifyStarted = resolve })
    let firstPid = 0
    let calls = 0
    const handler = {
      reassignUserTask: async (...args: Parameters<typeof reassignUserTask>) => {
        calls += 1
        if (calls === 1) {
          const [row] = await args[0].getConnection().execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
          firstPid = row.pid
          notifyStarted()
          await mayWrite
        }
        return reassignUserTask(...args)
      },
    }
    const { createRequestContainer } = jest.requireMock<{ createRequestContainer: jest.Mock }>('@open-mercato/shared/lib/di/container')
    const { getAuthFromRequest } = jest.requireMock<{ getAuthFromRequest: jest.Mock }>('@open-mercato/shared/lib/auth/server')
    const { resolveOrganizationScopeForRequest } = jest.requireMock<{ resolveOrganizationScopeForRequest: jest.Mock }>('@open-mercato/core/modules/directory/utils/organizationScope')
    getAuthFromRequest.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId, roles: [] })
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: organizationId })
    createRequestContainer.mockImplementation(async () => container({
      em: orm.em.fork(),
      taskHandler: handler,
      rbacService: { loadAcl: async () => ({ features: ['workflows.tasks.view', 'workflows.tasks.view_all'], isSuperAdmin: false }) },
      moduleConfigService: { getValue: async () => true },
    }))
    const submit = (assignedTo: string, version: string | null = fixture.version) => reassignTask(new NextRequest(`http://localhost/api/workflows/tasks/${fixture.taskId}/reassign`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : {}) },
      body: JSON.stringify({ assignedTo }),
    }), { params: { id: fixture.taskId } })
    const first = submit(firstOwner)
    let second: Promise<Response> | undefined
    try {
      await firstStarted
      second = submit(secondOwner)
      let secondSettled = false
      void second.finally(() => { secondSettled = true })
      const observer = orm.em.fork()
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [row] = await observer.getConnection().execute<Array<{ waiting: number }>>(
          'select count(*)::int as waiting from pg_stat_activity where ? = any(pg_blocking_pids(pid))', [firstPid],
        )
        if (row.waiting > 0 || secondSettled) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      releaseFirst()
      const [accepted, refused] = await Promise.all([first, second])
      expect(accepted.status).toBe(200)
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE, expectedUpdatedAt: fixture.version })
      const read = orm.em.fork()
      const task = await read.findOneOrFail(UserTask, { id: fixture.taskId, ...scope })
      expect(task.assignedTo).toBe(firstOwner)
      expect(await read.count(WorkflowEvent, { workflowInstanceId: fixture.instanceId, eventType: 'USER_TASK_REASSIGNED' })).toBe(1)
      const queryStart = queryStatements.length
      const withoutVersion = await submit(secondOwner, null)
      const queryCount = queryStatements.length - queryStart
      expect(withoutVersion.status).toBe(200)
      expect(await withoutVersion.json()).toMatchObject({ data: { assignedTo: secondOwner } })
      process.stdout.write(`Reassignment API no-header control: ${queryCount} SQL statements including transaction boundaries\n`)
    } finally {
      releaseFirst()
      await Promise.allSettled([first, ...(second ? [second] : [])])
    }
  }, 30_000)

  it('does not run transition activities when cancellation commits after the task breach write', async () => {
    const fixture = await seed()
    const exitStep = jest.fn(async () => undefined)
    const executeTransition = jest.fn(async () => ({ success: true }))
    const executeWorkflow = jest.fn(async () => undefined)
    const services = container({
      eventLogger: { logWorkflowEvent: async () => undefined },
      stepHandler: { exitStep }, transitionHandler: { executeTransition }, workflowExecutor: { executeWorkflow },
    })
    const em = orm.em.fork()
    const intercepted = new Proxy(em, {
      get(target, property, receiver) {
        if (property === 'nativeUpdate') return async (...args: Parameters<EntityManager['nativeUpdate']>) => {
          const count = await target.nativeUpdate(...args)
          if (args[0] === UserTask && (args[2] as Record<string, unknown>).status === 'ESCALATED') {
            await completeWorkflow(orm.em.fork(), services, fixture.instanceId, 'CANCELLED')
          }
          return count
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    await expect(runTaskSlaJob(intercepted, services, {
      ...scope, workflowInstanceId: fixture.instanceId, stepInstanceId: fixture.stepInstanceId,
      userTaskId: fixture.taskId, phase: 'breach', deadlineAt: '2026-01-01T00:00:00.000Z',
    })).resolves.toBe('breached')
    expect(exitStep).not.toHaveBeenCalled()
    expect(executeTransition).not.toHaveBeenCalled()
    expect(executeWorkflow).not.toHaveBeenCalled()
    const instance = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: fixture.instanceId, ...scope })
    expect(instance.status).toBe('CANCELLED')
  }, 30_000)

  it('commits the SLA transition before the real executor recovers from a failure', async () => {
    const fixture = await seed()
    const services = container({
      eventLogger: { logWorkflowEvent: async () => undefined },
      stepHandler: { exitStep: async () => undefined },
      transitionHandler: {
        executeTransition: async (em: EntityManager, _container: AwilixContainer, instance: WorkflowInstance) => {
          instance.status = 'RUNNING'
          instance.currentStepId = 'review'
          instance.metadata = { initiatedBy: 'legacy-user', labels: { trigger_id: 'legacy-trigger' } }
          await em.flush()
          return { success: true }
        },
      },
      workflowExecutor: { executeWorkflow },
    })
    await expect(runTaskSlaJob(orm.em.fork(), services, {
      ...scope, workflowInstanceId: fixture.instanceId, stepInstanceId: fixture.stepInstanceId,
      userTaskId: fixture.taskId, phase: 'breach', deadlineAt: '2026-01-01T00:00:00.000Z',
    })).resolves.toBe('breached')
    const read = orm.em.fork()
    const instance = await read.findOneOrFail(WorkflowInstance, { id: fixture.instanceId, ...scope })
    expect(instance.status).toBe('FAILED')
    expect(await read.count(WorkflowEvent, { workflowInstanceId: fixture.instanceId, eventType: 'WORKFLOW_FAILED', ...scope })).toBe(1)
  }, 15_000)

  it.each(['PAUSED', 'COMPLETED'] as const)('refreshes cancellation after the prior run lock commits %s', async (winningStatus) => {
    const fixture = await seed()
    const cancelEm = orm.em.fork()
    let notifyLoaded: () => void = () => undefined
    const loaded = new Promise<void>((resolve) => { notifyLoaded = resolve })
    const findOne = cancelEm.findOne.bind(cancelEm)
    jest.spyOn(cancelEm, 'findOne').mockImplementationOnce(async (...args) => {
      const instance = await findOne(...args)
      notifyLoaded()
      return instance
    })
    const services = container({})
    let cancellation: Promise<void> | undefined
    const newTaskId = randomUUID()
    try {
      await orm.em.fork().transactional(async (writer) => {
        const instance = await writer.findOneOrFail(WorkflowInstance, { id: fixture.instanceId, ...scope }, { lockMode: LockMode.PESSIMISTIC_WRITE })
        cancellation = completeWorkflow(cancelEm, services, fixture.instanceId, 'CANCELLED')
        void cancellation.catch(() => undefined)
        await loaded
        writer.persist(writer.create(UserTask, {
          id: newTaskId, ...scope, workflowInstanceId: fixture.instanceId,
          stepInstanceId: fixture.stepInstanceId, taskName: 'Task routed before cancellation', status: 'PENDING',
        } as never))
        instance.status = winningStatus
        await writer.flush()
      })
      if (winningStatus === 'COMPLETED') {
        await expect(cancellation).rejects.toMatchObject({ code: 'INVALID_INSTANCE_STATUS' })
      } else {
        await expect(cancellation).resolves.toBeUndefined()
      }
      const read = orm.em.fork()
      expect(await read.findOneOrFail(WorkflowInstance, { id: fixture.instanceId, ...scope }))
        .toMatchObject({ status: winningStatus === 'COMPLETED' ? 'COMPLETED' : 'CANCELLED' })
      expect(await read.findOneOrFail(UserTask, { id: newTaskId, ...scope }))
        .toMatchObject({ status: winningStatus === 'COMPLETED' ? 'PENDING' : 'CANCELLED' })
    } finally {
      await Promise.allSettled(cancellation ? [cancellation] : [])
    }
  }, 15_000)

})
