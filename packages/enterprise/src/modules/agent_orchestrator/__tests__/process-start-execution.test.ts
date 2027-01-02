import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { asValue, createContainer } from 'awilix'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import { POST as startProcessExecution } from '../api/processes/[id]/executions/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => {}),
}))

const enqueueMock = jest.fn(async () => {})
jest.mock('../lib/queue', () => {
  const actual = jest.requireActual('../lib/queue')
  return {
    ...actual,
    getAgentOrchestratorQueue: jest.fn(() => ({ enqueue: enqueueMock })),
  }
})

import { startProcessExecutionCommand, resolveProcessInput } from '../commands/processes'
import { emitAgentOrchestratorEvent } from '../events'
import { sweepProcessStarts } from '../lib/processes/startPublication'
import { activeProcessSchedules } from '../lib/tasks/schedule'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '99999999-9999-4999-8999-999999999999'
const TASK_ID = '44444444-4444-4444-8444-444444444444'

function createFakeEm() {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const pending: Array<Record<string, unknown>> = []
  let idSeq = 0

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => {
      const stored = row[key] ?? null
      if (value && typeof value === 'object' && '$lte' in value) {
        return stored instanceof Date && value.$lte instanceof Date && stored <= value.$lte
      }
      return stored === value
    })
  }

  const em = {
    fork() {
      return em
    },
    create(entity: unknown, data: Record<string, unknown>) {
      const row: Record<string, unknown> = { ...data }
      ;(row as { __entity?: unknown }).__entity = entity
      return row
    },
    persist(row: Record<string, unknown>) {
      pending.push(row)
      return em
    },
    async flush() {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `00000000-0000-4000-8000-00000000000${++idSeq}`
        const entity = (row as { __entity?: unknown }).__entity
        const store = storeFor(entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
    async nativeUpdate(entity: unknown, where: Record<string, unknown>, changes: Record<string, unknown>) {
      const rows = storeFor(entity).filter((row) => matches(row, where))
      for (const row of rows) Object.assign(row, changes)
      return rows.length
    },
  }
  return { em: em as unknown as EntityManager, storeFor }
}

function makeCtx(em: EntityManager, options: { workflowsAvailable?: boolean } = {}): CommandRuntimeContext {
  const workflowsAvailable = options.workflowsAvailable ?? true
  return {
    container: {
      hasRegistration(name: string) {
        return name === 'workflowExecutor' ? workflowsAvailable : name === 'em'
      },
      resolve(name: string) {
        if (name === 'em') return em
        if (name === 'eventBus') return {}
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: null,
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function seedDefinition(storeFor: (entity: unknown) => Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  storeFor(ProcessDefinition).push({
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    name: 'Health check',
    workflowId: 'process_deals_health_check',
    inputDefaults: { threshold: 5 },
    inputSchema: null,
    triggers: [{ kind: 'manual', requireFeatures: [] }],
    enabled: true,
    deletedAt: null,
    ...overrides,
  })
}

describe('agent_orchestrator.processes.startExecution', () => {
  beforeEach(() => {
    enqueueMock.mockClear()
    ;(emitAgentOrchestratorEvent as jest.Mock).mockClear()
  })

  const baseInput = {
    tenantId: TENANT,
    organizationId: ORG,
    processDefinitionId: TASK_ID,
    triggeredBy: { kind: 'manual' as const, ref: '66666666-6666-4666-8666-666666666666' },
  }

  it('records the execution, merges input defaults, emits started, and enqueues', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)

    const result = await startProcessExecutionCommand.execute(
      { ...baseInput, input: { dealId: 'deal-1' } },
      makeCtx(em),
    )

    expect(result.deduplicated).toBe(false)
    const executions = storeFor(ProcessInstance)
    expect(executions).toHaveLength(1)
    expect(executions[0].status).toBe('running')
    expect(executions[0].input).toEqual({ threshold: 5, dealId: 'deal-1' })
    expect(executions[0].triggeredBy).toEqual(baseInput.triggeredBy)
    // The workflow is not started HERE — the row claims the idempotency key
    // first, and the worker starts the one durable execution.
    expect(executions[0].workflowInstanceId).toBeUndefined()
    expect(enqueueMock).toHaveBeenCalledWith(
      { executionId: result.executionId },
      { jobId: `agent-process-${result.executionId}-starter`, timeoutMs: 5_000 },
    )
    expect(emitAgentOrchestratorEvent).toHaveBeenCalledWith(
      'agent_orchestrator.process.execution.started',
      expect.objectContaining({ processDefinitionId: TASK_ID, organizationId: ORG }),
      {
        persistent: true,
        tenantId: TENANT,
        organizationId: ORG,
        enqueue: { jobId: `agent-process-${result.executionId}-started`, timeoutMs: 5_000 },
      },
    )
  })

  it('one idempotency key produces ONE execution, and therefore one workflow instance', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)

    const first = await startProcessExecutionCommand.execute(
      { ...baseInput, idempotencyKey: 'retry-safe-1' },
      makeCtx(em),
    )
    const second = await startProcessExecutionCommand.execute(
      { ...baseInput, idempotencyKey: 'retry-safe-1' },
      makeCtx(em),
    )

    expect(second.executionId).toBe(first.executionId)
    expect(second.deduplicated).toBe(true)
    expect(storeFor(ProcessInstance)).toHaveLength(1)
    // The enqueue is what would start a workflow, so a second one is a second
    // instance — the exact thing the key exists to prevent.
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })

  it('recovers the committed intent without a caller retry if event publication fails', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)
    jest.mocked(emitAgentOrchestratorEvent).mockRejectedValueOnce(new Error('event queue unavailable'))
    const ctx = makeCtx(em)

    const result = await startProcessExecutionCommand.execute(baseInput, ctx)
    const [execution] = storeFor(ProcessInstance)
    expect(execution).toMatchObject({ id: result.executionId, status: 'running' })
    expect(enqueueMock).not.toHaveBeenCalled()
    execution.startPublishAfter = new Date(0)

    await sweepProcessStarts(ctx.container, new AbortController().signal)

    expect(execution.startPublishAfter).toBeNull()
    expect(execution.startEventPublishedAt).toBeInstanceOf(Date)
    expect(execution.starterEnqueuedAt).toBeInstanceOf(Date)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })

  it('continues the sweep when an inline event handler never returns', async () => {
    jest.useFakeTimers()
    try {
      const { em, storeFor } = createFakeEm()
      storeFor(ProcessInstance).push(
        { id: 'hung', tenantId: TENANT, organizationId: ORG, status: 'running', startPublishAfter: new Date(0) },
        { id: 'next', tenantId: TENANT, organizationId: OTHER_ORG, status: 'running', startPublishAfter: new Date(0) },
      )
      jest.mocked(emitAgentOrchestratorEvent).mockReturnValueOnce(new Promise(() => {}))
      const sweep = sweepProcessStarts(makeCtx(em).container, new AbortController().signal)
      await jest.advanceTimersByTimeAsync(5_000)
      await sweep

      expect(enqueueMock).toHaveBeenCalledTimes(1)
      expect(enqueueMock).toHaveBeenCalledWith({ executionId: 'next' }, expect.anything())
      expect(storeFor(ProcessInstance)[0].startPublishAfter).toBeInstanceOf(Date)
    } finally {
      jest.useRealTimers()
    }
  })

  it('resumes only the starter stage when its acknowledgement was lost', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)
    const ctx = makeCtx(em)
    const input = { ...baseInput, idempotencyKey: 'lost-starter-ack' }
    enqueueMock.mockRejectedValueOnce(new Error('starter broker acknowledgement lost'))
    const result = await startProcessExecutionCommand.execute(input, ctx)
    const [execution] = storeFor(ProcessInstance)
    expect(execution.startEventPublishedAt).toBeInstanceOf(Date)
    expect(execution.starterEnqueuedAt).toBeUndefined()
    execution.startPublishAfter = new Date(0)

    const retries = await Promise.all([
      startProcessExecutionCommand.execute(input, ctx),
      startProcessExecutionCommand.execute(input, ctx),
      sweepProcessStarts(ctx.container, new AbortController().signal),
    ])

    expect(retries.slice(0, 2)).toEqual(Array(2).fill({ executionId: result.executionId, deduplicated: true }))
    expect(storeFor(ProcessInstance)).toHaveLength(1)
    expect(emitAgentOrchestratorEvent).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls).toHaveLength(2)
    expect(enqueueMock.mock.calls[0]).toEqual(enqueueMock.mock.calls[1])
    expect(execution.starterEnqueuedAt).toBeInstanceOf(Date)
  })

  it('skips all publication when the execution insert rolls back', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)
    jest.spyOn(em, 'flush').mockRejectedValueOnce(new Error('insert rolled back'))
    const ctx = makeCtx(em)

    await expect(startProcessExecutionCommand.execute(baseInput, ctx)).rejects.toThrow('insert rolled back')
    await sweepProcessStarts(ctx.container, new AbortController().signal)

    expect(storeFor(ProcessInstance)).toHaveLength(0)
    expect(emitAgentOrchestratorEvent).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('leaves legacy, terminal, and not-yet-due rows out of publication recovery', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)
    storeFor(ProcessInstance).push(
      { id: 'legacy', tenantId: TENANT, organizationId: ORG, status: 'running', processDefinitionId: TASK_ID, idempotencyKey: 'legacy' },
      { id: 'failed', tenantId: TENANT, organizationId: ORG, status: 'failed', startPublishAfter: new Date(0) },
      { id: 'other-scope', tenantId: TENANT, organizationId: OTHER_ORG, status: 'running', startPublishAfter: new Date(Date.now() + 60_000) },
    )
    const ctx = makeCtx(em)
    const other = storeFor(ProcessInstance)[2]
    const priorDueTime = other.startPublishAfter

    await expect(startProcessExecutionCommand.execute({ ...baseInput, idempotencyKey: 'legacy' }, ctx))
      .resolves.toEqual({ executionId: 'legacy', deduplicated: true })
    await sweepProcessStarts(ctx.container, new AbortController().signal)

    expect(other.startPublishAfter).toBe(priorDueTime)
    expect(emitAgentOrchestratorEvent).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('scopes the key to its definition — the same key on another process is another execution', async () => {
    const { em, storeFor } = createFakeEm()
    const OTHER_DEFINITION = '77777777-7777-4777-8777-777777777777'
    seedDefinition(storeFor)
    seedDefinition(storeFor, { id: OTHER_DEFINITION, name: 'Other' })

    const first = await startProcessExecutionCommand.execute(
      { ...baseInput, idempotencyKey: 'shared-key' },
      makeCtx(em),
    )
    const second = await startProcessExecutionCommand.execute(
      { ...baseInput, processDefinitionId: OTHER_DEFINITION, idempotencyKey: 'shared-key' },
      makeCtx(em),
    )

    expect(second.executionId).not.toBe(first.executionId)
    expect(storeFor(ProcessInstance)).toHaveLength(2)
  })

  it('404s a cross-org definition id without creating anything', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor, { organizationId: OTHER_ORG })

    await expect(startProcessExecutionCommand.execute(baseInput, makeCtx(em))).rejects.toMatchObject({
      status: 404,
    })
    expect(storeFor(ProcessInstance)).toHaveLength(0)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('403s a manual entry when the definition declares no manual trigger', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor, { triggers: [{ kind: 'schedule', cron: '0 7 * * *', timezone: 'UTC', enabled: true }] })

    await expect(startProcessExecutionCommand.execute(baseInput, makeCtx(em))).rejects.toMatchObject({
      status: 403,
    })
    expect(storeFor(ProcessInstance)).toHaveLength(0)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('rejects a tick revised between worker validation and capturing the execution workflow', async () => {
    const { em, storeFor } = createFakeEm()
    const trigger = { kind: 'schedule', cron: '0 7 * * *', timezone: 'UTC', enabled: true }
    seedDefinition(storeFor, { triggers: [trigger] })
    const definition = Object.assign(new ProcessDefinition(), storeFor(ProcessDefinition)[0])
    const [queued] = activeProcessSchedules(definition)
    const input = {
      ...baseInput, triggeredBy: { kind: 'schedule' as const, ref: queued.scheduleId },
      scheduleRevision: queued.scheduleRevision,
    }
    Object.assign(storeFor(ProcessDefinition)[0], { workflowId: 'other', triggers: [{ ...trigger, cron: '0 8 * * *' }] })
    await expect(startProcessExecutionCommand.execute(input, makeCtx(em))).rejects.toMatchObject({
      status: 409, body: { code: 'stale_process_schedule' },
    })
    expect(storeFor(ProcessInstance)).toHaveLength(0)
    expect(enqueueMock).not.toHaveBeenCalled()
    storeFor(ProcessDefinition)[0].triggers = [trigger]
    await startProcessExecutionCommand.execute(input, makeCtx(em))
    expect(storeFor(ProcessInstance)).toHaveLength(1)
  })

  it('lets a schedule entry through a definition with no manual trigger', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor, { triggers: [{ kind: 'schedule', cron: '0 7 * * *', timezone: 'UTC', enabled: true }] })

    const result = await startProcessExecutionCommand.execute(
      { ...baseInput, triggeredBy: { kind: 'schedule' as const } },
      makeCtx(em),
    )
    expect(result.deduplicated).toBe(false)
    expect(storeFor(ProcessInstance)[0].triggeredBy).toEqual({ kind: 'schedule' })
  })

  it('503s with workflows_unavailable and creates no execution, event or job when workflows is disabled', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)

    let caught: unknown
    try {
      await startProcessExecutionCommand.execute(
        { ...baseInput, idempotencyKey: 'no-workflows-1' },
        makeCtx(em, { workflowsAvailable: false }),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(CrudHttpError)
    expect((caught as CrudHttpError).status).toBe(503)
    expect((caught as CrudHttpError).body).toMatchObject({
      code: 'workflows_unavailable',
      error: expect.any(String),
    })
    expect(storeFor(ProcessInstance)).toHaveLength(0)
    expect(emitAgentOrchestratorEvent).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it.each([
    {
      idempotencyKey: 'new-start',
      status: 503,
      body: { code: 'workflows_unavailable', error: expect.any(String) },
    },
    {
      idempotencyKey: 'accepted-start',
      status: 202,
      body: { executionId: '00000000-0000-4000-8000-000000000001' },
    },
  ])('returns $status over HTTP for $idempotencyKey when workflows is disabled', async ({
    idempotencyKey,
    status,
    body,
  }) => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)
    const acceptedExecution = {
      id: '00000000-0000-4000-8000-000000000001',
      tenantId: TENANT,
      organizationId: ORG,
      processDefinitionId: TASK_ID,
      idempotencyKey: 'accepted-start',
      status: 'running',
    }
    storeFor(ProcessInstance).push(acceptedExecution)
    const container = createContainer().register({
      em: asValue(em),
      commandBus: asValue({
        async execute(
          id: string,
          args: { input: Parameters<typeof startProcessExecutionCommand.execute>[0]; ctx: CommandRuntimeContext },
        ) {
          expect(id).toBe(startProcessExecutionCommand.id)
          return { result: await startProcessExecutionCommand.execute(args.input, args.ctx) }
        },
      }),
    })
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: baseInput.triggeredBy.ref,
      tenantId: TENANT,
      orgId: ORG,
    })
    jest.mocked(createRequestContainer).mockResolvedValue(container)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: ORG,
      filterIds: [ORG],
      allowedIds: [ORG],
      tenantId: TENANT,
    })

    const response = await startProcessExecution(
      new Request(`http://localhost/api/agent_orchestrator/processes/${TASK_ID}/executions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey }),
      }),
      { params: Promise.resolve({ id: TASK_ID }) },
    )

    expect(response.status).toBe(status)
    expect(await response.json()).toEqual(body)
    expect(storeFor(ProcessInstance)).toEqual([acceptedExecution])
    expect(emitAgentOrchestratorEvent).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns 403 over HTTP when home org A is outside a role limited to org B with no selection (#13898)', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor)
    const commandBusExecute = jest.fn()
    const container = createContainer().register({
      em: asValue(em),
      commandBus: asValue({ execute: commandBusExecute }),
    })
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: baseInput.triggeredBy.ref,
      tenantId: TENANT,
      orgId: ORG,
    })
    jest.mocked(createRequestContainer).mockResolvedValue(container)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [OTHER_ORG],
      allowedIds: [OTHER_ORG],
      tenantId: TENANT,
    })

    const response = await startProcessExecution(
      new Request(`http://localhost/api/agent_orchestrator/processes/${TASK_ID}/executions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: TASK_ID }) },
    )

    expect(response.status).toBe(403)
    expect(commandBusExecute).not.toHaveBeenCalled()
    expect(storeFor(ProcessInstance)).toHaveLength(0)
  })

  it('409s a disabled definition', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor, { enabled: false })

    await expect(startProcessExecutionCommand.execute(baseInput, makeCtx(em))).rejects.toMatchObject({
      status: 409,
    })
  })

  it('rejects input failing the definition inputSchema with field errors and creates no run', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor, {
      inputDefaults: null,
      inputSchema: {
        type: 'object',
        properties: { claimId: { type: 'string' } },
        required: ['claimId'],
      },
    })

    let caught: unknown
    try {
      await startProcessExecutionCommand.execute({ ...baseInput, input: { claimId: 42 } }, makeCtx(em))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CrudHttpError)
    expect((caught as CrudHttpError).status).toBe(400)
    expect(storeFor(ProcessInstance)).toHaveLength(0)

    await expect(
      startProcessExecutionCommand.execute({ ...baseInput, input: { claimId: 'CLM-9' } }, makeCtx(em)),
    ).resolves.toMatchObject({ deduplicated: false })
  })

  it('allows reserved __files envelope on strict additionalProperties:false inputSchema while still rejecting unknown fields', async () => {
    const { em, storeFor } = createFakeEm()
    seedDefinition(storeFor, {
      inputDefaults: null,
      inputSchema: {
        type: 'object',
        properties: { claimId: { type: 'string' } },
        required: ['claimId'],
        additionalProperties: false,
      },
    })

    const filesEnvelope = { attachments: [{ attachmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }] }
    const result = await startProcessExecutionCommand.execute(
      { ...baseInput, input: { claimId: 'CLM-10', __files: filesEnvelope } },
      makeCtx(em),
    )
    expect(result.deduplicated).toBe(false)
    expect(storeFor(ProcessInstance)[0].input).toEqual({
      claimId: 'CLM-10',
      __files: filesEnvelope,
    })

    await expect(
      startProcessExecutionCommand.execute(
        { ...baseInput, input: { claimId: 'CLM-11', unexpected: true } },
        makeCtx(em),
      ),
    ).rejects.toMatchObject({ status: 400 })
  })
})

describe('resolveProcessInput', () => {
  it('merges start input over defaults (input wins per key)', () => {
    const definition = { inputDefaults: { a: 1, b: 2 } } as unknown as ProcessDefinition
    expect(resolveProcessInput(definition, { b: 3 })).toEqual({ a: 1, b: 3 })
    expect(resolveProcessInput({ inputDefaults: null } as unknown as ProcessDefinition, undefined)).toEqual({})
  })
})
