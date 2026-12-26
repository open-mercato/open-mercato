/**
 * Real-PostgreSQL concurrency regression tests for `resume_subworkflow_parent`
 * `FAILED` path and `completeWorkflow` (`FAILED` / `CANCELLED`) locking:
 *  - two concurrent `FAILED` deliveries serialize on `WorkflowInstance` (`FOR UPDATE`),
 *    record strictly one `SUB_WORKFLOW_FAILED` and `WORKFLOW_FAILED` event, and
 *    enqueue strictly one error handler;
 *  - a `FAILED` delivery racing with `CANCELLED` never overwrites `CANCELLED`;
 *  - a sequential duplicate `FAILED` delivery after commit resolves as a no-op
 *    instead of throwing a retry error.
 *
 *   OM_WORKFLOWS_PG_URL=postgres://postgres:postgres@127.0.0.1:54391/om \
 *     yarn workspace @open-mercato/core jest sub-workflow-resume-race.pg
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { LockMode, MikroORM } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import {
  StepInstance,
  UserTask,
  WorkflowBranchInstance,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
} from '../../data/entities'
import { resumeParentAfterSubWorkflow } from '../activity-worker-handler'
import { completeWorkflow } from '../workflow-executor'
import type { WorkflowActivityJobResumeSubWorkflowParent } from '../activity-queue-types'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

const enqueueMock = jest.fn(async () => 'job-1')
jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: enqueueMock })),
}))

const maybe = runsAgainstPostgres ? describe : describe.skip

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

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

maybe('resume_subworkflow_parent FAILED duplicate-delivery race against PostgreSQL', () => {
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
    enqueueMock.mockClear()
  })

  async function seedParkedParent() {
    const em = orm.em.fork()
    const suffix = randomUUID().slice(0, 8)
    const now = new Date()

    const parentDef = em.create(WorkflowDefinition, {
      id: randomUUID(),
      workflowId: `parent-subwf-${suffix}`,
      workflowName: `Parent SubWF ${suffix}`,
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          {
            stepId: 'invoke_child',
            stepName: 'Invoke Child',
            stepType: 'SUB_WORKFLOW',
            config: { subWorkflowId: `child-subwf-${suffix}` },
          },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [],
        errorHandler: { workflowId: `err-handler-${suffix}` },
      },
      enabled: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: now,
      updatedAt: now,
    })

    const parent = em.create(WorkflowInstance, {
      id: randomUUID(),
      definitionId: parentDef.id,
      workflowId: parentDef.workflowId,
      version: 1,
      status: 'PAUSED',
      currentStepId: 'invoke_child',
      context: { orderId: 'ord-1' },
      retryCount: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      startedAt: now,
      pausedAt: now,
      createdAt: now,
      updatedAt: now,
    })

    const step = em.create(StepInstance, {
      id: randomUUID(),
      workflowInstanceId: parent.id,
      stepId: 'invoke_child',
      stepName: 'Invoke Child',
      stepType: 'SUB_WORKFLOW',
      status: 'ACTIVE',
      enteredAt: now,
      retryCount: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: now,
      updatedAt: now,
    })

    const childInstanceId = randomUUID()
    const startedEvent = em.create(WorkflowEvent, {
      workflowInstanceId: parent.id,
      stepInstanceId: step.id,
      eventType: 'SUB_WORKFLOW_STARTED',
      eventData: { childInstanceId },
      occurredAt: now,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    await em.persist([parentDef, parent, step, startedEvent]).flush()

    const payload: WorkflowActivityJobResumeSubWorkflowParent = {
      kind: 'resume_subworkflow_parent',
      workflowInstanceId: parent.id,
      parentInstanceId: parent.id,
      parentStepId: 'invoke_child',
      parentStepInstanceId: step.id,
      childInstanceId,
      childStatus: 'FAILED',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    return { parent, step, childInstanceId, payload }
  }

  test('two concurrent FAILED deliveries fail the parent once and a sequential duplicate is a clean no-op', async () => {
    const { parent, step, payload } = await seedParkedParent()

    let releaseLock!: () => void
    const lockReleased = new Promise<void>((resolve) => { releaseLock = resolve })
    let lockAcquired!: () => void
    const lockHeld = new Promise<void>((resolve) => { lockAcquired = resolve })

    const holder = orm.em.fork().transactional(async (trx) => {
      await trx.findOne(WorkflowInstance, { id: parent.id }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      lockAcquired()
      await lockReleased
    })
    await lockHeld

    const p1 = resumeParentAfterSubWorkflow(orm.em.fork(), makeContainer(), payload)
    const p2 = resumeParentAfterSubWorkflow(orm.em.fork(), makeContainer(), payload)

    await waitForLockWaiters(orm, 2)
    releaseLock()
    await holder
    await Promise.all([p1, p2])

    const verifyEm = orm.em.fork()
    const refreshedParent = await verifyEm.findOneOrFail(WorkflowInstance, { id: parent.id })
    const refreshedStep = await verifyEm.findOneOrFail(StepInstance, { id: step.id })
    const subFailedEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: parent.id,
      eventType: 'SUB_WORKFLOW_FAILED',
    })
    const wfFailedEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: parent.id,
      eventType: 'WORKFLOW_FAILED',
    })
    const errHandlerEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: parent.id,
      eventType: 'ERROR_HANDLER_SCHEDULED',
    })

    expect(refreshedParent.status).toBe('FAILED')
    expect(refreshedStep.status).toBe('FAILED')
    expect(subFailedEvents).toHaveLength(1)
    expect(wfFailedEvents).toHaveLength(1)
    expect(errHandlerEvents).toHaveLength(1)
    expect(enqueueMock).toHaveBeenCalledTimes(1)

    // Sequential duplicate after commit must resolve cleanly without throwing retry error.
    await expect(
      resumeParentAfterSubWorkflow(orm.em.fork(), makeContainer(), payload),
    ).resolves.toBeUndefined()
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })

  test('FAILED delivery racing with CANCELLED never overwrites CANCELLED', async () => {
    const { parent, payload } = await seedParkedParent()

    let releaseCancelTx!: () => void
    const cancelReleased = new Promise<void>((resolve) => { releaseCancelTx = resolve })
    let cancelLocked!: () => void
    const cancelHolding = new Promise<void>((resolve) => { cancelLocked = resolve })

    // Hold lock while cancelling the parent, then let the racing FAILED job run.
    const cancelHolder = orm.em.fork().transactional(async (trx) => {
      const locked = await trx.findOneOrFail(WorkflowInstance, { id: parent.id }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      cancelLocked()
      await cancelReleased
      locked.status = 'CANCELLED'
      locked.completedAt = new Date()
      await trx.flush()
    })
    await cancelHolding

    const failPromise = resumeParentAfterSubWorkflow(orm.em.fork(), makeContainer(), payload)
    await waitForLockWaiters(orm, 1)

    releaseCancelTx()
    await cancelHolder
    await failPromise

    // Also verify direct completeWorkflow(..., 'FAILED') after CANCELLED is a no-op.
    await completeWorkflow(orm.em.fork(), makeContainer(), parent.id, 'FAILED', { error: 'late-fail' })

    const verifyEm = orm.em.fork()
    const refreshedParent = await verifyEm.findOneOrFail(WorkflowInstance, { id: parent.id })
    const wfFailedEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: parent.id,
      eventType: 'WORKFLOW_FAILED',
    })

    expect(refreshedParent.status).toBe('CANCELLED')
    expect(wfFailedEvents).toHaveLength(0)
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})
