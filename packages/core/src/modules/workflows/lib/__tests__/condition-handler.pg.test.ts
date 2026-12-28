/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { LockMode, MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { transactionCommitSubscriber } from '@open-mercato/shared/lib/db/afterCommit'
import {
  StepInstance,
  WorkflowBranchInstance,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
} from '../../data/entities'
import { emitWorkflowsEvent } from '../../events'
import { logWorkflowEvent } from '../event-logger'
import { exitStep } from '../step-handler'
import { evaluateWaitCondition, wakeConditionWaiters } from '../condition-handler'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args.slice(0, 3))),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args.slice(0, 3))),
}))

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events') as Record<string, unknown>
  return { ...actual, emitWorkflowsEvent: jest.fn() }
})

jest.mock('../activity-executor', () => {
  const actual = jest.requireActual('../activity-executor') as Record<string, unknown>
  return { ...actual, enqueueConditionCheckJob: jest.fn().mockResolvedValue('condition-job') }
})

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'workflows_condition_wait_test'
const DATABASE_USER = 'workflows_condition_wait'
const DATABASE_PASSWORD = 'workflows_condition_wait'
const WAITER_POLL_MS = 25
const SETTLE_TIMEOUT_MS = 3_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Seed = {
  tenantId: string
  organizationId: string
  instanceId: string
  stepInstanceId: string
  branchInstanceId: string | null
}

type Gate = { entered: Promise<void>; release: (outcome: 'continue' | 'fail') => void }

const WAIT_STEP_ID = 'wait_flag'

function waitStep(onTimeout: 'FAIL' | 'CONTINUE') {
  return {
    stepId: WAIT_STEP_ID,
    stepName: 'Wait for flag',
    stepType: 'WAIT_FOR_CONDITION',
    milestone: 'flag_processed',
    config: {
      condition: { operator: 'AND', rules: [{ field: 'flag', operator: '==', value: true }] },
      timeout: 'PT10M',
      onTimeout,
    },
  }
}

describeWithPostgres('WAIT_FOR_CONDITION claim against concurrent deliveries on real PostgreSQL (#9866)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null
  let gates: Map<string, Gate>
  const executeWorkflow = jest.fn(async () => ({}))
  const completeWorkflow = jest.fn(async () => undefined)

  function rootEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not started')
    return orm.em.fork()
  }

  function gateOn(eventType: string): Gate {
    let markEntered!: () => void
    let resolveRelease!: (outcome: 'continue' | 'fail') => void
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const released = new Promise<'continue' | 'fail'>((resolve) => {
      resolveRelease = resolve
    })
    const gate: Gate & { hold: () => Promise<'continue' | 'fail'> } = {
      entered,
      release: resolveRelease,
      hold: async () => {
        markEntered()
        return released
      },
    }
    gates.set(eventType, gate)
    return gate
  }

  const container = {
    resolve: (name: string) => {
      switch (name) {
        case 'eventLogger':
          return {
            logWorkflowEvent: async (em: EntityManager, event: { eventType: string }) => {
              const gate = gates.get(event.eventType) as (Gate & { hold: () => Promise<'continue' | 'fail'> }) | undefined
              if (gate) {
                gates.delete(event.eventType)
                const outcome = await gate.hold()
                if (outcome === 'fail') throw new Error('[internal] event store down')
              }
              return logWorkflowEvent(em, event as Parameters<typeof logWorkflowEvent>[1])
            },
          }
        case 'stepHandler':
          return { exitStep }
        case 'transitionHandler':
          return { findValidTransitions: async () => [], executeTransition: async () => ({ success: true }) }
        case 'workflowExecutor':
          return { executeWorkflow, completeWorkflow }
        default:
          throw new Error(`[internal] unexpected DI token ${name}`)
      }
    },
  } as unknown as AwilixContainer

  async function seed(options: { branch: boolean; onTimeout?: 'FAIL' | 'CONTINUE'; noContinuation?: boolean }): Promise<Seed> {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const scope = { tenantId, organizationId }
    const em = rootEm()
    const definition = em.create(WorkflowDefinition, {
      ...scope,
      workflowId: `condition-wait-${randomUUID()}`,
      workflowName: 'Condition wait',
      version: 1,
      enabled: true,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          waitStep(options.onTimeout ?? 'FAIL'),
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        // Leave the resumed instance on the observed step for a manual transition.
        transitions: options.noContinuation ? [] : [
          { transitionId: 'wait-end', fromStepId: WAIT_STEP_ID, toStepId: 'end', trigger: 'manual' },
        ],
      },
    } as never)
    await em.flush()
    const instance = em.create(WorkflowInstance, {
      ...scope,
      definitionId: definition.id,
      workflowId: definition.workflowId,
      version: 1,
      status: options.branch ? 'FORKED' : 'PAUSED',
      currentStepId: options.branch ? 'fork' : WAIT_STEP_ID,
      context: options.branch ? {} : { flag: options.onTimeout !== 'CONTINUE' },
      startedAt: new Date(),
    } as never)
    await em.flush()
    let branch: WorkflowBranchInstance | null = null
    if (options.branch) {
      branch = em.create(WorkflowBranchInstance, {
        ...scope,
        workflowInstanceId: instance.id,
        forkStepId: 'fork',
        joinStepId: 'join',
        branchKey: 'fork-to-wait',
        currentStepId: WAIT_STEP_ID,
        status: 'PAUSED',
        contextNamespace: { flag: true },
      } as never)
      await em.flush()
    }
    const stepInstance = em.create(StepInstance, {
      ...scope,
      workflowInstanceId: instance.id,
      branchInstanceId: branch?.id ?? null,
      stepId: WAIT_STEP_ID,
      stepName: 'Wait for flag',
      stepType: 'WAIT_FOR_CONDITION',
      status: 'ACTIVE',
      enteredAt: new Date(Date.now() - 1000),
    } as never)
    await em.flush()
    return { ...scope, instanceId: instance.id, stepInstanceId: stepInstance.id, branchInstanceId: branch?.id ?? null }
  }

  function pollOptions(seedRow: Seed, deadlineAt: string) {
    return {
      instanceId: seedRow.instanceId,
      stepInstanceId: seedRow.stepInstanceId,
      branchInstanceId: seedRow.branchInstanceId,
      deadlineAt,
      attempt: 1,
      tenantId: seedRow.tenantId,
      organizationId: seedRow.organizationId,
    }
  }

  async function lockWaiters(): Promise<number> {
    const rows = await rootEm().execute<Array<{ waiting: number }>>(
      `select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )
    return rows[0].waiting
  }

  async function settledOrBlocked(work: Promise<unknown>): Promise<'settled' | 'blocked'> {
    let settled = false
    work.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    const deadline = Date.now() + SETTLE_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (settled) return 'settled'
      if ((await lockWaiters()) > 0) return 'blocked'
      await new Promise((resolve) => setTimeout(resolve, WAITER_POLL_MS))
    }
    if (settled) return 'settled'
    throw new Error('[internal] Did not observe the PostgreSQL lock wait')
  }

  /**
   * What the fork loop acts on: under the executor's instance lock
   * (`getWorkflowInstanceForExecution`), every ACTIVE branch of the fork is
   * advanced from its current step. Returns the ACTIVE branches whose wait
   * step instance is still ACTIVE — a branch the loop would advance before its
   * wait ended.
   */
  async function forkLoopRunnableUnfinishedWaiters(seedRow: Seed): Promise<string[]> {
    return rootEm().transactional(async (trx) => {
      await trx.findOne(WorkflowInstance, { id: seedRow.instanceId }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      const branches = await trx.find(WorkflowBranchInstance, { workflowInstanceId: seedRow.instanceId, status: 'ACTIVE' })
      if (branches.length === 0) return []
      const unfinished = await trx.find(StepInstance, {
        branchInstanceId: { $in: branches.map((branch) => branch.id) },
        stepType: 'WAIT_FOR_CONDITION',
        status: 'ACTIVE',
      })
      return unfinished.map((step) => step.branchInstanceId as string)
    })
  }

  async function readState(seedRow: Seed) {
    const em = rootEm()
    const instance = await em.findOneOrFail(WorkflowInstance, { id: seedRow.instanceId })
    const step = await em.findOneOrFail(StepInstance, { id: seedRow.stepInstanceId })
    const branch = seedRow.branchInstanceId
      ? await em.findOneOrFail(WorkflowBranchInstance, { id: seedRow.branchInstanceId })
      : null
    const events = await em.find(WorkflowEvent, { workflowInstanceId: seedRow.instanceId })
    return {
      instanceStatus: instance.status,
      stepStatus: step.status,
      branchStatus: branch?.status ?? null,
      eventTypes: events.map((event) => event.eventType).sort(),
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [WorkflowDefinition, WorkflowInstance, WorkflowBranchInstance, StepInstance, WorkflowEvent],
      subscribers: [transactionCommitSubscriber],
      debug: false,
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await Promise.allSettled([orm?.close(true)])
    await Promise.allSettled([postgres?.stop()])
  }, 30_000)

  beforeEach(() => {
    gates = new Map()
    executeWorkflow.mockClear()
    completeWorkflow.mockClear()
    jest.mocked(emitWorkflowsEvent).mockClear()
  })

  it.each([
    ['met', 'CONDITION_MET', () => new Date(Date.now() + 10 * 60 * 1000).toISOString()],
    ['FAIL timeout', 'CONDITION_TIMED_OUT', () => new Date(Date.now() - 1000).toISOString()],
  ] as const)(
    'a sibling resume never sees a claimed branch waiter as runnable before its %s outcome commits',
    async (_label, gatedEvent, deadlineAt) => {
      const seedRow = await seed({ branch: true, onTimeout: 'FAIL' })
      if (gatedEvent === 'CONDITION_TIMED_OUT') {
        await rootEm().nativeUpdate(WorkflowBranchInstance, { id: seedRow.branchInstanceId as string }, { contextNamespace: { flag: false } })
      }
      const gate = gateOn(gatedEvent)

      const waiter = evaluateWaitCondition(rootEm(), container, pollOptions(seedRow, deadlineAt()))
      await gate.entered

      const sibling = forkLoopRunnableUnfinishedWaiters(seedRow)
      try {
        expect(await settledOrBlocked(sibling)).toBe('blocked')
      } finally {
        gate.release('continue')
      }

      expect(await sibling).toEqual([])
      expect((await waiter).outcome).toBe(gatedEvent === 'CONDITION_MET' ? 'met' : 'timed_out')
      const state = await readState(seedRow)
      if (gatedEvent === 'CONDITION_MET') {
        expect(state).toMatchObject({ stepStatus: 'COMPLETED', branchStatus: 'ACTIVE' })
        expect(executeWorkflow).toHaveBeenCalledTimes(1)
      } else {
        expect(state).toMatchObject({ stepStatus: 'FAILED', branchStatus: 'FAILED' })
        expect(completeWorkflow).toHaveBeenCalledTimes(1)
      }
      expect(emitWorkflowsEvent).not.toHaveBeenCalledWith('workflows.instance.resumed', expect.anything(), expect.anything())
    },
    60_000,
  )

  it('parks a met condition for attention when the definition has no continuation', async () => {
    const row = await seed({ branch: false, noContinuation: true })
    const options = pollOptions(row, new Date(Date.now() + 60_000).toISOString())
    expect(await evaluateWaitCondition(rootEm(), container, options)).toEqual({ outcome: 'met' })
    const state = await readState(row)
    expect(state.instanceStatus).toBe('PAUSED')
    expect(state.stepStatus).toBe('COMPLETED')
    expect(state.eventTypes.filter(type => type === 'ERROR_PARKED')).toHaveLength(1)
    const instance = await rootEm().findOneOrFail(WorkflowInstance, { id: row.instanceId })
    expect(instance.metadata?.attention).toMatchObject({ reason: 'NO_VALID_TRANSITION', stepId: WAIT_STEP_ID })
    expect(await evaluateWaitCondition(rootEm(), container, options)).toMatchObject({ outcome: 'noop' })
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('a context wake that fails before exiting leaves the wait to the poll that ran meanwhile', async () => {
    const seedRow = await seed({ branch: false })
    const gate = gateOn('CONDITION_MET')

    const wake = wakeConditionWaiters(rootEm(), container, {
      instanceId: seedRow.instanceId,
      tenantId: seedRow.tenantId,
      organizationId: seedRow.organizationId,
    })
    const wakeOutcome = wake.then(
      () => 'resolved',
      (error: Error) => error.message,
    )
    await gate.entered

    const poll = evaluateWaitCondition(
      rootEm(),
      container,
      pollOptions(seedRow, new Date(Date.now() + 10 * 60 * 1000).toISOString()),
    )
    try {
      expect(await settledOrBlocked(poll)).toBe('blocked')
      expect(emitWorkflowsEvent).not.toHaveBeenCalled()
    } finally {
      gate.release('fail')
    }

    expect(await wakeOutcome).toBe('[internal] event store down')
    expect(await poll).toEqual({ outcome: 'met' })
    const state = await readState(seedRow)
    expect(state.instanceStatus).toBe('RUNNING')
    expect(state.stepStatus).toBe('COMPLETED')
    expect(state.eventTypes.filter((type) => type === 'CONDITION_MET')).toHaveLength(1)
    expect(jest.mocked(emitWorkflowsEvent).mock.calls.map(([id]) => id)).toEqual([
      'workflows.step.changed',
      'workflows.instance.milestone_reached',
      'workflows.instance.resumed',
    ])
  }, 60_000)

  it('publishes the CONTINUE timeout only after the outer transaction commits', async () => {
    const seedRow = await seed({ branch: false, onTimeout: 'CONTINUE' })
    const options = pollOptions(seedRow, new Date(Date.now() - 1000).toISOString())

    await expect(rootEm().transactional(async (trx) => {
      expect(await evaluateWaitCondition(trx, container, options)).toEqual({ outcome: 'timed_out' })
      expect(emitWorkflowsEvent).not.toHaveBeenCalled()
      throw new Error('[internal] rollback condition timeout')
    })).rejects.toThrow('rollback condition timeout')
    expect(await readState(seedRow)).toMatchObject({ instanceStatus: 'PAUSED', stepStatus: 'ACTIVE', eventTypes: [] })
    expect(emitWorkflowsEvent).not.toHaveBeenCalled()

    const committed = await evaluateWaitCondition(rootEm(), container, options)
    expect(committed).toEqual({ outcome: 'timed_out' })
    expect(await readState(seedRow)).toMatchObject({ instanceStatus: 'RUNNING', stepStatus: 'COMPLETED' })
    expect(await evaluateWaitCondition(rootEm(), container, options)).toMatchObject({ outcome: 'noop' })
    expect(jest.mocked(emitWorkflowsEvent).mock.calls.map(([id]) => id)).toEqual([
      'workflows.step.changed',
      'workflows.instance.milestone_reached',
      'workflows.instance.resumed',
    ])
    expect(emitWorkflowsEvent).toHaveBeenLastCalledWith(
      'workflows.instance.resumed',
      expect.objectContaining({ id: seedRow.instanceId, status: 'RUNNING', stepId: WAIT_STEP_ID }),
      { persistent: true, tenantId: seedRow.tenantId, organizationId: seedRow.organizationId },
    )
  })
})
