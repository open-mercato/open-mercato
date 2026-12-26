/**
 * Real-PostgreSQL concurrency regression tests for branch-scoped timers and
 * `resumeBranch` atomic locking (`WorkflowInstance` -> `WorkflowBranchInstance`
 * -> `StepInstance`).
 *
 * Runs in the CI real-Postgres lane (`yarn workspace @open-mercato/core
 * test:pg-integration`), or against a throwaway database:
 *
 *   OM_WORKFLOWS_PG_URL=postgres://postgres:postgres@127.0.0.1:54391/om \
 *     yarn workspace @open-mercato/core jest timer-branch-race.pg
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
import * as eventLogger from '../event-logger'
import * as stepHandler from '../step-handler'
import * as transitionHandler from '../transition-handler'
import { fireTimer } from '../timer-handler'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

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

function makeContainer(overrides: {
  eventLogger?: typeof eventLogger
  executeWorkflow?: jest.Mock
} = {}): AwilixContainer {
  const resolved: Record<string, unknown> = {
    eventLogger: overrides.eventLogger ?? eventLogger,
    stepHandler,
    transitionHandler,
    workflowExecutor: {
      executeWorkflow: overrides.executeWorkflow ?? jest.fn(async () => undefined),
    },
  }
  return {
    resolve: (key: string) => resolved[key],
    hasRegistration: (key: string) => key in resolved,
  } as unknown as AwilixContainer
}

maybe('branch timer duplicate-delivery race against PostgreSQL', () => {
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

  async function seedPausedBranchTimer(options: {
    instanceStatus?: WorkflowInstance['status']
    branchStatus?: WorkflowBranchInstance['status']
    stepStatus?: StepInstance['status']
  } = {}) {
    const em = orm.em.fork()
    const suffix = randomUUID().slice(0, 8)
    const now = new Date()

    const definition = em.create(WorkflowDefinition, {
      id: randomUUID(),
      workflowId: `wf-branch-timer-${suffix}`,
      workflowName: `Branch Timer ${suffix}`,
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'fork', stepName: 'Fork', stepType: 'PARALLEL_FORK' },
          { stepId: 'timer_step', stepName: 'Timer', stepType: 'WAIT_FOR_TIMER', config: { duration: 'PT5M' } },
          { stepId: 'join', stepName: 'Join', stepType: 'PARALLEL_JOIN' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [],
      },
      enabled: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: now,
      updatedAt: now,
    })
    const instance = em.create(WorkflowInstance, {
      id: randomUUID(),
      definitionId: definition.id,
      workflowId: definition.workflowId,
      version: 1,
      status: options.instanceStatus ?? 'FORKED',
      currentStepId: 'fork',
      activeForkStepId: 'fork',
      context: {},
      retryCount: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    const branch = em.create(WorkflowBranchInstance, {
      id: randomUUID(),
      workflowInstanceId: instance.id,
      forkStepId: 'fork',
      joinStepId: 'join',
      branchKey: 'branch_a',
      currentStepId: 'timer_step',
      status: options.branchStatus ?? 'PAUSED',
      contextNamespace: {},
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    const step = em.create(StepInstance, {
      id: randomUUID(),
      workflowInstanceId: instance.id,
      branchInstanceId: branch.id,
      stepId: 'timer_step',
      stepName: 'Timer',
      stepType: 'WAIT_FOR_TIMER',
      status: options.stepStatus ?? 'ACTIVE',
      enteredAt: now,
      retryCount: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: now,
      updatedAt: now,
    })

    await em.persist([definition, instance, branch, step]).flush()
    return { definition, instance, branch, step }
  }

  test('two concurrent branch timer deliveries resume once and do not clobber subsequent branch state', async () => {
    const { instance, branch, step } = await seedPausedBranchTimer()

    let releaseLock!: () => void
    const lockReleased = new Promise<void>((resolve) => { releaseLock = resolve })
    let lockAcquired!: () => void
    const lockHeld = new Promise<void>((resolve) => { lockAcquired = resolve })

    const holder = orm.em.fork().transactional(async (trx) => {
      await trx.findOne(WorkflowInstance, { id: instance.id }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      lockAcquired()
      await lockReleased
    })
    await lockHeld

    const executeWorkflow = jest.fn(async (em: EntityManager) => {
      // Simulate the winning execution immediately advancing the branch to COMPLETED.
      const fresh = await em.fork().findOneOrFail(WorkflowBranchInstance, { id: branch.id })
      fresh.status = 'COMPLETED'
      fresh.currentStepId = 'join'
      await em.fork().nativeUpdate(
        WorkflowBranchInstance,
        { id: branch.id },
        { status: 'COMPLETED', currentStepId: 'join', updatedAt: new Date() },
      )
    })

    const container1 = makeContainer({ executeWorkflow })
    const container2 = makeContainer({ executeWorkflow })

    const fire1 = fireTimer(orm.em.fork(), container1, {
      instanceId: instance.id,
      stepInstanceId: step.id,
      branchInstanceId: branch.id,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const fire2 = fireTimer(orm.em.fork(), container2, {
      instanceId: instance.id,
      stepInstanceId: step.id,
      branchInstanceId: branch.id,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    await waitForLockWaiters(orm, 2)
    releaseLock()
    await holder
    await Promise.all([fire1, fire2])

    const verifyEm = orm.em.fork()
    const refreshedBranch = await verifyEm.findOneOrFail(WorkflowBranchInstance, { id: branch.id })
    const refreshedStep = await verifyEm.findOneOrFail(StepInstance, { id: step.id })
    const timerEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'TIMER_FIRED',
    })
    const stepExitedEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'STEP_EXITED',
    })

    expect(executeWorkflow).toHaveBeenCalledTimes(1)
    expect(timerEvents).toHaveLength(1)
    expect(stepExitedEvents).toHaveLength(1)
    expect(refreshedStep.status).toBe('COMPLETED')
    expect(refreshedBranch.status).toBe('COMPLETED')
  })

  test('delayed duplicate from an older timer occurrence leaves a newer paused wait untouched', async () => {
    const { instance, branch, step: olderStep } = await seedPausedBranchTimer({ stepStatus: 'COMPLETED' })
    const em = orm.em.fork()
    const now = new Date()
    const currentStep = em.create(StepInstance, {
      workflowInstanceId: instance.id,
      branchInstanceId: branch.id,
      stepId: 'timer_step',
      stepName: 'Timer (second loop)',
      stepType: 'WAIT_FOR_TIMER',
      status: 'ACTIVE',
      enteredAt: now,
      retryCount: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: now,
      updatedAt: now,
    })
    await em.persist(currentStep).flush()

    const executeWorkflow = jest.fn(async () => undefined)
    await fireTimer(orm.em.fork(), makeContainer({ executeWorkflow }), {
      instanceId: instance.id,
      stepInstanceId: olderStep.id,
      branchInstanceId: branch.id,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const verifyEm = orm.em.fork()
    const refreshedBranch = await verifyEm.findOneOrFail(WorkflowBranchInstance, { id: branch.id })
    const refreshedCurrentStep = await verifyEm.findOneOrFail(StepInstance, { id: currentStep.id })
    const timerEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'TIMER_FIRED',
    })

    expect(executeWorkflow).not.toHaveBeenCalled()
    expect(timerEvents).toHaveLength(0)
    expect(refreshedBranch.status).toBe('PAUSED')
    expect(refreshedCurrentStep.status).toBe('ACTIVE')
  })

  test('timer on a CANCELLED parent instance is a no-op', async () => {
    const { instance, branch, step } = await seedPausedBranchTimer({ instanceStatus: 'CANCELLED' })
    const executeWorkflow = jest.fn(async () => undefined)

    await fireTimer(orm.em.fork(), makeContainer({ executeWorkflow }), {
      instanceId: instance.id,
      stepInstanceId: step.id,
      branchInstanceId: branch.id,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const verifyEm = orm.em.fork()
    const refreshedBranch = await verifyEm.findOneOrFail(WorkflowBranchInstance, { id: branch.id })
    const refreshedStep = await verifyEm.findOneOrFail(StepInstance, { id: step.id })
    const timerEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: instance.id,
      eventType: 'TIMER_FIRED',
    })

    expect(executeWorkflow).not.toHaveBeenCalled()
    expect(timerEvents).toHaveLength(0)
    expect(refreshedBranch.status).toBe('PAUSED')
    expect(refreshedStep.status).toBe('ACTIVE')
  })

  test('failure logging TIMER_FIRED rolls back the branch and step claim so retry succeeds', async () => {
    const { instance, branch, step } = await seedPausedBranchTimer()
    const executeWorkflow = jest.fn(async () => undefined)
    const failingLogger = {
      ...eventLogger,
      logWorkflowEvent: jest.fn(async () => {
        throw new Error('simulated audit failure')
      }),
    } as unknown as typeof eventLogger

    await expect(
      fireTimer(orm.em.fork(), makeContainer({ eventLogger: failingLogger, executeWorkflow }), {
        instanceId: instance.id,
        stepInstanceId: step.id,
        branchInstanceId: branch.id,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }),
    ).rejects.toThrow('simulated audit failure')

    const midEm = orm.em.fork()
    expect((await midEm.findOneOrFail(WorkflowBranchInstance, { id: branch.id })).status).toBe('PAUSED')
    expect((await midEm.findOneOrFail(StepInstance, { id: step.id })).status).toBe('ACTIVE')
    expect(executeWorkflow).not.toHaveBeenCalled()

    await fireTimer(orm.em.fork(), makeContainer({ executeWorkflow }), {
      instanceId: instance.id,
      stepInstanceId: step.id,
      branchInstanceId: branch.id,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const finalEm = orm.em.fork()
    expect((await finalEm.findOneOrFail(WorkflowBranchInstance, { id: branch.id })).status).toBe('ACTIVE')
    expect((await finalEm.findOneOrFail(StepInstance, { id: step.id })).status).toBe('COMPLETED')
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
  })

  test('early timer delivery waits for the fork transaction to commit PAUSED before resuming', async () => {
    const { instance, branch, step } = await seedPausedBranchTimer({ branchStatus: 'ACTIVE' })

    let releasePauseTx!: () => void
    const pauseTxReleased = new Promise<void>((resolve) => { releasePauseTx = resolve })
    let pauseTxLocked!: () => void
    const pauseTxHolding = new Promise<void>((resolve) => { pauseTxLocked = resolve })

    const pauseTx = orm.em.fork().transactional(async (trx) => {
      await trx.findOne(WorkflowInstance, { id: instance.id }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      const b = await trx.findOneOrFail(WorkflowBranchInstance, { id: branch.id }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      pauseTxLocked()
      await pauseTxReleased
      b.status = 'PAUSED'
      await trx.flush()
    })
    await pauseTxHolding

    const executeWorkflow = jest.fn(async () => undefined)
    const timerPromise = fireTimer(orm.em.fork(), makeContainer({ executeWorkflow }), {
      instanceId: instance.id,
      stepInstanceId: step.id,
      branchInstanceId: branch.id,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    await waitForLockWaiters(orm, 1)
    releasePauseTx()
    await pauseTx
    await timerPromise

    const verifyEm = orm.em.fork()
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
    expect((await verifyEm.findOneOrFail(WorkflowBranchInstance, { id: branch.id })).status).toBe('ACTIVE')
    expect((await verifyEm.findOneOrFail(StepInstance, { id: step.id })).status).toBe('COMPLETED')
  })
})
