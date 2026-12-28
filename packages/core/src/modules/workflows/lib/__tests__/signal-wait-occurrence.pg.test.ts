/**
 * Same-step wait occurrence against a real PostgreSQL (#7185).
 *
 * A delivery addressed to one occurrence of a WAIT_FOR_SIGNAL step must never
 * consume the next occurrence of the same step. The scenario runs the REAL park
 * (`executeStep` → WAIT_FOR_SIGNAL handler → entity hooks → flush) and the REAL
 * `sendSignal` claim with the clock frozen, so nothing timestamp-based can tell
 * the two occurrences apart:
 *
 *   park (occurrence 1) → deliveries A and B both read it → B is held before its
 *   claim → A claims and advances → the run re-parks on the same step
 *   (occurrence 2) → B's claim is released.
 *
 * B must be refused with WORKFLOW_NOT_PAUSED and occurrence 2 must stay parked.
 *
 * It also holds context/metadata writers whose managed entity was loaded BEFORE
 * the park (or on an earlier step) across the park, and asserts their flush
 * leaves the open wait's occurrence untouched.
 *
 * Runs in the CI real-Postgres lane (`yarn workspace @open-mercato/core
 * test:pg-integration`, OM_PG_INTEGRATION=1), which starts a disposable
 * container. Alternatively point OM_WORKFLOWS_PG_URL at a throwaway database —
 * the suite drops and recreates the workflow tables, so never a development or
 * shared one:
 *
 *   docker run -d --rm --name om-wf-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=om \
 *     -p 54391:5432 postgres:17-alpine
 *   OM_WORKFLOWS_PG_URL=postgres://postgres:postgres@127.0.0.1:54391/om \
 *     yarn workspace @open-mercato/core jest signal-wait-occurrence.pg
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { asValue, createContainer } from 'awilix'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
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
import * as workflowExecutor from '../workflow-executor'
import { sendSignal, SignalError } from '../signal-handler'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

const maybe = runsAgainstPostgres ? describe : describe.skip

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const FROZEN_AT = new Date('2026-10-29T09:00:00.000Z')
const WAIT_STEP = 'wait_approval'
const NEXT_WAIT_STEP = 'wait_countersign'
const SIGNAL = 'approved'

type Deferred = { promise: Promise<void>; resolve: () => void }

function deferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function withGatedClaim(em: EntityManager, beforeClaim: () => Promise<void>): EntityManager {
  return new Proxy(em, {
    get(target, property, receiver) {
      if (property === 'nativeUpdate') {
        return async (...args: Parameters<EntityManager['nativeUpdate']>) => {
          await beforeClaim()
          return target.nativeUpdate(...args)
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function withGatedTransaction(em: EntityManager, beforeTransaction: () => Promise<void>): EntityManager {
  return new Proxy(em, {
    get(target, property, receiver) {
      if (property === 'transactional') {
        return async (...args: Parameters<EntityManager['transactional']>) => {
          await beforeTransaction()
          return target.transactional(...args)
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

maybe('WAIT_FOR_SIGNAL occurrence identity against PostgreSQL (#7185)', () => {
  jest.setTimeout(120_000)
  let orm: MikroORM
  let database: WorkflowsPgDatabase | undefined
  const executeWorkflow = jest.fn(async () => undefined)
  const container = {
    resolve: (name: string) => {
      if (name === 'eventLogger') return eventLogger
      if (name === 'stepHandler') return stepHandler
      if (name === 'transitionHandler') return { findValidTransitions: async () => [] }
      if (name === 'workflowExecutor') return { executeWorkflow, completeWorkflow: async () => undefined }
      throw new Error(`[internal] unexpected resolve: ${name}`)
    },
  }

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
    executeWorkflow.mockClear()
    jest.useFakeTimers({
      now: FROZEN_AT,
      doNotFake: [
        'nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout',
        'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance',
      ],
    })
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  async function seedParkedInstance(): Promise<string> {
    const instanceId = await seedRunningInstance()
    await park(instanceId)
    return instanceId
  }

  async function seedRunningInstance(options: { noContinuation?: boolean } = {}): Promise<string> {
    const em = orm.em.fork()
    const definition = em.create(WorkflowDefinition, {
      workflowId: `wf_occurrence_${randomUUID().slice(0, 8)}`,
      workflowName: 'Occurrence identity',
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: WAIT_STEP, stepName: 'Wait for approval', stepType: 'WAIT_FOR_SIGNAL', signalConfig: { signalName: SIGNAL } },
          { stepId: NEXT_WAIT_STEP, stepName: 'Wait for countersign', stepType: 'WAIT_FOR_SIGNAL', signalConfig: { signalName: SIGNAL } },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        // Keep the claimed occurrence RUNNING for the next manual park. A
        // definition with no possible continuation is a separate error case.
        transitions: options.noContinuation ? [] : [WAIT_STEP, NEXT_WAIT_STEP].map(fromStepId => ({
          transitionId: fromStepId + '-end', fromStepId, toStepId: 'end', trigger: 'manual',
        })),
      },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    } as never)
    await em.persist(definition).flush()
    const instance = em.create(WorkflowInstance, {
      definitionId: definition.id,
      workflowId: definition.workflowId,
      version: 1,
      status: 'RUNNING',
      currentStepId: WAIT_STEP,
      context: {},
      startedAt: new Date(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    } as never)
    await em.persist(instance).flush()
    return instance.id
  }

  async function park(instanceId: string, stepId: string = WAIT_STEP): Promise<void> {
    const em = orm.em.fork()
    const instance = await em.findOneOrFail(WorkflowInstance, { id: instanceId })
    instance.currentStepId = stepId
    const result = await stepHandler.executeStep(em, instance, stepId, { workflowContext: instance.context })
    expect(result.status).toBe('WAITING')
  }

  async function preloadedEm(instanceId: string): Promise<EntityManager> {
    const em = orm.em.fork()
    await em.findOneOrFail(WorkflowInstance, { id: instanceId })
    return em
  }

  function deliver(em: EntityManager, instanceId: string): Promise<void> {
    return sendSignal(em, container as never, {
      instanceId,
      signalName: SIGNAL,
      payload: { approvedBy: 'reviewer' },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  }

  async function readWaitVersion(instanceId: string): Promise<number> {
    return (await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })).waitVersion
  }

  async function expectStaleWriterKeepsOccurrence(
    instanceId: string,
    staleWriter: { em: EntityManager; instance: WorkflowInstance },
    parkedStepId: string,
  ): Promise<void> {
    const parked = await readWaitVersion(instanceId)

    const deliveryReachedClaim = deferred()
    const releaseDelivery = deferred()
    const deliveryEm = withGatedClaim(await preloadedEm(instanceId), async () => {
      deliveryReachedClaim.resolve()
      await releaseDelivery.promise
    })
    const delivery = deliver(deliveryEm, instanceId).then(
      () => null,
      (error: unknown) => error,
    )
    await deliveryReachedClaim.promise

    staleWriter.instance.context = { ...(staleWriter.instance.context ?? {}), note: 'written by a stale writer' }
    staleWriter.instance.updatedAt = new Date()
    await staleWriter.em.flush()
    const afterStaleWrite = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(afterStaleWrite.status).toBe('PAUSED')
    expect(afterStaleWrite.currentStepId).toBe(parkedStepId)
    expect((afterStaleWrite.context as Record<string, unknown>).note).toBe('written by a stale writer')
    expect(afterStaleWrite.waitVersion).toBe(parked)

    releaseDelivery.resolve()
    expect(await delivery).toBeNull()
  }

  async function countSignalReceived(instanceId: string): Promise<number> {
    return orm.em.fork().count(WorkflowEvent, { workflowInstanceId: instanceId, eventType: 'SIGNAL_RECEIVED' })
  }

  it('runs both branches after an agent completion signal opens a fork', async () => {
    const instanceId = await seedRunningInstance()
    const em = orm.em.fork()
    const instance = await em.findOneOrFail(WorkflowInstance, { id: instanceId })
    const definition = await em.findOneOrFail(WorkflowDefinition, { id: instance.definitionId })
    definition.definition = {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'agent', stepName: 'Agent', stepType: 'AUTOMATED',
          activities: [{
            activityId: 'ask', activityName: 'Ask agent', activityType: 'INVOKE_AGENT',
            config: { agentId: 'test.agent', input: {}, onResult: { alwaysAsk: true } },
          }],
        },
        { stepId: 'fork', stepName: 'Fork', stepType: 'PARALLEL_FORK', config: { joinStepId: 'join' } },
        { stepId: 'review', stepName: 'Review', stepType: 'AUTOMATED' },
        { stepId: 'record', stepName: 'Record', stepType: 'AUTOMATED' },
        { stepId: 'join', stepName: 'Join', stepType: 'PARALLEL_JOIN', config: { forkStepId: 'fork' } },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 'start-agent', fromStepId: 'start', toStepId: 'agent', trigger: 'auto' },
        { transitionId: 'agent-fork', fromStepId: 'agent', toStepId: 'fork', trigger: 'auto' },
        { transitionId: 'fork-review', fromStepId: 'fork', toStepId: 'review', trigger: 'auto' },
        { transitionId: 'fork-record', fromStepId: 'fork', toStepId: 'record', trigger: 'auto' },
        { transitionId: 'review-join', fromStepId: 'review', toStepId: 'join', trigger: 'auto' },
        { transitionId: 'record-join', fromStepId: 'record', toStepId: 'join', trigger: 'auto' },
        { transitionId: 'join-end', fromStepId: 'join', toStepId: 'end', trigger: 'auto' },
      ],
    }
    instance.currentStepId = 'agent'
    instance.status = 'PAUSED'
    instance.waitVersion = 1
    await em.flush()
    await stepHandler.enterStep(em, instance, 'agent', { workflowContext: {} })

    const isolatedContainer = createContainer().register({
      em: asValue(em),
      eventLogger: asValue(eventLogger),
      stepHandler: asValue(stepHandler),
      transitionHandler: asValue(transitionHandler),
      workflowExecutor: asValue(workflowExecutor),
    })
    await sendSignal(em, isolatedContainer, {
      instanceId,
      signalName: 'agent_orchestrator.proposal.ready',
      agentOutcome: 'approved',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const verify = orm.em.fork()
    const completed = await verify.findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(completed).toMatchObject({ status: 'COMPLETED', currentStepId: 'end' })
    expect(Object.keys(completed.context.branches as object).sort()).toEqual(['fork-record', 'fork-review'])
    const branchSteps = await verify.find(StepInstance, {
      workflowInstanceId: instanceId,
      stepId: { $in: ['review', 'record'] },
    })
    expect(branchSteps.map(({ stepId, status }) => [stepId, status]).sort()).toEqual([
      ['record', 'COMPLETED'],
      ['review', 'COMPLETED'],
    ])
  })

  it('parks a consumed signal for attention when the definition has no continuation', async () => {
    const instanceId = await seedRunningInstance({ noContinuation: true })
    await park(instanceId)
    await deliver(orm.em.fork(), instanceId)
    const em = orm.em.fork()
    const instance = await em.findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(instance.status).toBe('PAUSED')
    expect(instance.metadata?.attention).toMatchObject({ reason: 'NO_VALID_TRANSITION', stepId: WAIT_STEP })
    expect(await countSignalReceived(instanceId)).toBe(1)
    expect(await em.count(WorkflowEvent, { workflowInstanceId: instanceId, eventType: 'ERROR_PARKED' })).toBe(1)
    expect(await em.count(StepInstance, { workflowInstanceId: instanceId, stepId: WAIT_STEP, status: 'ACTIVE' })).toBe(0)
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('refuses a delayed duplicate once the winner re-parked on the same step with a frozen clock', async () => {
    const instanceId = await seedParkedInstance()

    const loserReachedClaim = deferred()
    const releaseLoser = deferred()
    const loserEm = withGatedClaim(await preloadedEm(instanceId), async () => {
      loserReachedClaim.resolve()
      await releaseLoser.promise
    })
    const loser = deliver(loserEm, instanceId).then(
      () => null,
      (error: unknown) => error,
    )
    await loserReachedClaim.promise

    await deliver(orm.em.fork(), instanceId)
    await park(instanceId)

    releaseLoser.resolve()
    const loserError = await loser

    expect(loserError).toBeInstanceOf(SignalError)
    expect((loserError as SignalError).code).toBe('WORKFLOW_NOT_PAUSED')
    const final = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(final.status).toBe('PAUSED')
    expect(final.currentStepId).toBe(WAIT_STEP)
    expect(await countSignalReceived(instanceId)).toBe(1)
    expect(await orm.em.fork().count(StepInstance, { workflowInstanceId: instanceId, stepId: WAIT_STEP, status: 'ACTIVE' })).toBe(1)
  })

  it('strictly increases wait_version across park, claim and re-park even when the clock rolls back', async () => {
    const instanceId = await seedParkedInstance()
    const readVersion = async () => (await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })).waitVersion
    const parked = await readVersion()

    await deliver(orm.em.fork(), instanceId)
    const claimed = await readVersion()
    jest.setSystemTime(new Date(FROZEN_AT.getTime() - 60_000))
    await park(instanceId)
    const reparked = await readVersion()

    expect(typeof parked).toBe('number')
    expect(claimed).toBeGreaterThan(parked)
    expect(reparked).toBeGreaterThan(claimed)
  })

  it('delivers exactly once when a metadata-only write lands between the read and the claim', async () => {
    const instanceId = await seedParkedInstance()
    const parked = (await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })).waitVersion

    const deliveryReachedClaim = deferred()
    const releaseDelivery = deferred()
    const deliveryEm = withGatedClaim(await preloadedEm(instanceId), async () => {
      deliveryReachedClaim.resolve()
      await releaseDelivery.promise
    })
    const delivery = deliver(deliveryEm, instanceId).then(
      () => null,
      (error: unknown) => error,
    )
    await deliveryReachedClaim.promise

    const writerEm = orm.em.fork()
    const parkedRow = await writerEm.findOneOrFail(WorkflowInstance, { id: instanceId })
    parkedRow.metadata = { ...(parkedRow.metadata ?? {}), attention: { reason: 'DISPOSITION_SLA_BREACH', stepId: WAIT_STEP } }
    parkedRow.updatedAt = new Date()
    await writerEm.flush()
    const afterMetadataWrite = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(afterMetadataWrite.status).toBe('PAUSED')
    expect(afterMetadataWrite.waitVersion).toBe(parked)

    releaseDelivery.resolve()
    expect(await delivery).toBeNull()

    expect(await countSignalReceived(instanceId)).toBe(1)
    const final = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(final.status).toBe('RUNNING')
    expect(final.waitVersion).toBeGreaterThan(parked)
    expect((final.metadata as Record<string, unknown> | null)?.attention).toBeDefined()
  })

  it('still delivers to the new occurrence when the caller reads it after the re-park', async () => {
    const instanceId = await seedParkedInstance()
    await deliver(orm.em.fork(), instanceId)
    await park(instanceId)

    await deliver(orm.em.fork(), instanceId)

    expect(await countSignalReceived(instanceId)).toBe(2)
    const final = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(final.status).toBe('RUNNING')
  })

  it('keeps the open wait when a context writer loaded the instance before it parked', async () => {
    const instanceId = await seedRunningInstance()
    const writerEm = orm.em.fork()
    const writerInstance = await writerEm.findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(writerInstance.status).toBe('RUNNING')
    await park(instanceId)

    await expectStaleWriterKeepsOccurrence(instanceId, { em: writerEm, instance: writerInstance }, WAIT_STEP)

    expect(await countSignalReceived(instanceId)).toBe(1)
    const final = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(final.status).toBe('RUNNING')
  })

  it('keeps the open wait when a context writer loaded an earlier step that has since moved on', async () => {
    const instanceId = await seedParkedInstance()
    const writerEm = orm.em.fork()
    const writerInstance = await writerEm.findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(writerInstance.currentStepId).toBe(WAIT_STEP)
    await deliver(orm.em.fork(), instanceId)
    await park(instanceId, NEXT_WAIT_STEP)

    await expectStaleWriterKeepsOccurrence(instanceId, { em: writerEm, instance: writerInstance }, NEXT_WAIT_STEP)

    expect(await countSignalReceived(instanceId)).toBe(2)
    const final = await orm.em.fork().findOneOrFail(WorkflowInstance, { id: instanceId })
    expect(final.status).toBe('RUNNING')
  })

  it('still invalidates the wait when a stale writer moves the instance off it', async () => {
    const instanceId = await seedRunningInstance()
    const writerEm = orm.em.fork()
    const writerInstance = await writerEm.findOneOrFail(WorkflowInstance, { id: instanceId })
    await park(instanceId)
    const parked = await readWaitVersion(instanceId)

    writerInstance.status = 'CANCELLED'
    await writerEm.flush()

    expect(await readWaitVersion(instanceId)).toBeGreaterThan(parked)
    const refused = await deliver(orm.em.fork(), instanceId).then(() => null, (error: unknown) => error)
    expect(refused).toBeInstanceOf(SignalError)
    expect(await countSignalReceived(instanceId)).toBe(0)
  })

  describe('FORKED parallel branch signals (#13222)', () => {
    const BRANCH_A_SIGNAL = 'branch_a_approved'
    const BRANCH_B_SIGNAL = 'branch_b_approved'

    async function seedForkedSignalInstance(): Promise<{
      instanceId: string
      branchAId: string
      branchBId: string
      stepAId: string
    }> {
      const em = orm.em.fork()
      const definition = em.create(WorkflowDefinition, {
        workflowId: `wf_branch_signal_${randomUUID().slice(0, 8)}`,
        workflowName: 'Parallel branch signal persistence',
        version: 1,
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'fork', stepName: 'Fork', stepType: 'PARALLEL_FORK', config: { joinStepId: 'join' } },
            { stepId: 'wait_a', stepName: 'Wait A', stepType: 'WAIT_FOR_SIGNAL', signalConfig: { signalName: BRANCH_A_SIGNAL } },
            { stepId: 'wait_b', stepName: 'Wait B', stepType: 'WAIT_FOR_SIGNAL', signalConfig: { signalName: BRANCH_B_SIGNAL } },
            { stepId: 'join', stepName: 'Join', stepType: 'PARALLEL_JOIN', config: { forkStepId: 'fork' } },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [
            { transitionId: 'start-fork', fromStepId: 'start', toStepId: 'fork', trigger: 'auto' },
            { transitionId: 'fork-a', fromStepId: 'fork', toStepId: 'wait_a', trigger: 'auto' },
            { transitionId: 'fork-b', fromStepId: 'fork', toStepId: 'wait_b', trigger: 'auto' },
            { transitionId: 'a-join', fromStepId: 'wait_a', toStepId: 'join', trigger: 'auto' },
            { transitionId: 'b-join', fromStepId: 'wait_b', toStepId: 'join', trigger: 'auto' },
            { transitionId: 'join-end', fromStepId: 'join', toStepId: 'end', trigger: 'auto' },
          ],
        },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never)
      await em.persist(definition).flush()

      const now = new Date()
      const instance = em.create(WorkflowInstance, {
        definitionId: definition.id,
        workflowId: definition.workflowId,
        version: 1,
        status: 'FORKED',
        currentStepId: 'fork',
        activeForkStepId: 'fork',
        context: {},
        startedAt: now,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never)
      await em.persist(instance).flush()

      const branchA = em.create(WorkflowBranchInstance, {
        workflowInstanceId: instance.id,
        forkStepId: 'fork',
        joinStepId: 'join',
        branchKey: 'fork-a',
        parentBranchId: null,
        currentStepId: 'wait_a',
        status: 'PAUSED',
        contextNamespace: {},
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      } as never)
      const branchB = em.create(WorkflowBranchInstance, {
        workflowInstanceId: instance.id,
        forkStepId: 'fork',
        joinStepId: 'join',
        branchKey: 'fork-b',
        parentBranchId: null,
        currentStepId: 'wait_b',
        status: 'PAUSED',
        contextNamespace: {},
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      } as never)
      await em.persist([branchA, branchB]).flush()

      const stepA = em.create(StepInstance, {
        workflowInstanceId: instance.id,
        branchInstanceId: branchA.id,
        stepId: 'wait_a',
        stepName: 'Wait A',
        stepType: 'WAIT_FOR_SIGNAL',
        status: 'ACTIVE',
        enteredAt: now,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never)
      const stepB = em.create(StepInstance, {
        workflowInstanceId: instance.id,
        branchInstanceId: branchB.id,
        stepId: 'wait_b',
        stepName: 'Wait B',
        stepType: 'WAIT_FOR_SIGNAL',
        status: 'ACTIVE',
        enteredAt: now,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never)
      await em.persist([stepA, stepB]).flush()

      return {
        instanceId: instance.id,
        branchAId: branchA.id,
        branchBId: branchB.id,
        stepAId: stepA.id,
      }
    }

    it('commits the resumed branch and exactly one receipt, then declines a stale delivery with WORKFLOW_NOT_PAUSED and no extra receipt', async () => {
      const { instanceId, branchAId, branchBId, stepAId } = await seedForkedSignalInstance()

      const loserReachedTx = deferred()
      const releaseLoser = deferred()
      const loserEm = withGatedTransaction(orm.em.fork(), async () => {
        loserReachedTx.resolve()
        await releaseLoser.promise
      })

      const loserDelivery = sendSignal(loserEm, container as never, {
        instanceId,
        signalName: BRANCH_A_SIGNAL,
        payload: { approvedBy: 'loser' },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }).then(
        () => null,
        (error: unknown) => error,
      )
      await loserReachedTx.promise

      // Winner runs and commits branch A resume + SIGNAL_RECEIVED while loser is held before its transaction.
      await sendSignal(orm.em.fork(), container as never, {
        instanceId,
        signalName: BRANCH_A_SIGNAL,
        payload: { approvedBy: 'winner' },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(executeWorkflow).toHaveBeenCalledTimes(1)

      releaseLoser.resolve()
      const loserError = await loserDelivery
      expect(loserError).toBeInstanceOf(SignalError)
      expect((loserError as SignalError).code).toBe('WORKFLOW_NOT_PAUSED')
      expect((loserError as SignalError).message).toBe('This run was already resumed by another request.')
      expect(executeWorkflow).toHaveBeenCalledTimes(1)

      const verify = orm.em.fork()
      const branchA = await verify.findOneOrFail(WorkflowBranchInstance, { id: branchAId })
      const branchB = await verify.findOneOrFail(WorkflowBranchInstance, { id: branchBId })
      const stepA = await verify.findOneOrFail(StepInstance, { id: stepAId })
      expect(branchA.status).toBe('ACTIVE')
      expect(branchA.contextNamespace).toMatchObject({ approvedBy: 'winner' })
      expect(branchB.status).toBe('PAUSED')
      expect(stepA.status).toBe('COMPLETED')

      const receipts = await verify.find(WorkflowEvent, {
        workflowInstanceId: instanceId,
        eventType: 'SIGNAL_RECEIVED',
      })
      expect(receipts).toHaveLength(1)
      expect(receipts[0]).toMatchObject({
        branchInstanceId: branchAId,
        stepInstanceId: stepAId,
        eventData: { signalName: BRANCH_A_SIGNAL, branch: true },
      })
    })

    it('rolls back persisted branch and step state in PostgreSQL when receipt logging fails inside the transaction', async () => {
      const { instanceId, branchAId, stepAId } = await seedForkedSignalInstance()
      const receiptError = new Error('simulated receipt write failure')
      const failingContainer = {
        resolve: (name: string) => {
          if (name === 'eventLogger') {
            return {
              ...eventLogger,
              logWorkflowEvent: jest.fn().mockRejectedValueOnce(receiptError),
            }
          }
          return container.resolve(name)
        },
      }

      await expect(
        sendSignal(orm.em.fork(), failingContainer as never, {
          instanceId,
          signalName: BRANCH_A_SIGNAL,
          payload: { approvedBy: 'rolled-back' },
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
        }),
      ).rejects.toBe(receiptError)
      expect(executeWorkflow).not.toHaveBeenCalled()

      const afterRollback = orm.em.fork()
      const rolledBackBranch = await afterRollback.findOneOrFail(WorkflowBranchInstance, { id: branchAId })
      const rolledBackStep = await afterRollback.findOneOrFail(StepInstance, { id: stepAId })
      expect(rolledBackBranch.status).toBe('PAUSED')
      expect(rolledBackBranch.contextNamespace).toEqual({})
      expect(rolledBackStep.status).toBe('ACTIVE')
      expect(await countSignalReceived(instanceId)).toBe(0)

      // A subsequent retry succeeds cleanly because the failed transaction rolled back.
      await sendSignal(orm.em.fork(), container as never, {
        instanceId,
        signalName: BRANCH_A_SIGNAL,
        payload: { approvedBy: 'retried' },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(executeWorkflow).toHaveBeenCalledTimes(1)

      const afterRetry = orm.em.fork()
      const resumedBranch = await afterRetry.findOneOrFail(WorkflowBranchInstance, { id: branchAId })
      const exitedStep = await afterRetry.findOneOrFail(StepInstance, { id: stepAId })
      expect(resumedBranch.status).toBe('ACTIVE')
      expect(resumedBranch.contextNamespace).toMatchObject({ approvedBy: 'retried' })
      expect(exitedStep.status).toBe('COMPLETED')
      expect(await countSignalReceived(instanceId)).toBe(1)
    })
  })
})
