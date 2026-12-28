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
import { Migration20261226220000_workflows } from '../../migrations/Migration20261226220000_workflows'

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
    const fireAt1 = new Date(Date.now() - 2 * 60 * 1000).toISOString()
    const fireAt2 = new Date(Date.now() - 60 * 1000).toISOString()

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

  test('preserves event-only reminder history across upgrade while allowing a new reminder slot', async () => {
    const instance = await seedRun()
    const task = await seedTask(instance, { assignedTo: randomUUID() })
    const originalUpdatedAt = task.updatedAt.getTime()
    const deadlineAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    const previousFireAt = new Date(Date.now() - 2 * 60 * 1000).toISOString()
    const nextFireAt = new Date(Date.now() - 60 * 1000).toISOString()
    const container = { resolve: () => ({ logWorkflowEvent }) } as unknown as AwilixContainer
    await logWorkflowEvent(orm.em.fork(), {
      workflowInstanceId: instance.id,
      stepInstanceId: task.stepInstanceId,
      eventType: 'USER_TASK_REMINDER_DUE',
      eventData: { taskId: task.id, fireAt: previousFireAt },
      ...scope,
    })
    await logWorkflowEvent(orm.em.fork(), {
      workflowInstanceId: instance.id,
      stepInstanceId: task.stepInstanceId,
      eventType: 'USER_TASK_REMINDER_DUE',
      eventData: { taskId: task.id, fireAt: nextFireAt },
      tenantId: scope.tenantId,
      organizationId: randomUUID(),
    })
    const options = {
      userTaskId: task.id,
      stepInstanceId: task.stepInstanceId,
      workflowInstanceId: instance.id,
      phase: 'reminder' as const,
      deadlineAt,
      ...scope,
    }
    jest.mocked(emitWorkflowsEvent).mockClear()

    await expect(runTaskSlaJob(orm.em.fork(), container, {
      ...options,
      fireAt: previousFireAt,
    })).resolves.toBe('noop')
    expect(emitWorkflowsEvent).not.toHaveBeenCalled()

    await expect(runTaskSlaJob(orm.em.fork(), container, {
      ...options,
      fireAt: nextFireAt,
    })).resolves.toBe('reminded')
    await expect(runTaskSlaJob(orm.em.fork(), container, {
      ...options,
      fireAt: previousFireAt,
    })).resolves.toBe('noop')

    const stored = await orm.em.fork().findOneOrFail(UserTask, { id: task.id, ...scope })
    expect(stored.updatedAt.getTime()).toBe(originalUpdatedAt)
    expect(Object.keys(stored.remindersSent ?? {})).toEqual([nextFireAt])
    expect(emitWorkflowsEvent).toHaveBeenCalledTimes(1)
    expect(await orm.em.fork().count(WorkflowEvent, {
      workflowInstanceId: instance.id,
      stepInstanceId: task.stepInstanceId,
      eventType: 'USER_TASK_REMINDER_DUE',
      ...scope,
    })).toBe(2)
  })

  test('Migration20261226220000_workflows up -> down -> up round-trips user_tasks.reminders_sent cleanly on existing rows', async () => {
    const collectMigrationSql = async (direction: 'up' | 'down'): Promise<string[]> => {
      const migration = Object.create(
        Migration20261226220000_workflows.prototype,
      ) as Migration20261226220000_workflows
      const statements: string[] = []
      Object.defineProperty(migration, 'addSql', {
        value: (sql: string) => {
          statements.push(sql)
        },
      })
      await migration[direction]()
      return statements
    }

    const upSql = await collectMigrationSql('up')
    const downSql = await collectMigrationSql('down')
    expect(upSql.length).toBeGreaterThan(0)
    expect(downSql.length).toBeGreaterThan(0)

    const schema = `wf_mig_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const readColumn = async (trx: ReturnType<typeof orm.em.fork>) => {
      const rows = await trx.getConnection().execute<Array<{ data_type: string; is_nullable: string }>>(
        `select data_type, is_nullable
           from information_schema.columns
          where table_schema = ? and table_name = 'user_tasks' and column_name = 'reminders_sent'`,
        [schema],
        'all',
        trx.getTransactionContext(),
      )
      return rows[0] ?? null
    }

    await orm.em.fork().transactional(async (trx) => {
      const conn = trx.getConnection()
      const ctx = trx.getTransactionContext()
      await conn.execute(`create schema "${schema}"`, [], 'run', ctx)
      await conn.execute(`set local search_path to "${schema}"`, [], 'run', ctx)
      await conn.execute(
        `create table user_tasks (like public.user_tasks including defaults)`,
        [],
        'run',
        ctx,
      )
      await conn.execute(`alter table user_tasks drop column reminders_sent`, [], 'run', ctx)

      // Seed a pre-migration row to prove additive up() preserves existing rows with null reminders_sent.
      const existingTaskId = randomUUID()
      await conn.execute(
        `insert into user_tasks (id, workflow_instance_id, step_instance_id, task_name, status, assignee_kind, tenant_id, organization_id, created_at, updated_at)
         values (?, ?, ?, 'Pre-migration task', 'PENDING', 'user', ?, ?, now(), now())`,
        [existingTaskId, randomUUID(), randomUUID(), scope.tenantId, scope.organizationId],
        'run',
        ctx,
      )

      expect(await readColumn(trx)).toBeNull()

      for (const sql of upSql) {
        await conn.execute(sql, [], 'run', ctx)
      }
      expect(await readColumn(trx)).toEqual({ data_type: 'jsonb', is_nullable: 'YES' })
      const afterUpRows = await conn.execute<Array<{ reminders_sent: unknown }>>(
        `select reminders_sent from user_tasks where id = ?`,
        [existingTaskId],
        'all',
        ctx,
      )
      expect(afterUpRows).toEqual([{ reminders_sent: null }])

      for (const sql of downSql) {
        await conn.execute(sql, [], 'run', ctx)
      }
      expect(await readColumn(trx)).toBeNull()

      for (const sql of upSql) {
        await conn.execute(sql, [], 'run', ctx)
      }
      expect(await readColumn(trx)).toEqual({ data_type: 'jsonb', is_nullable: 'YES' })

      await conn.execute(`drop schema "${schema}" cascade`, [], 'run', ctx)
    })
  })
})
