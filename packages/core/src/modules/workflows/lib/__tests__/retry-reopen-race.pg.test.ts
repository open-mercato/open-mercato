/**
 * Real-PostgreSQL concurrency regression tests for issue #13993:
 * parallel retries, step reruns, and bulk replays of a FAILED workflow instance
 * must claim the terminal -> RUNNING transition atomically so at most one caller
 * reopens and executes the run.
 *
 * Runs in the CI real-Postgres lane (`yarn workspace @open-mercato/core
 * test:pg-integration`), or against a throwaway database:
 *
 *   OM_WORKFLOWS_PG_URL=postgres://postgres:postgres@127.0.0.1:54391/om \
 *     yarn workspace @open-mercato/core jest retry-reopen-race.pg
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import {
  StepInstance,
  UserTask,
  WorkflowBranchInstance,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
} from '../../data/entities'
import {
  WorkflowInstanceStatusChangedError,
  reopenWorkflowInstance,
} from '../business-key-ownership'
import { runBulkReplay } from '../bulk-replay'
import { logWorkflowEvent, WorkflowEventTypes } from '../event-logger'
import * as workflowExecutor from '../workflow-executor'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

jest.mock('../workflow-executor', () => {
  const actual = jest.requireActual<typeof import('../workflow-executor')>('../workflow-executor')
  return {
    ...actual,
    executeWorkflow: jest.fn(),
  }
})

const maybe = runsAgainstPostgres ? describe : describe.skip

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function wrapEm(em: EntityManager, overrides: Partial<Record<keyof EntityManager, unknown>>): EntityManager {
  return new Proxy(em, {
    get(target, property, receiver) {
      if (property in overrides) return overrides[property as keyof EntityManager]
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

maybe('workflow retry/reopen concurrency against PostgreSQL (#13993)', () => {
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
    jest.mocked(workflowExecutor.executeWorkflow).mockReset()
  })

  async function seedFailedInstance(options: { businessKey?: string | null; deletedAt?: Date | null } = {}) {
    const em = orm.em.fork()
    const suffix = randomUUID().slice(0, 8)
    const definition = em.create(WorkflowDefinition, {
      workflowId: `wf_retry_race_${suffix}`,
      workflowName: `Retry race ${suffix}`,
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [{ transitionId: 'start_to_end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
      },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    } as never)
    await em.persist(definition).flush()

    const instance = em.create(WorkflowInstance, {
      definitionId: definition.id,
      workflowId: definition.workflowId,
      version: 1,
      status: 'FAILED',
      outcome: 'failure',
      currentStepId: 'start',
      context: {},
      businessKey: options.businessKey ?? null,
      errorMessage: 'Simulated failure',
      errorDetails: { code: 'TRANSIENT' },
      retryCount: 0,
      startedAt: new Date(),
      deletedAt: options.deletedAt ?? null,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    } as never)
    await em.persist(instance).flush()

    return { definitionId: definition.id, instanceId: instance.id, workflowId: definition.workflowId }
  }

  test('exactly one of 6 parallel reopenWorkflowInstance callers claims a FAILED run', async () => {
    const { instanceId } = await seedFailedInstance()

    const loaders = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const em = orm.em.fork()
        const instance = await em.findOneOrFail(WorkflowInstance, {
          id: instanceId,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
        })
        return { em, instance }
      }),
    )

    let reopenCallbacks = 0
    const outcomes = await Promise.all(
      loaders.map(({ em, instance }) =>
        reopenWorkflowInstance(em, instance, {
          expectedStatus: 'FAILED',
          reopen: () => {
            reopenCallbacks += 1
            instance.status = 'RUNNING'
            instance.retryCount = (instance.retryCount || 0) + 1
            instance.errorMessage = null
            instance.errorDetails = null
            instance.updatedAt = new Date()
          },
        }).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ),
    )

    const winners = outcomes.filter((o) => o.ok)
    const losers = outcomes.filter((o) => !o.ok)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(5)
    for (const loser of losers) {
      expect(loser.ok ? null : loser.error).toBeInstanceOf(WorkflowInstanceStatusChangedError)
    }
    expect(reopenCallbacks).toBe(1)

    const verify = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(verify.status).toBe('RUNNING')
    expect(verify.retryCount).toBe(1)
    expect(verify.errorMessage).toBeNull()
    expect(verify.errorDetails).toBeNull()
  })

  test('a lagging caller holding a stale FAILED snapshot cannot reopen an already-COMPLETED run', async () => {
    const { instanceId } = await seedFailedInstance()

    const em1 = orm.em.fork()
    const em2 = orm.em.fork()
    const [inst1, inst2] = await Promise.all([
      em1.findOneOrFail(WorkflowInstance, { id: instanceId, tenantId: TENANT_ID, organizationId: ORG_ID }),
      em2.findOneOrFail(WorkflowInstance, { id: instanceId, tenantId: TENANT_ID, organizationId: ORG_ID }),
    ])

    await reopenWorkflowInstance(em1, inst1, {
      expectedStatus: 'FAILED',
      reopen: () => {
        inst1.status = 'RUNNING'
        inst1.retryCount = (inst1.retryCount || 0) + 1
        inst1.errorMessage = null
        inst1.errorDetails = null
        inst1.updatedAt = new Date()
      },
    })

    // Winner completes the workflow before caller 2 tries to reopen.
    inst1.status = 'COMPLETED'
    inst1.outcome = 'success'
    inst1.completedAt = new Date()
    await em1.flush()

    await expect(
      reopenWorkflowInstance(em2, inst2, {
        expectedStatus: 'FAILED',
        reopen: () => {
          inst2.status = 'RUNNING'
          inst2.retryCount = (inst2.retryCount || 0) + 1
        },
      }),
    ).rejects.toBeInstanceOf(WorkflowInstanceStatusChangedError)

    const verify = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(verify.status).toBe('COMPLETED')
    expect(verify.retryCount).toBe(1)
  })

  test('a stale FAILED snapshot cannot double-retry even if the winning retry quickly fails again, while a fresh retry succeeds', async () => {
    const { instanceId } = await seedFailedInstance()

    const em1 = orm.em.fork()
    const em2 = orm.em.fork()
    const [inst1, inst2] = await Promise.all([
      em1.findOneOrFail(WorkflowInstance, { id: instanceId, tenantId: TENANT_ID, organizationId: ORG_ID }),
      em2.findOneOrFail(WorkflowInstance, { id: instanceId, tenantId: TENANT_ID, organizationId: ORG_ID }),
    ])

    await reopenWorkflowInstance(em1, inst1, {
      expectedStatus: 'FAILED',
      reopen: () => {
        inst1.status = 'RUNNING'
        inst1.retryCount = (inst1.retryCount || 0) + 1
        inst1.errorMessage = null
      },
    })
    // Winner immediately fails again (retryCount is now 1, waitVersion advanced).
    inst1.status = 'FAILED'
    inst1.errorMessage = 'Failed on retry 1'
    await em1.flush()

    // Stale caller 2 (observed retryCount 0) must be rejected.
    await expect(
      reopenWorkflowInstance(em2, inst2, {
        expectedStatus: 'FAILED',
        reopen: () => {
          inst2.status = 'RUNNING'
          inst2.retryCount = (inst2.retryCount || 0) + 1
        },
      }),
    ).rejects.toBeInstanceOf(WorkflowInstanceStatusChangedError)

    // Control: a fresh sequential caller observing retryCount 1 succeeds.
    const em3 = orm.em.fork()
    const inst3 = await em3.findOneOrFail(WorkflowInstance, { id: instanceId, tenantId: TENANT_ID, organizationId: ORG_ID })
    await reopenWorkflowInstance(em3, inst3, {
      expectedStatus: 'FAILED',
      reopen: () => {
        inst3.status = 'RUNNING'
        inst3.retryCount = (inst3.retryCount || 0) + 1
        inst3.errorMessage = null
      },
    })

    const verify = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(verify.status).toBe('RUNNING')
    expect(verify.retryCount).toBe(2)
  })

  test('parallel audited reruns write exactly one STEP_RERUN event, and a failed audit rolls back cleanly', async () => {
    const { instanceId } = await seedFailedInstance()

    // First verify rollback on audit failure leaves row FAILED and retryable.
    {
      const emFail = orm.em.fork()
      const instFail = await emFail.findOneOrFail(WorkflowInstance, { id: instanceId })
      await expect(
        reopenWorkflowInstance(emFail, instFail, {
          expectedStatus: 'FAILED',
          reopen: () => {
            instFail.status = 'RUNNING'
            instFail.retryCount = (instFail.retryCount || 0) + 1
          },
          audit: async () => {
            throw new Error('[internal] injected audit failure')
          },
        }),
      ).rejects.toThrow('injected audit failure')

      const afterRollback = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
      expect(afterRollback.status).toBe('FAILED')
      expect(afterRollback.retryCount).toBe(0)
    }

    // Now race 4 concurrent audited reruns.
    const loaders = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const em = orm.em.fork()
        const instance = await em.findOneOrFail(WorkflowInstance, { id: instanceId })
        return { em, instance }
      }),
    )

    const outcomes = await Promise.all(
      loaders.map(({ em, instance }) =>
        reopenWorkflowInstance(em, instance, {
          expectedStatus: 'FAILED',
          reopen: () => {
            instance.status = 'RUNNING'
            instance.retryCount = (instance.retryCount || 0) + 1
          },
          audit: async (trx) => {
            await logWorkflowEvent(trx, {
              workflowInstanceId: instance.id,
              eventType: WorkflowEventTypes.STEP_RERUN,
              eventData: { stepId: 'start', by: USER_ID },
              userId: USER_ID,
              tenantId: TENANT_ID,
              organizationId: ORG_ID,
            })
          },
        }).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ),
    )

    expect(outcomes.filter((o) => o.ok)).toHaveLength(1)
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(3)

    const verifyEm = orm.em.fork()
    const rerunEvents = await verifyEm.count(WorkflowEvent, {
      workflowInstanceId: instanceId,
      eventType: WorkflowEventTypes.STEP_RERUN,
    })
    expect(rerunEvents).toBe(1)
  })

  test('parallel bulk replays of a FAILED run execute it once and skip the losing batch', async () => {
    const { instanceId } = await seedFailedInstance()
    jest.mocked(workflowExecutor.executeWorkflow).mockResolvedValue({
      status: 'RUNNING',
      currentStep: 'start',
      context: {},
      events: [],
      executionTime: 1,
    } as never)

    let arrived = 0
    let releaseBarrier!: () => void
    const bothLoaded = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const arrive = () => {
      arrived += 1
      if (arrived === 2) releaseBarrier()
    }

    const makeContainer = () => {
      const baseEm = orm.em.fork()
      const syncedEm = wrapEm(baseEm, {
        findOne: async (...args: Parameters<EntityManager['findOne']>) => {
          const found = await baseEm.findOne(...args)
          if (args[0] === WorkflowInstance) {
            arrive()
            await bothLoaded
          }
          return found
        },
      })
      return {
        resolve: (key: string) => (key === 'em' ? syncedEm : undefined),
        hasRegistration: (key: string) => key === 'em',
      } as unknown as AwilixContainer
    }

    const [s1, s2] = await Promise.all([
      runBulkReplay({
        container: makeContainer(),
        progressJobId: null,
        action: 'retry',
        ids: [instanceId],
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      }),
      runBulkReplay({
        container: makeContainer(),
        progressJobId: null,
        action: 'retry',
        ids: [instanceId],
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      }),
    ])

    expect(s1.affectedCount + s2.affectedCount).toBe(1)
    expect(s1.skippedCount + s2.skippedCount).toBe(1)
    expect(s1.failedCount + s2.failedCount).toBe(0)
    expect(workflowExecutor.executeWorkflow).toHaveBeenCalledTimes(1)
  })

  test('parallel retries on a keyed FAILED run elect one winner cleanly, and a soft-deleted FAILED run is refused', async () => {
    const { instanceId } = await seedFailedInstance({ businessKey: `order:${randomUUID()}` })
    const em1 = orm.em.fork()
    const em2 = orm.em.fork()
    const [inst1, inst2] = await Promise.all([
      em1.findOneOrFail(WorkflowInstance, { id: instanceId }),
      em2.findOneOrFail(WorkflowInstance, { id: instanceId }),
    ])

    const outcomes = await Promise.all(
      [
        { em: em1, instance: inst1 },
        { em: em2, instance: inst2 },
      ].map(({ em, instance }) =>
        reopenWorkflowInstance(em, instance, {
          expectedStatus: 'FAILED',
          reopen: () => {
            instance.status = 'RUNNING'
            instance.retryCount = (instance.retryCount || 0) + 1
          },
        }).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ),
    )

    expect(outcomes.filter((o) => o.ok)).toHaveLength(1)
    const losers = outcomes.filter((o) => !o.ok)
    expect(losers).toHaveLength(1)
    expect(losers[0].ok ? null : losers[0].error).toBeInstanceOf(WorkflowInstanceStatusChangedError)

    // Soft-deleted FAILED instance cannot be reopened.
    const deleted = await seedFailedInstance({ deletedAt: new Date() })
    const emDel = orm.em.fork()
    const instDel = await emDel.findOneOrFail(WorkflowInstance, { id: deleted.instanceId })
    await expect(
      reopenWorkflowInstance(emDel, instDel, {
        expectedStatus: 'FAILED',
        reopen: () => {
          instDel.status = 'RUNNING'
        },
      }),
    ).rejects.toBeInstanceOf(WorkflowInstanceStatusChangedError)
  })
})
