/**
 * Agent Orchestrator write races on real PostgreSQL 16 (audit C1, C2, C6, C7).
 *
 * The unit tests model the guarded writes with fake EntityManagers. This file runs
 * the same code paths on MikroORM v7 and PostgreSQL, where a conditional UPDATE
 * blocks on the row lock of an uncommitted writer and re-evaluates its predicate
 * once that writer commits, so each test parks a competing writer inside an open
 * transaction and proves the guarded path waits for it and then loses.
 */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { asValue, createContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  AgentEvalAssertion,
  AgentEvalCase,
  AgentEvalCaseRun,
  AgentEvalResult,
  AgentEvalSetSnapshot,
  AgentEvalSuiteRun,
  AgentProposal,
  AgentRun,
  ProcessDefinition,
  ProcessInstance,
} from '../data/entities'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => undefined),
}))
jest.mock('../lib/disposition/resume', () => ({
  resumeWorkflowForProposal: jest.fn(async () => undefined),
}))

import { emitAgentOrchestratorEvent } from '../events'
import { disposeProposalCommand, type DisposeProposalCommandInput } from '../commands/dispose'
import { cancelEvalRunCommand, completeEvalRunCommand } from '../commands/evalRuns'
import { recomputeProcessInstance } from '../lib/processes/processProjection'
import { executeCaseRun, resolveAbandonedCaseRunLimitMs } from '../lib/eval/evalReplayService'
import handleProcessEventTrigger from '../subscribers/process-event-trigger'

const EXPLICIT_URL = process.env.OM_WORKFLOWS_PG_URL ?? ''
const runsAgainstPostgres = Boolean(EXPLICIT_URL) || process.env.OM_PG_INTEGRATION === '1'
const maybe = runsAgainstPostgres ? describe : describe.skip

const BLOCKED_PROBE_MS = 300
const OPTION_PAYLOAD = {
  options: [{ id: 'advance', label: 'Advance', confidence: 0.7, actions: [{ type: 'set_stage', payload: {} }] }],
}

type Settled<T> = { settled: boolean; promise: Promise<T> }

function track<T>(promise: Promise<T>): Settled<T> {
  const state: Settled<T> = { settled: false, promise }
  state.promise = promise.finally(() => {
    state.settled = true
  })
  return state
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function emittedEvents(eventId: string) {
  return (emitAgentOrchestratorEvent as jest.Mock).mock.calls.filter(([emitted]) => emitted === eventId)
}

maybe('agent_orchestrator write races on PostgreSQL', () => {
  let orm: MikroORM
  let stopContainer: (() => Promise<void>) | undefined
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const scope = { tenantId, organizationId }

  beforeAll(async () => {
    let clientUrl = EXPLICIT_URL
    if (!clientUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      const container = await new GenericContainer('postgres:16')
        .withEnvironment({ POSTGRES_DB: 'om_ao_races', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'postgres' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      clientUrl = `postgres://postgres:postgres@${container.getHost()}:${container.getMappedPort(5432)}/om_ao_races`
      stopContainer = async () => {
        await container.stop()
      }
    }
    orm = await MikroORM.init({
      entities: [
        AgentProposal,
        AgentRun,
        ProcessDefinition,
        ProcessInstance,
        AgentEvalAssertion,
        AgentEvalCase,
        AgentEvalCaseRun,
        AgentEvalResult,
        AgentEvalSetSnapshot,
        AgentEvalSuiteRun,
      ],
      clientUrl,
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
    })
    await orm.schema.refresh()
  }, 120_000)

  afterAll(async () => {
    if (orm) await orm.close(true)
    if (stopContainer) await stopContainer()
  })

  beforeEach(() => {
    ;(emitAgentOrchestratorEvent as jest.Mock).mockClear()
  })

  function commandCtx(): CommandRuntimeContext {
    const container = createContainer().register({
      em: asValue(orm.em),
      commandBus: asValue({ execute: async () => ({ result: {} }) }),
    })
    return {
      container,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
      request: new Request('http://test/dispose', { method: 'POST' }),
    } as unknown as CommandRuntimeContext
  }

  async function holdOpen(work: (tx: EntityManager) => Promise<void>) {
    const tx = orm.em.fork()
    await tx.begin()
    await work(tx)
    return {
      commit: () => tx.commit(),
      rollback: () => tx.rollback(),
    }
  }

  describe('proposal verdicts (C1)', () => {
    async function seedProposal(): Promise<string> {
      const em = orm.em.fork()
      const proposal = em.create(AgentProposal, {
        ...scope,
        runId: randomUUID(),
        agentId: 'deals.health_check',
        source: 'runtime',
        disposition: 'pending',
        confidence: 0.7,
        payload: OPTION_PAYLOAD,
      } as never)
      await em.flush()
      return (proposal as AgentProposal).id
    }

    const verdict = (proposalId: string, disposition: 'approved' | 'rejected'): DisposeProposalCommandInput =>
      disposition === 'approved'
        ? { proposalId, ...scope, userId: randomUUID(), disposition, selectedOptionId: 'advance' }
        : { proposalId, ...scope, userId: randomUUID(), disposition, reason: 'not now' }

    async function storedDisposition(proposalId: string) {
      const row = await orm.em.fork().findOne(AgentProposal, { id: proposalId }, { fields: ['id', 'disposition'] })
      return row?.disposition
    }

    test('a verdict waiting on an uncommitted different verdict gets 409 and emits nothing', async () => {
      const proposalId = await seedProposal()
      const competitor = await holdOpen(async (tx) => {
        await tx.nativeUpdate(AgentProposal, { id: proposalId, disposition: 'pending' }, { disposition: 'rejected' })
      })

      const approve = track(disposeProposalCommand.execute(verdict(proposalId, 'approved'), commandCtx()))
      await sleep(BLOCKED_PROBE_MS)
      expect(approve.settled).toBe(false)

      await competitor.commit()
      const outcome = await approve.promise.then(
        () => null,
        (error: unknown) => error,
      )
      expect(isCrudHttpError(outcome)).toBe(true)
      expect((outcome as { status: number }).status).toBe(409)
      expect(await storedDisposition(proposalId)).toBe('rejected')
      expect(emittedEvents('agent_orchestrator.proposal.disposed')).toHaveLength(0)
    })

    test('a verdict waiting on the same uncommitted verdict returns the stored result', async () => {
      const proposalId = await seedProposal()
      const competitor = await holdOpen(async (tx) => {
        await tx.nativeUpdate(AgentProposal, { id: proposalId, disposition: 'pending' }, { disposition: 'approved' })
      })

      const approve = track(disposeProposalCommand.execute(verdict(proposalId, 'approved'), commandCtx()))
      await sleep(BLOCKED_PROBE_MS)
      expect(approve.settled).toBe(false)

      await competitor.commit()
      const result = await approve.promise
      expect(result.disposition).toBe('approved')
      expect(emittedEvents('agent_orchestrator.proposal.disposed')).toHaveLength(0)
    })

    test('a verdict proceeds when the competing writer rolls back', async () => {
      const proposalId = await seedProposal()
      const competitor = await holdOpen(async (tx) => {
        await tx.nativeUpdate(AgentProposal, { id: proposalId, disposition: 'pending' }, { disposition: 'rejected' })
      })

      const approve = track(disposeProposalCommand.execute(verdict(proposalId, 'approved'), commandCtx()))
      await sleep(BLOCKED_PROBE_MS)
      await competitor.rollback()

      const result = await approve.promise
      expect(result.disposition).toBe('approved')
      expect(await storedDisposition(proposalId)).toBe('approved')
      expect(emittedEvents('agent_orchestrator.proposal.disposed')).toHaveLength(1)
    })

    test('two simultaneous different verdicts: exactly one commits', async () => {
      const proposalId = await seedProposal()

      const settled = await Promise.allSettled([
        disposeProposalCommand.execute(verdict(proposalId, 'approved'), commandCtx()),
        disposeProposalCommand.execute(verdict(proposalId, 'rejected'), commandCtx()),
      ])

      const fulfilled = settled.filter(
        (outcome): outcome is PromiseFulfilledResult<{ disposition: string }> => outcome.status === 'fulfilled',
      )
      const rejected = settled.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect((rejected[0].reason as { status: number }).status).toBe(409)
      expect(await storedDisposition(proposalId)).toBe(fulfilled[0].value.disposition)
      expect(emittedEvents('agent_orchestrator.proposal.disposed')).toHaveLength(1)
    })
  })

  describe('process projection (C2)', () => {
    async function seedExecution(): Promise<string> {
      const workflowInstanceId = randomUUID()
      const em = orm.em.fork()
      em.create(ProcessInstance, {
        ...scope,
        workflowInstanceId,
        status: 'running',
        milestonesReached: [],
        openedAt: new Date(),
        lastActivityAt: new Date(),
      } as never)
      em.create(AgentRun, {
        ...scope,
        agentId: 'deals.health_check',
        workflowInstanceId,
        status: 'completed',
        input: {},
      } as never)
      await em.flush()
      return workflowInstanceId
    }

    async function storedExecution(workflowInstanceId: string) {
      return orm.em.fork().findOne(ProcessInstance, { workflowInstanceId })
    }

    test('a recompute waits for an uncommitted terminal write and keeps it and its milestone', async () => {
      const workflowInstanceId = await seedExecution()
      const terminalWriter = await holdOpen(async (tx) => {
        const row = await tx.findOne(ProcessInstance, { workflowInstanceId }, { lockMode: LockMode.PESSIMISTIC_WRITE })
        if (!row) throw new Error('[test] execution row missing')
        row.status = 'completed'
        row.milestonesReached = [{ key: 'approved', reachedAt: new Date().toISOString() }] as never
        await tx.flush()
      })

      const recompute = track(recomputeProcessInstance(orm.em.fork(), scope, workflowInstanceId))
      await sleep(BLOCKED_PROBE_MS)
      expect(recompute.settled).toBe(false)

      await terminalWriter.commit()
      const result = await recompute.promise
      expect(result?.status).toBe('completed')
      const stored = await storedExecution(workflowInstanceId)
      expect(stored?.status).toBe('completed')
      expect(stored?.milestonesReached).toEqual([expect.objectContaining({ key: 'approved' })])
    })

    test('a recompute on an EntityManager that already holds a stale copy reads the locked row', async () => {
      const workflowInstanceId = await seedExecution()
      const em = orm.em.fork()
      const stale = await em.findOne(ProcessInstance, { workflowInstanceId })
      expect(stale?.status).toBe('running')
      await orm.em.fork().nativeUpdate(ProcessInstance, { workflowInstanceId }, { status: 'cancelled' })

      const result = await recomputeProcessInstance(em, scope, workflowInstanceId)
      expect(result?.status).toBe('cancelled')
      expect((await storedExecution(workflowInstanceId))?.status).toBe('cancelled')
    })

    test('a recompute nested in an outer transaction runs on a savepoint', async () => {
      const workflowInstanceId = await seedExecution()
      const result = await orm.em.fork().transactional((tx) => recomputeProcessInstance(tx, scope, workflowInstanceId))
      expect(result?.status).toBe('running')
    })
  })

  describe('eval runs (C7)', () => {
    async function seedSuiteRun(status: string, caseStatus: string): Promise<{ suiteRunId: string; caseRunId: string }> {
      const em = orm.em.fork()
      const suiteRun = em.create(AgentEvalSuiteRun, {
        ...scope,
        agentDefinitionId: 'deals.health_check',
        trigger: 'manual',
        judgeMayGate: false,
        caseCount: 1,
        status,
        errorCount: 0,
      } as never) as AgentEvalSuiteRun
      await em.flush()
      const caseRun = em.create(AgentEvalCaseRun, {
        ...scope,
        suiteRunId: suiteRun.id,
        evalCaseId: randomUUID(),
        status: caseStatus,
      } as never) as AgentEvalCaseRun
      await em.flush()
      return { suiteRunId: suiteRun.id, caseRunId: caseRun.id }
    }

    async function storedSuiteRun(suiteRunId: string) {
      return orm.em.fork().findOne(AgentEvalSuiteRun, { id: suiteRunId }, { fields: ['id', 'status', 'outcome'] })
    }

    test('complete waiting on an uncommitted cancel leaves the run cancelled and emits no completed event', async () => {
      const { suiteRunId } = await seedSuiteRun('running', 'passed')
      const cancel = await holdOpen(async (tx) => {
        await tx.nativeUpdate(AgentEvalSuiteRun, { id: suiteRunId }, { status: 'cancelled', finishedAt: new Date() })
      })

      const complete = track(completeEvalRunCommand.execute({ ...scope, suiteRunId }, commandCtx()))
      await sleep(BLOCKED_PROBE_MS)
      expect(complete.settled).toBe(false)

      await cancel.commit()
      const result = await complete.promise
      expect(result.status).toBe('cancelled')
      const stored = await storedSuiteRun(suiteRunId)
      expect(stored?.status).toBe('cancelled')
      expect(stored?.outcome ?? null).toBeNull()
      expect(emittedEvents('agent_orchestrator.eval_suite_run.completed')).toHaveLength(0)
    })

    test('cancel waiting on an uncommitted completion leaves the run completed', async () => {
      const { suiteRunId, caseRunId } = await seedSuiteRun('running', 'pending')
      const completion = await holdOpen(async (tx) => {
        await tx.nativeUpdate(AgentEvalSuiteRun, { id: suiteRunId }, { status: 'completed' })
      })

      const cancel = track(cancelEvalRunCommand.execute({ ...scope, suiteRunId }, commandCtx()))
      await sleep(BLOCKED_PROBE_MS)
      expect(cancel.settled).toBe(false)

      await completion.commit()
      const result = await cancel.promise
      expect(result.status).toBe('completed')
      expect((await storedSuiteRun(suiteRunId))?.status).toBe('completed')
      const caseRun = await orm.em.fork().findOne(AgentEvalCaseRun, { id: caseRunId }, { fields: ['id', 'status'] })
      expect(caseRun?.status).toBe('pending')
    })

    test.each(['pending', 'running'])('cancel skips %s case runs in the same transaction', async (caseStatus) => {
      const { suiteRunId, caseRunId } = await seedSuiteRun('running', caseStatus)

      const result = await cancelEvalRunCommand.execute({ ...scope, suiteRunId }, commandCtx())

      expect(result.status).toBe('cancelled')
      const caseRun = await orm.em.fork().findOne(AgentEvalCaseRun, { id: caseRunId }, { fields: ['id', 'status'] })
      expect(caseRun?.status).toBe('skipped')
    })

    test('a worker finishing while another case is still in flight leaves completion to the last one', async () => {
      const { suiteRunId } = await seedSuiteRun('running', 'passed')
      const em = orm.em.fork()
      const secondCaseRun = em.create(AgentEvalCaseRun, {
        ...scope,
        suiteRunId,
        evalCaseId: randomUUID(),
        status: 'running',
      } as never) as AgentEvalCaseRun
      await em.flush()
      const otherWorker = await holdOpen(async (tx) => {
        await tx.nativeUpdate(AgentEvalCaseRun, { id: secondCaseRun.id }, { status: 'error', errorMessage: 'boom' })
      })

      const early = await completeEvalRunCommand.execute({ ...scope, suiteRunId }, commandCtx())
      expect(early.status).toBe('running')
      expect((await storedSuiteRun(suiteRunId))?.status).toBe('running')
      expect(emittedEvents('agent_orchestrator.eval_suite_run.completed')).toHaveLength(0)

      await otherWorker.commit()
      const last = await completeEvalRunCommand.execute({ ...scope, suiteRunId }, commandCtx())
      expect(last.status).toBe('completed')
      expect(last.errorCount).toBe(1)
      const stored = await orm.em.fork().findOne(AgentEvalSuiteRun, { id: suiteRunId }, { fields: ['id', 'status', 'errorCount'] })
      expect(stored).toMatchObject({ status: 'completed', errorCount: 1 })
      expect(emittedEvents('agent_orchestrator.eval_suite_run.completed')).toHaveLength(1)
    })

    test('a worker finishing a stale case while the abandoned-case sweep runs wins', async () => {
      const { suiteRunId, caseRunId } = await seedSuiteRun('running', 'running')
      const staleSince = new Date(Date.now() - 2 * resolveAbandonedCaseRunLimitMs())
      await orm.em.fork().nativeUpdate(AgentEvalCaseRun, { id: caseRunId }, { updatedAt: staleSince })
      const finishingWorker = await holdOpen(async (tx) => {
        await tx.nativeUpdate(
          AgentEvalCaseRun,
          { id: caseRunId, status: 'running' },
          { status: 'passed', passed: true, score: 1, updatedAt: new Date() },
        )
      })

      const complete = track(completeEvalRunCommand.execute({ ...scope, suiteRunId }, commandCtx()))
      await sleep(BLOCKED_PROBE_MS)
      expect(complete.settled).toBe(false)

      await finishingWorker.commit()
      const result = await complete.promise
      expect(result).toMatchObject({ status: 'completed', errorCount: 0 })
      const caseRun = await orm.em
        .fork()
        .findOne(AgentEvalCaseRun, { id: caseRunId }, { fields: ['id', 'status', 'errorMessage'] })
      expect(caseRun?.status).toBe('passed')
      expect(caseRun?.errorMessage ?? null).toBeNull()
    })

    test('the abandoned-case sweep marks a stale running case as error and the suite completes', async () => {
      const { suiteRunId, caseRunId } = await seedSuiteRun('running', 'running')
      const staleSince = new Date(Date.now() - 2 * resolveAbandonedCaseRunLimitMs())
      await orm.em.fork().nativeUpdate(AgentEvalCaseRun, { id: caseRunId }, { updatedAt: staleSince })

      const result = await completeEvalRunCommand.execute({ ...scope, suiteRunId }, commandCtx())

      expect(result).toMatchObject({ status: 'completed', errorCount: 1 })
      const caseRun = await orm.em
        .fork()
        .findOne(AgentEvalCaseRun, { id: caseRunId }, { fields: ['id', 'status', 'errorMessage'] })
      expect(caseRun).toMatchObject({ status: 'error', errorMessage: '[internal] eval_case_worker_lost' })
    })

    test('a case run claimed by another worker is left alone', async () => {
      const { caseRunId } = await seedSuiteRun('running', 'pending')
      const otherWorker = await holdOpen(async (tx) => {
        await tx.nativeUpdate(AgentEvalCaseRun, { id: caseRunId, status: 'pending' }, { status: 'running' })
      })
      const container = createContainer().register({ em: asValue(orm.em) })

      const replay = track(executeCaseRun(container, caseRunId, scope, randomUUID()))
      await sleep(BLOCKED_PROBE_MS)
      expect(replay.settled).toBe(false)

      await otherWorker.commit()
      const outcome = await replay.promise
      expect(outcome).toMatchObject({ caseRunId, status: 'running' })
      expect(emittedEvents('agent_orchestrator.eval_case_run.started')).toHaveLength(0)
      expect(emittedEvents('agent_orchestrator.eval_case_run.completed')).toHaveLength(0)
    })
  })

  describe('event triggers (C6)', () => {
    const EVENT = 'claims.claim.reported'

    async function seedDefinition(config: Record<string, unknown>): Promise<string> {
      const em = orm.em.fork()
      const definition = em.create(ProcessDefinition, {
        ...scope,
        key: `claims-${randomUUID()}`,
        name: 'Claims intake',
        workflowId: 'claims.intake',
        enabled: true,
        triggers: [{ kind: 'event', eventPattern: EVENT, config, priority: 0, enabled: true }],
      } as never) as ProcessDefinition
      await em.flush()
      return definition.id
    }

    function startingCommandBus(processDefinitionId: string) {
      return {
        execute: jest.fn(async () => {
          const em = orm.em.fork()
          em.create(ProcessInstance, {
            ...scope,
            processDefinitionId,
            workflowInstanceId: randomUUID(),
            status: 'running',
            triggeredByKind: 'event',
            triggeredByRef: EVENT,
            openedAt: new Date(),
            lastActivityAt: new Date(),
          } as never)
          await em.flush()
          return { result: {} }
        }),
      }
    }

    async function fire(commandBus: ReturnType<typeof startingCommandBus>, count: number) {
      const container = createContainer().register({ em: asValue(orm.em), commandBus: asValue(commandBus) })
      await Promise.all(
        Array.from({ length: count }, (_, index) =>
          handleProcessEventTrigger(
            { id: `claim-${index}` },
            {
              container,
              resolve: container.resolve.bind(container) as <T = unknown>(name: string) => T,
              eventName: EVENT,
              tenantId,
              organizationId,
            } as never,
          ),
        ),
      )
    }

    async function startedCount(processDefinitionId: string) {
      return orm.em.fork().count(ProcessInstance, { processDefinitionId })
    }

    test('simultaneous events under maxConcurrentInstances=1 start one execution', async () => {
      const definitionId = await seedDefinition({ maxConcurrentInstances: 1 })
      const commandBus = startingCommandBus(definitionId)

      await fire(commandBus, 6)

      expect(commandBus.execute).toHaveBeenCalledTimes(1)
      expect(await startedCount(definitionId)).toBe(1)
    })

    test('simultaneous events inside the debounce window start one execution', async () => {
      const definitionId = await seedDefinition({ debounceMs: 60_000 })
      const commandBus = startingCommandBus(definitionId)

      await fire(commandBus, 6)

      expect(commandBus.execute).toHaveBeenCalledTimes(1)
      expect(await startedCount(definitionId)).toBe(1)
    })

    test('a soft-deleted execution does not count toward the cap', async () => {
      const definitionId = await seedDefinition({ maxConcurrentInstances: 1 })
      const seedEm = orm.em.fork()
      seedEm.create(ProcessInstance, {
        ...scope,
        processDefinitionId: definitionId,
        workflowInstanceId: randomUUID(),
        status: 'running',
        openedAt: new Date(),
        lastActivityAt: new Date(),
        deletedAt: new Date(),
      } as never)
      await seedEm.flush()
      const commandBus = startingCommandBus(definitionId)

      await fire(commandBus, 1)

      expect(commandBus.execute).toHaveBeenCalledTimes(1)
    })
  })
})
