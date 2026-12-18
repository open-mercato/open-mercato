import fs from 'node:fs'
import path from 'node:path'
import { asValue, createContainer } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { tryPublishProcessStart } from '../lib/processes/startPublication'
import '../commands/processes'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import type { ProcessTrigger } from '../data/validators'

jest.mock('../lib/processes/startPublication', () => ({ tryPublishProcessStart: jest.fn(async () => true) }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'), reportTelemetryError: jest.fn() }))

import handle from '../subscribers/process-event-trigger'
import { readMigrationsSql } from './helpers/migrations'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const TASK_ID = '44444444-4444-4444-8444-444444444444'

type Row = Record<string, unknown>

/**
 * Stand-in for the containment probe the real dispatcher runs against the GIN
 * index: the fake connection re-implements `triggers @> '[{...}]'` over the
 * seeded rows, so the test exercises the SAME candidate-pattern set the index
 * would be asked for (exact id plus every trailing-wildcard prefix).
 */
function createFakeEm() {
  const stores = new Map<unknown, Row[]>()
  function storeFor(entity: unknown): Row[] {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  function matchesValue(actual: unknown, expected: unknown): boolean {
    if (expected && typeof expected === 'object' && '$gte' in (expected as Row)) {
      const bound = (expected as { $gte: Date }).$gte
      return actual instanceof Date && actual.getTime() >= bound.getTime()
    }
    if (expected && typeof expected === 'object' && '$in' in (expected as Row)) {
      return (expected as { $in: unknown[] }).$in.includes(actual)
    }
    // The concurrency probe asks for executions that have NOT terminated: the
    // status vocabulary is the projection's derived one, so "still going" is
    // everything outside the terminal set rather than a single 'running' value.
    if (expected && typeof expected === 'object' && '$nin' in (expected as Row)) {
      return !(expected as { $nin: unknown[] }).$nin.includes(actual)
    }
    return (actual ?? null) === expected
  }
  function matches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, value]) => matchesValue(row[key], value))
  }
  const executed: string[] = []
  const lockKeys: string[] = []
  let transactionChain: Promise<unknown> = Promise.resolve()
  const em = {
    fork() {
      return em
    },
    async transactional<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      const run = transactionChain.then(() => work(em))
      transactionChain = run.catch(() => undefined)
      return run
    },
    async execute(sql: string, params: unknown[] = []) {
      if (!sql.includes('pg_try_advisory_xact_lock')) throw new Error(`[test] unexpected SQL: ${sql}`)
      lockKeys.push(String(params[0]))
      return [{ locked: true }]
    },
    getConnection() {
      return {
        async execute(sql: string, params: unknown[]) {
          executed.push(sql)
          const [tenantId, organizationId, ...patternParams] = params as string[]
          const wanted = patternParams.map(
            (raw) => (JSON.parse(raw) as Array<{ eventPattern: string }>)[0].eventPattern,
          )
          return storeFor(ProcessDefinition)
            .filter(
              (row) =>
                row.tenantId === tenantId &&
                row.organizationId === organizationId &&
                row.enabled === true &&
                (row.deletedAt ?? null) === null &&
                ((row.triggers ?? []) as ProcessTrigger[]).some(
                  (trigger) => trigger.kind === 'event' && wanted.includes(trigger.eventPattern),
                ),
            )
            .map((row) => ({ id: row.id }))
        },
      }
    },
    async findOne(entity: unknown, where: Row) {
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Row, opts?: { limit?: number }) {
      const rows = storeFor(entity).filter((row) => matches(row, where))
      return typeof opts?.limit === 'number' ? rows.slice(0, opts.limit) : rows
    },
    create(_entity: unknown, data: Row) {
      return { id: '55555555-5555-4555-8555-555555555555', ...data }
    },
    persist(row: Row) {
      storeFor(ProcessInstance).push(row)
      return em
    },
    async flush() {},
    async count(entity: unknown, where: Row) {
      return storeFor(entity).filter((row) => matches(row, where)).length
    },
  }
  return { em: em as unknown as EntityManager, storeFor, executed, lockKeys }
}

function seed(storeFor: (entity: unknown) => Row[], trigger: Partial<ProcessTrigger> = {}, definition: Row = {}) {
  storeFor(ProcessDefinition).push({
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    enabled: true,
    deletedAt: null,
    createdAt: new Date(0),
    triggers: [
      {
        kind: 'event',
        eventPattern: 'claims.claim.reported',
        config: { contextMapping: [{ targetKey: 'claimId', sourceExpression: 'id' }] },
        priority: 0,
        enabled: true,
        ...trigger,
      },
      { kind: 'manual', requireFeatures: [] },
    ],
    ...definition,
  })
}

function makeCtx(em: EntityManager, executeMock: jest.Mock, eventName: string) {
  const container = createContainer().register({
    em: asValue(em),
    commandBus: asValue({ execute: executeMock }),
  })
  return {
    container,
    resolve: container.resolve.bind(container),
    eventName,
    tenantId: TENANT,
    organizationId: ORG,
  }
}

describe('process-event-trigger subscriber (declared triggers list)', () => {
  it('starts an execution for a matching event with mapped input and event provenance', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor)
    const execute = jest.fn(async () => ({ result: { executionId: 'x' } }))

    await handle({ id: 'claim-9', status: 'open' }, makeCtx(em, execute, 'claims.claim.reported'))

    expect(execute).toHaveBeenCalledWith(
      'agent_orchestrator.processes.startExecution',
      expect.objectContaining({
        input: expect.objectContaining({
          processDefinitionId: TASK_ID,
          input: { claimId: 'claim-9' },
          triggeredBy: { kind: 'event', ref: 'claims.claim.reported' },
        }),
      }),
    )
  })

  it('still matches a trailing-wildcard pattern (containment on the derived candidates)', async () => {
    const { em, storeFor, executed } = createFakeEm()
    seed(storeFor, { eventPattern: 'claims.*' })
    const execute = jest.fn(async () => ({ result: { executionId: 'x' } }))

    await handle({ id: 'claim-9' }, makeCtx(em, execute, 'claims.claim.reported'))

    expect(execute).toHaveBeenCalledTimes(1)
    // Wildcards are served by the same indexed containment probe, not a scan.
    expect(executed[0]).toContain('"triggers" @> ?::jsonb')
  })

  it('never fires for excluded prefixes (incl. its own module → no recursion)', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { eventPattern: 'agent_orchestrator.process.execution.started' })
    const execute = jest.fn()

    await handle({}, makeCtx(em, execute, 'agent_orchestrator.process.execution.started'))
    await handle({}, makeCtx(em, execute, 'workflows.instance.completed'))
    await handle({}, makeCtx(em, execute, 'queue.job.enqueued'))

    expect(execute).not.toHaveBeenCalled()
  })

  it('skips a filtered-out payload and disabled definitions', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { config: { filterConditions: [{ field: 'status', operator: 'eq', value: 'open' }] } })
    const execute = jest.fn()

    await handle({ id: 'c', status: 'closed' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).not.toHaveBeenCalled()

    storeFor(ProcessDefinition)[0].enabled = false
    await handle({ id: 'c', status: 'open' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).not.toHaveBeenCalled()
  })

  it('skips a disabled event trigger on an otherwise live definition', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { enabled: false })
    const execute = jest.fn()

    await handle({ id: 'c' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).not.toHaveBeenCalled()
  })

  it('respects maxConcurrentInstances against executions that have not terminated', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { config: { maxConcurrentInstances: 1 } })
    storeFor(ProcessInstance).push({
      id: 'running-1',
      processDefinitionId: TASK_ID,
      tenantId: TENANT,
      organizationId: ORG,
      status: 'running',
    })
    const execute = jest.fn()

    await handle({ id: 'c' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).not.toHaveBeenCalled()
  })

  it('debounces against a recent execution carrying the same event provenance', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { config: { debounceMs: 60_000 } })
    storeFor(ProcessInstance).push({
      id: 'recent-1',
      processDefinitionId: TASK_ID,
      tenantId: TENANT,
        organizationId: ORG,
      status: 'completed',
      createdAt: new Date(),
      triggeredBy: { kind: 'event', ref: 'claims.claim.reported' },
      triggeredByKind: 'event',
      triggeredByRef: 'claims.claim.reported',
    })
    const execute = jest.fn()

    await handle({ id: 'c' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).not.toHaveBeenCalled()
  })

  it('still debounces when more than 20 other executions of the definition landed inside the window', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { config: { debounceMs: 60_000 } })
    const now = Date.now()
    storeFor(ProcessInstance).push({
      id: 'event-started',
      processDefinitionId: TASK_ID,
      tenantId: TENANT,
        organizationId: ORG,
      status: 'running',
      createdAt: new Date(now - 30_000),
      triggeredByKind: 'event',
      triggeredByRef: 'claims.claim.reported',
    })
    for (let index = 0; index < 25; index += 1) {
      storeFor(ProcessInstance).push({
        id: `manual-${index}`,
        processDefinitionId: TASK_ID,
        tenantId: TENANT,
        organizationId: ORG,
        status: 'running',
        createdAt: new Date(now - 1_000 + index),
        triggeredByKind: index % 2 === 0 ? 'manual' : 'schedule',
        triggeredByRef: null,
      })
    }
    const execute = jest.fn()

    await handle({ id: 'c' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not debounce on an execution started by a different trigger or outside the window', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { config: { debounceMs: 60_000 } })
    storeFor(ProcessInstance).push(
      {
        id: 'other-event',
        processDefinitionId: TASK_ID,
        tenantId: TENANT,
        organizationId: ORG,
        status: 'running',
        createdAt: new Date(),
        triggeredByKind: 'event',
        triggeredByRef: 'claims.claim.closed',
      },
      {
        id: 'stale',
        processDefinitionId: TASK_ID,
        tenantId: TENANT,
        organizationId: ORG,
        status: 'running',
        createdAt: new Date(Date.now() - 120_000),
        triggeredByKind: 'event',
        triggeredByRef: 'claims.claim.reported',
      },
    )
    const execute = jest.fn()

    await handle({ id: 'c' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).toHaveBeenCalledTimes(1)
  })

  function startingExecute(storeFor: (entity: unknown) => Row[]) {
    let sequence = 0
    return jest.fn(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      sequence += 1
      storeFor(ProcessInstance).push({
        id: `started-${sequence}`,
        processDefinitionId: TASK_ID,
        tenantId: TENANT,
        organizationId: ORG,
        status: 'running',
        createdAt: new Date(),
        triggeredByKind: 'event',
        triggeredByRef: 'claims.claim.reported',
        deletedAt: null,
      })
      return { executionId: `started-${sequence}`, deduplicated: false }
    })
  }

  it('starts one execution for simultaneous matching events under maxConcurrentInstances=1', async () => {
    const { em, storeFor, lockKeys } = createFakeEm()
    seed(storeFor, { config: { maxConcurrentInstances: 1 } })
    const execute = startingExecute(storeFor)

    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        handle({ id: `c-${index}` }, makeCtx(em, execute, 'claims.claim.reported')),
      ),
    )

    expect(execute).toHaveBeenCalledTimes(1)
    expect(storeFor(ProcessInstance)).toHaveLength(1)
    expect(new Set(lockKeys)).toEqual(new Set([`agent_orchestrator_process_trigger:${TENANT}:${TASK_ID}`]))
  })

  it('starts one execution for simultaneous matching events inside the debounce window', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { config: { debounceMs: 60_000 } })
    const execute = startingExecute(storeFor)

    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        handle({ id: `c-${index}` }, makeCtx(em, execute, 'claims.claim.reported')),
      ),
    )

    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('does not count soft-deleted executions toward maxConcurrentInstances', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, { config: { maxConcurrentInstances: 1 } })
    storeFor(ProcessInstance).push({
      id: 'deleted-running',
      processDefinitionId: TASK_ID,
      tenantId: TENANT,
      organizationId: ORG,
      status: 'running',
      deletedAt: new Date(),
    })
    const execute = jest.fn()

    await handle({ id: 'c' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('takes no lock for a trigger without debounce or a concurrency cap', async () => {
    const { em, storeFor, lockKeys } = createFakeEm()
    seed(storeFor)
    const execute = jest.fn()

    await handle({ id: 'c' }, makeCtx(em, execute, 'claims.claim.reported'))
    expect(execute).toHaveBeenCalledTimes(1)
    expect(lockKeys).toEqual([])
  })

  it('probes the debounce through the indexed trigger columns, not a bounded JS scan', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'subscribers', 'process-event-trigger.ts'), 'utf8')
    expect(source).not.toContain('DEBOUNCE_SCAN_LIMIT')
    expect(source).toContain("triggeredByKind: 'event'")
    expect(readMigrationsSql('up')).toContain(
      'create index "process_instances_trigger_debounce_idx" on "process_instances" ("organization_id", "process_definition_id", "triggered_by_kind", "triggered_by_ref", "created_at" desc)',
    )
  })

  it('ignores events without emitter-attached tenant/org scope', async () => {
    const { em, storeFor } = createFakeEm()
    seed(storeFor)
    const execute = jest.fn()
    const ctx = { ...makeCtx(em, execute, 'claims.claim.reported'), organizationId: null }

    await handle({ id: 'c' }, ctx)
    expect(execute).not.toHaveBeenCalled()
  })
})


describe('process-event-trigger with the real command bus', () => {
  beforeEach(() => jest.clearAllMocks())

  function commandContext(workflowsAvailable: boolean) {
    const { em, storeFor } = createFakeEm()
    seed(storeFor, {}, { workflowId: 'qa-event-command' })
    const container = createContainer().register({
      em: asValue(em),
      commandBus: asValue(new CommandBus()),
      actionLogService: asValue({ log: jest.fn(async () => null) }),
      dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
    })
    if (workflowsAvailable) container.register({ workflowExecutor: asValue({}) })
    return {
      container,
      storeFor,
      ctx: { container, resolve: container.resolve.bind(container), eventName: 'claims.claim.reported', tenantId: TENANT, organizationId: ORG },
    }
  }

  it('starts through real registration-aware commands under the emitter scope, never payload scope', async () => {
    const { container, storeFor, ctx } = commandContext(true)

    await handle({ id: 'claim-9', tenantId: 'forged-tenant', organizationId: 'forged-org', userId: 'forged-user' }, ctx)

    expect(storeFor(ProcessInstance)).toEqual([
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG, processDefinitionId: TASK_ID, input: { claimId: 'claim-9' }, triggeredBy: { kind: 'event', ref: 'claims.claim.reported' }, triggeredByKind: 'event', triggeredByRef: 'claims.claim.reported' }),
    ])
    expect(tryPublishProcessStart).toHaveBeenCalledWith(container, { id: '55555555-5555-4555-8555-555555555555', tenantId: TENANT, organizationId: ORG })
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('preserves the actual missing-workflows refusal and creates no execution', async () => {
    const { storeFor, ctx } = commandContext(false)

    await handle({ id: 'claim-9' }, ctx)

    expect(storeFor(ProcessInstance)).toHaveLength(0)
    expect(tryPublishProcessStart).not.toHaveBeenCalled()
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 503, body: expect.objectContaining({ code: 'workflows_unavailable' }) }),
      expect.objectContaining({ code: 'agent_orchestrator.event_trigger_start_failed' }),
    )
  })

  it('keeps a filtered-out event a no-op without a backing container', async () => {
    const { ctx, storeFor } = commandContext(true)
    storeFor(ProcessDefinition)[0].triggers = [{
      kind: 'event', eventPattern: 'claims.claim.reported', enabled: true,
      config: { filterConditions: [{ field: 'status', operator: 'eq', value: 'open' }] },
    }]
    const { container: _container, ...resolveOnlyContext } = ctx

    await expect(handle({ id: 'claim-9', status: 'closed' }, resolveOnlyContext)).resolves.toBeUndefined()

    expect(storeFor(ProcessInstance)).toHaveLength(0)
    expect(tryPublishProcessStart).not.toHaveBeenCalled()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('reports and refuses a missing backing container before starting a command', async () => {
    const { ctx } = commandContext(true)
    const { container: _container, ...resolveOnlyContext } = ctx

    await expect(handle({ id: 'claim-9' }, resolveOnlyContext)).rejects.toThrow('requires its backing DI container')

    expect(tryPublishProcessStart).not.toHaveBeenCalled()
    expect(reportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'agent_orchestrator.event_trigger_container_unavailable' }))
  })
})
