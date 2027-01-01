/**
 * Real-PostgreSQL concurrency regression tests for `runWorkflowErrorHandler`:
 * overlapping duplicate `workflow_error_handler` jobs for the same failed
 * instance/attempt serialize on `WorkflowInstance` (`FOR UPDATE`), start
 * strictly one handler workflow, log strictly one `ERROR_HANDLER_STARTED`
 * event, and execute the handler at most once.
 *
 *   OM_WORKFLOWS_PG_URL=postgres://postgres:postgres@127.0.0.1:54391/om \
 *     yarn workspace @open-mercato/core jest error-handler-race.pg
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
import { runWorkflowErrorHandler } from '../error-handler'
import type { WorkflowActivityJobErrorHandler } from '../activity-queue-types'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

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

maybe('workflow_error_handler duplicate-delivery race against PostgreSQL', () => {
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

  async function seedFailedParentAndHandlerDefinition() {
    const em = orm.em.fork()
    const suffix = randomUUID().slice(0, 8)
    const now = new Date()

    const handlerDef = em.create(WorkflowDefinition, {
      id: randomUUID(),
      workflowId: `err-handler-${suffix}`,
      workflowName: `Error Handler ${suffix}`,
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          { transitionId: 't-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
        ],
      },
      enabled: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: now,
      updatedAt: now,
    })

    const parentDef = em.create(WorkflowDefinition, {
      id: randomUUID(),
      workflowId: `parent-wf-${suffix}`,
      workflowName: `Parent ${suffix}`,
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [],
        errorHandler: { workflowId: handlerDef.workflowId },
      },
      enabled: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: now,
      updatedAt: now,
    })

    const failedInstance = em.create(WorkflowInstance, {
      id: randomUUID(),
      definitionId: parentDef.id,
      workflowId: parentDef.workflowId,
      version: 1,
      status: 'FAILED',
      currentStepId: 'start',
      context: { orderId: 'ord-1' },
      metadata: { initiatedBy: 'starter-user' },
      retryCount: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      startedAt: now,
      completedAt: now,
      createdAt: now,
      updatedAt: now,
    })

    await em.persist([handlerDef, parentDef, failedInstance]).flush()
    return { handlerDef, parentDef, failedInstance }
  }

  test('two concurrent error handler jobs create and execute strictly one handler instance', async () => {
    const { handlerDef, failedInstance } = await seedFailedParentAndHandlerDefinition()

    let releaseLock!: () => void
    const lockReleased = new Promise<void>((resolve) => { releaseLock = resolve })
    let lockAcquired!: () => void
    const lockHeld = new Promise<void>((resolve) => { lockAcquired = resolve })

    const holder = orm.em.fork().transactional(async (trx) => {
      await trx.findOne(WorkflowInstance, { id: failedInstance.id }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      lockAcquired()
      await lockReleased
    })
    await lockHeld

    const payload: WorkflowActivityJobErrorHandler = {
      kind: 'workflow_error_handler',
      workflowInstanceId: failedInstance.id,
      handlerWorkflowId: handlerDef.workflowId,
      failedStepId: 'start',
      error: 'boom',
      contextSnapshot: { orderId: 'ord-1' },
      depth: 1,
      retryCount: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }

    const p1 = runWorkflowErrorHandler(orm.em.fork(), makeContainer(), payload)
    const p2 = runWorkflowErrorHandler(orm.em.fork(), makeContainer(), payload)

    await waitForLockWaiters(orm, 2)
    releaseLock()
    await holder

    const [id1, id2] = await Promise.all([p1, p2])
    expect(id1).toBeTruthy()
    expect(id2).toBe(id1)

    const verifyEm = orm.em.fork()
    const handlerInstances = await verifyEm.find(WorkflowInstance, {
      workflowId: handlerDef.workflowId,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const startedEvents = await verifyEm.find(WorkflowEvent, {
      workflowInstanceId: failedInstance.id,
      eventType: 'ERROR_HANDLER_STARTED',
    })
    const refreshedParent = await verifyEm.findOneOrFail(WorkflowInstance, { id: failedInstance.id })

    expect(handlerInstances).toHaveLength(1)
    expect(handlerInstances[0].status).toBe('COMPLETED')
    expect(startedEvents).toHaveLength(1)
    expect(refreshedParent.metadata?.errorHandlerRuns).toEqual({ '0': id1 })

    // A later retry failure (retryCount = 1) still launches a fresh handler instance.
    refreshedParent.retryCount = 1
    await verifyEm.flush()

    const retryHandlerId = await runWorkflowErrorHandler(orm.em.fork(), makeContainer(), {
      ...payload,
      retryCount: 1,
    })
    expect(retryHandlerId).toBeTruthy()
    expect(retryHandlerId).not.toBe(id1)

    const afterRetryHandlers = await orm.em.fork().find(WorkflowInstance, {
      workflowId: handlerDef.workflowId,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(afterRetryHandlers).toHaveLength(2)
  })
})
