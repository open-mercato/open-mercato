import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { StepInstance, UserTask, WorkflowEvent, WorkflowInstance } from '../../data/entities'
import { claimUserTask, reassignUserTask, releaseUserTask } from '../task-handler'
import { completeWorkflow } from '../workflow-executor'
import { runTaskSlaJob } from '../task-sla'
import { logWorkflowEvent } from '../event-logger'
import { emitWorkflowsEvent } from '../../events'

jest.mock('../../events', () => ({
  ...jest.requireActual<Record<string, unknown>>('../../events'),
  emitWorkflowsEvent: jest.fn(async () => undefined),
}))
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

const describePostgres = runsAgainstPostgres ? describe : describe.skip

describePostgres('persisted workflow task transitions', () => {
  jest.setTimeout(120_000)
  let orm: MikroORM
  let database: WorkflowsPgDatabase | undefined
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }

  beforeAll(async () => {
    database = await acquireWorkflowsPgDatabase()
    orm = await MikroORM.init({
      clientUrl: database.url,
      entities: [StepInstance, UserTask, WorkflowEvent, WorkflowInstance],
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
    })
    await orm.schema.refresh()
  })

  afterAll(async () => {
    await orm?.close(true)
    await database?.release()
  })

  async function seedRun() {
    const em = orm.em.fork()
    const instance = em.create(WorkflowInstance, {
      definitionId: randomUUID(),
      workflowId: 'task-transition-fixture',
      version: 1,
      status: 'PAUSED',
      currentStepId: 'review',
      context: {},
      startedAt: new Date(),
      ...scope,
    })
    await em.persist(instance).flush()
    return instance
  }

  async function seedTask(instance: WorkflowInstance, data: Partial<UserTask> = {}) {
    const em = orm.em.fork()
    const task = em.create(UserTask, {
      workflowInstanceId: instance.id,
      stepInstanceId: randomUUID(),
      taskName: 'Review order',
      status: 'PENDING',
      ...scope,
      ...data,
    })
    await em.persist(task).flush()
    return task
  }

  test('writes and compares role arrays through reassignment, claim and release', async () => {
    const instance = await seedRun()
    const task = await seedTask(instance, { assignedToRoles: ['approver', 'reviewer'] })
    const em = orm.em.fork()
    const userId = randomUUID()

    const reassigned = await reassignUserTask(em, {
      taskId: task.id,
      userId,
      target: { assignedToRoles: ['supervisor'] },
      reason: 'Queue rotation',
      scope,
    })
    expect(reassigned).toMatchObject({ status: 'PENDING', assignedToRoles: ['supervisor'] })

    await claimUserTask(em, task.id, userId, scope, ['supervisor'])
    const managed = await em.findOneOrFail(UserTask, { id: task.id, ...scope })
    expect(managed).toMatchObject({ status: 'IN_PROGRESS', claimedBy: userId })

    await releaseUserTask(em, task.id, userId, scope)
    expect(managed).toMatchObject({ status: 'PENDING', claimedBy: null, assignedToRoles: ['supervisor'] })
    expect(await orm.em.fork().findOneOrFail(UserTask, { id: task.id, ...scope })).toMatchObject({
      status: 'PENDING',
      claimedBy: null,
      assignedToRoles: ['supervisor'],
      reassignReason: 'Queue rotation',
    })
  })

  test('retries an SLA breach after a competing assignment and emits it only once', async () => {
    const instance = await seedRun()
    const task = await seedTask(instance, { assignedTo: randomUUID() })
    const workerEm = orm.em.fork()
    const competingEm = orm.em.fork()
    const nextAssignee = randomUUID()
    const update = workerEm.nativeUpdate.bind(workerEm)
    jest.spyOn(workerEm, 'nativeUpdate').mockImplementationOnce(async (entity, where, data) => {
      await competingEm.nativeUpdate(UserTask, { id: task.id, ...scope }, { assignedTo: nextAssignee })
      return update(entity, where, data)
    })
    const container = { resolve: () => ({ logWorkflowEvent }) } as unknown as AwilixContainer
    const options = {
      userTaskId: task.id,
      stepInstanceId: task.stepInstanceId,
      workflowInstanceId: instance.id,
      phase: 'breach' as const,
      deadlineAt: new Date(Date.now() - 1_000).toISOString(),
      ...scope,
    }
    jest.mocked(emitWorkflowsEvent).mockClear()

    await expect(runTaskSlaJob(workerEm, container, options))
      .rejects.toThrow('[internal] Task SLA breach claim changed; retry required')
    expect(await orm.em.fork().findOneOrFail(UserTask, { id: task.id, ...scope })).toMatchObject({
      assignedTo: nextAssignee,
      escalatedAt: null,
    })
    expect(emitWorkflowsEvent).not.toHaveBeenCalled()
    expect(await orm.em.fork().count(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'USER_TASK_DEADLINE_BREACHED',
      ...scope,
    })).toBe(0)

    await expect(runTaskSlaJob(workerEm, container, options)).resolves.toBe('breached')
    await expect(runTaskSlaJob(workerEm, container, options)).resolves.toBe('noop')
    expect(emitWorkflowsEvent).toHaveBeenCalledTimes(1)
    expect(emitWorkflowsEvent).toHaveBeenCalledWith(
      'workflows.task.deadline_breached',
      expect.objectContaining({ taskId: task.id, assignedUserId: nextAssignee, dueDate: options.deadlineAt, ...scope }),
      { persistent: true, ...scope },
    )
    expect(await orm.em.fork().count(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'USER_TASK_DEADLINE_BREACHED',
      ...scope,
    })).toBe(1)
  })

  test('records cancellation for the returned rows while preserving completed and foreign rows', async () => {
    const instance = await seedRun()
    const pending = await seedTask(instance)
    const completed = await seedTask(instance, { status: 'COMPLETED', formData: { approved: true } })
    const foreign = await seedTask(instance, { organizationId: randomUUID() })
    const em = orm.em.fork()
    const container = { resolve: () => undefined } as unknown as AwilixContainer

    await completeWorkflow(em, container, instance.id, 'CANCELLED')

    const stored = orm.em.fork()
    expect(await stored.findOneOrFail(WorkflowInstance, { id: instance.id, ...scope })).toMatchObject({
      status: 'CANCELLED',
    })
    expect(await stored.findOneOrFail(UserTask, { id: pending.id, ...scope })).toMatchObject({ status: 'CANCELLED' })
    expect(await stored.findOneOrFail(UserTask, { id: completed.id, ...scope })).toMatchObject({
      status: 'COMPLETED',
      formData: { approved: true },
    })
    expect(await stored.findOneOrFail(UserTask, { id: foreign.id, tenantId: scope.tenantId, organizationId: foreign.organizationId }))
      .toMatchObject({ status: 'PENDING' })
    const cancelledEvents = await stored.find(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'USER_TASK_CANCELLED',
      ...scope,
    })
    expect(cancelledEvents).toEqual([
      expect.objectContaining({ eventData: expect.objectContaining({ taskId: pending.id, taskName: 'Review order' }) }),
    ])
  })

  test('claims task_sla reminders atomically in user_tasks.reminders_sent across concurrent deliveries without changing updatedAt', async () => {
    const instance = await seedRun()
    const task = await seedTask(instance, { assignedTo: randomUUID() })
    const initialTask = await orm.em.fork().findOneOrFail(UserTask, { id: task.id, ...scope })
    const initialUpdatedAtMs = initialTask.updatedAt.getTime()

    const container = { resolve: () => ({ logWorkflowEvent }) } as unknown as AwilixContainer
    const deadlineAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    const fireAt1 = new Date(Date.now() + 30 * 60 * 1000).toISOString()
    const fireAt2 = new Date(Date.now() + 60 * 60 * 1000).toISOString()

    jest.mocked(emitWorkflowsEvent).mockClear()

    // Two concurrent deliveries for fireAt1 must fire exactly once.
    const outcomes1 = await Promise.all([
      runTaskSlaJob(orm.em.fork(), container, {
        userTaskId: task.id,
        stepInstanceId: task.stepInstanceId,
        workflowInstanceId: instance.id,
        phase: 'reminder',
        deadlineAt,
        fireAt: fireAt1,
        ...scope,
      }),
      runTaskSlaJob(orm.em.fork(), container, {
        userTaskId: task.id,
        stepInstanceId: task.stepInstanceId,
        workflowInstanceId: instance.id,
        phase: 'reminder',
        deadlineAt,
        fireAt: fireAt1,
        ...scope,
      }),
    ])

    expect(outcomes1.sort()).toEqual(['noop', 'reminded'])
    expect(emitWorkflowsEvent).toHaveBeenCalledTimes(1)

    // A distinct second reminder (fireAt2) on the same task must still fire once even under concurrent delivery.
    const outcomes2 = await Promise.all([
      runTaskSlaJob(orm.em.fork(), container, {
        userTaskId: task.id,
        stepInstanceId: task.stepInstanceId,
        workflowInstanceId: instance.id,
        phase: 'reminder',
        deadlineAt,
        fireAt: fireAt2,
        ...scope,
      }),
      runTaskSlaJob(orm.em.fork(), container, {
        userTaskId: task.id,
        stepInstanceId: task.stepInstanceId,
        workflowInstanceId: instance.id,
        phase: 'reminder',
        deadlineAt,
        fireAt: fireAt2,
        ...scope,
      }),
    ])

    expect(outcomes2.sort()).toEqual(['noop', 'reminded'])
    expect(emitWorkflowsEvent).toHaveBeenCalledTimes(2)

    const refreshed = await orm.em.fork().findOneOrFail(UserTask, { id: task.id, ...scope })
    expect(Object.keys(refreshed.remindersSent ?? {}).sort()).toEqual([fireAt1, fireAt2].sort())
    // updated_at must stay untouched so optimistic locking on /reassign never sees false 409s.
    expect(refreshed.updatedAt.getTime()).toBe(initialUpdatedAtMs)
    expect(await orm.em.fork().count(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'USER_TASK_REMINDER_DUE',
      ...scope,
    })).toBe(2)
  })
})
