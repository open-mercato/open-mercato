/**
 * Real-PostgreSQL regression tests for issue #8693:
 * async activities completing before the transition commits
 * `WAITING_FOR_ACTIVITIES` must still resume the instance (or parallel branch)
 * into its next step / user task instead of stalling forever, and a run marked
 * FAILED during immediate reconciliation must never be resurrected by a
 * subsequent `executeWorkflow` call.
 *
 * Runs in the CI real-Postgres lane (`yarn workspace @open-mercato/core
 * test:pg-integration`), or against a throwaway database:
 *
 *   OM_WORKFLOWS_PG_URL=postgres://postgres:postgres@127.0.0.1:54391/om \
 *     yarn workspace @open-mercato/core jest async-activity-resume-race.pg
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { LockMode, MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import {
  StepInstance,
  UserTask,
  WorkflowBranchInstance,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
} from '../../data/entities'
import * as activityExecutor from '../activity-executor'
import { executeTransition } from '../transition-handler'
import { resumeBranchAfterActivities } from '../parallel-handler'
import { executeWorkflow, resumeWorkflowAfterActivities } from '../workflow-executor'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

jest.mock('../activity-executor', () => {
  const actual = jest.requireActual<typeof import('../activity-executor')>('../activity-executor')
  return {
    ...actual,
    executeActivities: jest.fn(),
  }
})

const maybe = runsAgainstPostgres ? describe : describe.skip

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForLockWaiters(orm: MikroORM, expectedCount: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rows = await orm.em.fork().getConnection().execute<Array<{ waiting: number }>>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
    if ((rows[0]?.waiting ?? 0) >= expectedCount) return
    await sleep(15)
  }
  throw new Error(`Timed out waiting for ${expectedCount} PostgreSQL lock waiter(s)`)
}

function makeContainer(): AwilixContainer {
  const resolved: Record<string, unknown> = {}
  return {
    resolve: (key: string) => resolved[key],
    hasRegistration: (key: string) => key in resolved,
  } as unknown as AwilixContainer
}

maybe('async activity resume race against PostgreSQL (#8693)', () => {
  jest.setTimeout(120_000)
  let orm: MikroORM
  let database: WorkflowsPgDatabase | undefined

  beforeAll(async () => {
    database = await acquireWorkflowsPgDatabase()
    orm = await MikroORM.init({
      clientUrl: database.url,
      entities: [WorkflowDefinition, WorkflowInstance, WorkflowBranchInstance, StepInstance, UserTask, WorkflowEvent],
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      debug: false,
    })
    await orm.schema.refresh()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await database?.release()
  })

  beforeEach(() => {
    jest.mocked(activityExecutor.executeActivities).mockReset()
  })

  async function seedInstance(options: { status?: string; forked?: boolean } = {}) {
    const em = orm.em.fork()
    const suffix = randomUUID().slice(0, 8)
    const definition = em.create(WorkflowDefinition, {
      workflowId: `wf_async_race_${suffix}`,
      workflowName: `Async race ${suffix}`,
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          {
            stepId: 'approval',
            stepName: 'Pending Approval',
            stepType: 'USER_TASK',
            userTaskConfig: { assignedTo: USER_ID },
          },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          {
            transitionId: 'start_to_approval',
            fromStepId: 'start',
            toStepId: 'approval',
            trigger: 'auto',
            activities: [
              { activityId: 'notify_approver', activityType: 'SEND_EMAIL', async: true, config: {} },
              { activityId: 'emit_approval_requested', activityType: 'EMIT_EVENT', async: true, config: {} },
            ],
          },
          { transitionId: 'approval_to_end', fromStepId: 'approval', toStepId: 'end', trigger: 'manual' },
        ],
      },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    } as never)
    await em.persist(definition).flush()

    const instance = em.create(WorkflowInstance, {
      definitionId: definition.id,
      workflowId: definition.workflowId,
      version: 1,
      status: options.status ?? 'RUNNING',
      currentStepId: 'start',
      context: {},
      metadata: { initiatedBy: USER_ID },
      startedAt: new Date(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    } as never)
    await em.persist(instance).flush()

    let branchId: string | null = null
    if (options.forked) {
      const branch = em.create(WorkflowBranchInstance, {
        workflowInstanceId: instance.id,
        forkStepId: 'fork',
        joinStepId: 'join',
        branchKey: 'branch-a',
        status: 'ACTIVE',
        currentStepId: 'start',
        contextNamespace: {},
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never)
      await em.persist(branch).flush()
      branchId = branch.id
    }

    return { definitionId: definition.id, instanceId: instance.id, branchId }
  }

  async function commitActivityEvent(
    eventType: 'ACTIVITY_COMPLETED' | 'ACTIVITY_FAILED',
    instanceId: string,
    activityId: string,
    jobId: string,
    extra: Record<string, unknown>,
    branchInstanceId: string | null = null,
  ): Promise<void> {
    const em = orm.em.fork()
    const event = em.create(WorkflowEvent, {
      workflowInstanceId: instanceId,
      branchInstanceId,
      eventType,
      eventData: { async: true, activityId, jobId, ...extra },
      occurredAt: new Date(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    } as never)
    await em.persist(event).flush()
  }

  test('resumes into the user task when both async activities complete before the transition commits WAITING_FOR_ACTIVITIES', async () => {
    const { instanceId } = await seedInstance()
    const container = makeContainer()
    const job1 = `job-notify-${randomUUID()}`
    const job2 = `job-emit-${randomUUID()}`

    let releaseCommit!: () => void
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve })
    let writerLocked!: () => void
    const writerHasLock = new Promise<void>((resolve) => { writerLocked = resolve })

    const writerPromise = orm.em.fork().transactional(async (trx: EntityManager) => {
      const instance = await trx.findOneOrFail(
        WorkflowInstance,
        { id: instanceId },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      writerLocked()

      // Job 1 completes BEFORE WORKFLOW_WAITING_FOR_ACTIVITIES is logged.
      await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'notify_approver', job1, { output: { sent: true } })

      instance.status = 'WAITING_FOR_ACTIVITIES'
      instance.pendingTransition = {
        toStepId: 'approval',
        activityResults: [],
        timestamp: new Date(),
      }
      instance.context = {
        ...instance.context,
        _pendingAsyncActivities: [
          { activityId: 'notify_approver', jobId: job1 },
          { activityId: 'emit_approval_requested', jobId: job2 },
        ],
      }
      await trx.flush()

      const waitEvent = trx.create(WorkflowEvent, {
        workflowInstanceId: instanceId,
        eventType: 'WORKFLOW_WAITING_FOR_ACTIVITIES',
        eventData: { pendingActivities: [{ activityId: 'notify_approver', jobId: job1 }, { activityId: 'emit_approval_requested', jobId: job2 }] },
        occurredAt: new Date(),
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never)
      await trx.persist(waitEvent).flush()

      // Job 2 completes AFTER WORKFLOW_WAITING_FOR_ACTIVITIES is flushed but
      // BEFORE this transaction commits — matching #8693's exact timeline.
      await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'emit_approval_requested', job2, { output: { emitted: true } })

      await commitGate
    })

    await writerHasLock

    const worker1Settled = { done: false }
    const worker2Settled = { done: false }
    const worker1Promise = resumeWorkflowAfterActivities(orm.em.fork(), container, instanceId)
      .then(() => ({ ok: true as const }))
      .catch((err: Error) => ({ ok: false as const, message: err.message }))
      .finally(() => { worker1Settled.done = true })
    const worker2Promise = resumeWorkflowAfterActivities(orm.em.fork(), container, instanceId)
      .then(() => ({ ok: true as const }))
      .catch((err: Error) => ({ ok: false as const, message: err.message }))
      .finally(() => { worker2Settled.done = true })

    await waitForLockWaiters(orm, 2)
    expect(worker1Settled.done).toBe(false)
    expect(worker2Settled.done).toBe(false)

    releaseCommit()
    await writerPromise
    const [w1, w2] = await Promise.all([worker1Promise, worker2Promise])

    const winners = [w1, w2].filter((r) => r.ok)
    const losers = [w1, w2].filter((r) => !r.ok)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect(losers[0].ok ? '' : losers[0].message).toContain('Workflow instance not waiting for activities')

    const verifyEm = orm.em.fork()
    const finalInstance = await verifyEm.findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(finalInstance.status).toBe('PAUSED')
    expect(finalInstance.currentStepId).toBe('approval')
    expect(finalInstance.context).toMatchObject({
      notify_approver_result: { sent: true },
      emit_approval_requested_result: { emitted: true },
    })
    expect(finalInstance.context._pendingAsyncActivities).toBeUndefined()

    const tasks = await verifyEm.find(UserTask, { workflowInstanceId: instanceId })
    expect(tasks).toHaveLength(1)
    const resumedEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: instanceId,
      eventType: 'WORKFLOW_RESUMED',
    })
    expect(resumedEvents).toHaveLength(1)
  })

  test('stays WAITING_FOR_ACTIVITIES when only one of two jobs completed before commit, then resumes on the second', async () => {
    const { instanceId } = await seedInstance()
    const container = makeContainer()
    const job1 = `job-notify-${randomUUID()}`
    const job2 = `job-emit-${randomUUID()}`

    let releaseCommit!: () => void
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve })
    let writerLocked!: () => void
    const writerHasLock = new Promise<void>((resolve) => { writerLocked = resolve })

    const writerPromise = orm.em.fork().transactional(async (trx: EntityManager) => {
      const instance = await trx.findOneOrFail(
        WorkflowInstance,
        { id: instanceId },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      writerLocked()
      await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'notify_approver', job1, { output: { sent: true } })
      instance.status = 'WAITING_FOR_ACTIVITIES'
      instance.pendingTransition = { toStepId: 'approval', activityResults: [], timestamp: new Date() }
      instance.context = {
        _pendingAsyncActivities: [
          { activityId: 'notify_approver', jobId: job1 },
          { activityId: 'emit_approval_requested', jobId: job2 },
        ],
      }
      await trx.flush()
      await commitGate
    })

    await writerHasLock
    const earlyWorker = resumeWorkflowAfterActivities(orm.em.fork(), container, instanceId)
      .then(() => 'resumed')
      .catch((err: Error) => err.message)

    await waitForLockWaiters(orm, 1)
    releaseCommit()
    await writerPromise
    expect(await earlyWorker).toContain('Activities still pending')

    const midInstance = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(midInstance.status).toBe('WAITING_FOR_ACTIVITIES')
    expect(midInstance.currentStepId).toBe('start')

    await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'emit_approval_requested', job2, { output: { emitted: true } })
    await resumeWorkflowAfterActivities(orm.em.fork(), container, instanceId)

    const finalInstance = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(finalInstance.status).toBe('PAUSED')
    expect(finalInstance.currentStepId).toBe('approval')
    expect(finalInstance.context).toMatchObject({
      notify_approver_result: { sent: true },
      emit_approval_requested_result: { emitted: true },
    })
  })

  test('parallel branch resume waits for the parent instance lock and resumes exactly once across racing callers', async () => {
    const { instanceId, branchId } = await seedInstance({ status: 'FORKED', forked: true })
    expect(branchId).toBeTruthy()
    const container = makeContainer()
    const job1 = `job-b1-${randomUUID()}`
    const job2 = `job-b2-${randomUUID()}`

    let releaseCommit!: () => void
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve })
    let writerLocked!: () => void
    const writerHasLock = new Promise<void>((resolve) => { writerLocked = resolve })

    const writerPromise = orm.em.fork().transactional(async (trx: EntityManager) => {
      await trx.findOneOrFail(
        WorkflowInstance,
        { id: instanceId },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      writerLocked()

      const branch = await trx.findOneOrFail(WorkflowBranchInstance, { id: branchId! })
      await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'notify_approver', job1, { output: { sent: true } }, branchId)
      await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'emit_approval_requested', job2, { output: { emitted: true } }, branchId)
      branch.status = 'WAITING_FOR_ACTIVITIES'
      branch.pendingTransition = { toStepId: 'approval', activityResults: [], timestamp: new Date() }
      branch.contextNamespace = {
        _pendingAsyncActivities: [
          { activityId: 'notify_approver', jobId: job1 },
          { activityId: 'emit_approval_requested', jobId: job2 },
        ],
      }
      await trx.flush()
      await commitGate
    })

    await writerHasLock
    const worker1Settled = { done: false }
    const worker2Settled = { done: false }
    const branchResume1 = orm.em.fork().transactional((trx) =>
      resumeBranchAfterActivities(trx, container, instanceId, branchId!),
    ).finally(() => { worker1Settled.done = true })
    const branchResume2 = orm.em.fork().transactional((trx) =>
      resumeBranchAfterActivities(trx, container, instanceId, branchId!),
    ).finally(() => { worker2Settled.done = true })

    await waitForLockWaiters(orm, 2)
    expect(worker1Settled.done).toBe(false)
    expect(worker2Settled.done).toBe(false)

    releaseCommit()
    await writerPromise
    const [r1, r2] = await Promise.all([branchResume1, branchResume2])

    expect([r1.continueExecution, r2.continueExecution].filter(Boolean)).toHaveLength(1)
    const verifyEm = orm.em.fork()
    const finalBranch = await verifyEm.findOneOrFail(WorkflowBranchInstance, { id: branchId! })
    expect(finalBranch.status).toBe('PAUSED')
    expect(finalBranch.currentStepId).toBe('approval')
    expect(finalBranch.contextNamespace).toMatchObject({
      notify_approver_result: { sent: true },
      emit_approval_requested_result: { emitted: true },
    })
    expect(finalBranch.contextNamespace?._pendingAsyncActivities).toBeUndefined()
    expect(await verifyEm.find(UserTask, { workflowInstanceId: instanceId, branchInstanceId: branchId! })).toHaveLength(1)
  })

  test('unlocked executeTransition reconciles immediately when all jobs finished before flush, and keeps waiting otherwise', async () => {
    const container = makeContainer()

    // Case 1: both jobs finish and attempt resume during executeActivities (before flush).
    {
      const { instanceId } = await seedInstance()
      const job1 = `job-u1-${randomUUID()}`
      const job2 = `job-u2-${randomUUID()}`
      jest.mocked(activityExecutor.executeActivities).mockImplementationOnce(async () => {
        await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'notify_approver', job1, { output: { sent: true } })
        await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'emit_approval_requested', job2, { output: { emitted: true } })
        // Simulates workers attempting resume against the still-RUNNING row.
        await expect(resumeWorkflowAfterActivities(orm.em.fork(), container, instanceId))
          .rejects.toThrow('Workflow instance not waiting for activities')
        return [
          { activityId: 'notify_approver', activityType: 'SEND_EMAIL', success: true, async: true, jobId: job1, retryCount: 0, executionTimeMs: 0 },
          { activityId: 'emit_approval_requested', activityType: 'EMIT_EVENT', success: true, async: true, jobId: job2, retryCount: 0, executionTimeMs: 0 },
        ]
      })

      const em = orm.em.fork()
      const instance = await em.findOneOrFail(WorkflowInstance, { id: instanceId })
      const result = await executeTransition(em, container, instance, 'start', 'approval', {
        workflowContext: {},
        userId: USER_ID,
      })

      expect(result).toMatchObject({ success: true, pausedForActivities: false })
      const verifyEm = orm.em.fork()
      const finalInstance = await verifyEm.findOneOrFail(WorkflowInstance, { id: instanceId })
      expect(finalInstance.status).toBe('PAUSED')
      expect(finalInstance.currentStepId).toBe('approval')
      expect(await verifyEm.find(UserTask, { workflowInstanceId: instanceId })).toHaveLength(1)
    }

    // Case 2 (negative control): only one of two jobs finished before flush.
    {
      const { instanceId } = await seedInstance()
      const job1 = `job-p1-${randomUUID()}`
      const job2 = `job-p2-${randomUUID()}`
      jest.mocked(activityExecutor.executeActivities).mockImplementationOnce(async () => {
        await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'notify_approver', job1, { output: { sent: true } })
        return [
          { activityId: 'notify_approver', activityType: 'SEND_EMAIL', success: true, async: true, jobId: job1, retryCount: 0, executionTimeMs: 0 },
          { activityId: 'emit_approval_requested', activityType: 'EMIT_EVENT', success: true, async: true, jobId: job2, retryCount: 0, executionTimeMs: 0 },
        ]
      })

      const em = orm.em.fork()
      const instance = await em.findOneOrFail(WorkflowInstance, { id: instanceId })
      const result = await executeTransition(em, container, instance, 'start', 'approval', {
        workflowContext: {},
        userId: USER_ID,
      })

      expect(result).toMatchObject({ success: true, pausedForActivities: true })
      const midInstance = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
      expect(midInstance.status).toBe('WAITING_FOR_ACTIVITIES')
      expect(midInstance.currentStepId).toBe('start')
    }
  })

  test('unlocked executeTransition that reconciles to FAILED stays FAILED when caller invokes executeWorkflow', async () => {
    const container = makeContainer()
    const { instanceId } = await seedInstance()
    const job1 = `job-f1-${randomUUID()}`
    const job2 = `job-f2-${randomUUID()}`

    jest.mocked(activityExecutor.executeActivities).mockImplementationOnce(async () => {
      await commitActivityEvent('ACTIVITY_COMPLETED', instanceId, 'notify_approver', job1, { output: { sent: true } })
      await commitActivityEvent('ACTIVITY_FAILED', instanceId, 'emit_approval_requested', job2, { error: 'boom' })
      return [
        { activityId: 'notify_approver', activityType: 'SEND_EMAIL', success: true, async: true, jobId: job1, retryCount: 0, executionTimeMs: 0 },
        { activityId: 'emit_approval_requested', activityType: 'EMIT_EVENT', success: true, async: true, jobId: job2, retryCount: 0, executionTimeMs: 0 },
      ]
    })

    const em = orm.em.fork()
    const instance = await em.findOneOrFail(WorkflowInstance, { id: instanceId })
    const result = await executeTransition(em, container, instance, 'start', 'approval', {
      workflowContext: {},
      userId: USER_ID,
    })

    expect(result).toMatchObject({ success: true, pausedForActivities: false })
    const afterTransition = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(afterTransition.status).toBe('FAILED')

    const followUp = await executeWorkflow(orm.em.fork(), container, instanceId, { userId: USER_ID })
    expect(followUp.status).toBe('FAILED')
    expect(activityExecutor.executeActivities).toHaveBeenCalledTimes(1)

    const verifyEm = orm.em.fork()
    const finalInstance = await verifyEm.findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(finalInstance.status).toBe('FAILED')
    expect(await verifyEm.find(UserTask, { workflowInstanceId: instanceId })).toHaveLength(0)
  })
})
