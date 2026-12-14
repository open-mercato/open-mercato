/** @jest-environment node */
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'

type RunRow = {
  id: string
  tenantId: string
  organizationId: string
  agentId: string
  status: string
  runtime: string | null
  externalRunId: string | null
  externalRunner: string | null
  externalExpiresAt: Date | null
  externalClaimedAt: Date | null
  output: unknown
  resultKind?: string | null
  errorMessage?: string | null
  workflowInstanceId: string | null
  stepId: string | null
  invocationId: string | null
  source: 'runtime' | 'eval'
  createdAt: Date
}

type ProposalRow = { id: string; runId: string; tenantId: string; organizationId: string; payload: unknown; disposition: string }

const registeredEntries = new Map<string, AgentRegistryEntry>()
const runs = new Map<string, RunRow>()
const proposals: ProposalRow[] = []
const emitted: Array<{ id: string; payload: Record<string, unknown> }> = []
const executedCommands: string[] = []
const guardrailVerdict = { current: { result: 'pass', checks: [{ kind: 'schema', result: 'pass', guardrailSetVersion: 'v1' }] } as Record<string, unknown> }
const evaluateRun = jest.fn(async () => ({ evaluated: 0, scored: 0, skipped: 0, evalPassed: null, evalScore: null, goldenCaseId: null, goldenPassed: null }))

jest.mock('../lib/sdk/defineAgent', () => ({
  ensureAgentsLoaded: jest.fn(async () => undefined),
  getAgentEntry: (id: string) => registeredEntries.get(id),
}))

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async (id: string, payload: Record<string, unknown>) => {
    emitted.push({ id, payload })
  }),
}))

jest.mock('../lib/eval/evalRuntimeService', () => ({
  evaluateRun: (...args: unknown[]) => evaluateRun(...(args as [])),
}))

jest.mock('../lib/guardrails/guardrailService', () => ({
  GUARDRAIL_SET_VERSION: 'v1',
  GuardrailService: jest.fn().mockImplementation(() => ({
    checkOutput: jest.fn(async () => guardrailVerdict.current),
  })),
  persistVerdict: jest.fn(async (_deps: unknown, _scope: unknown, args: { verdict: { checks: unknown[] } }) => args.verdict.checks),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.find(entity, where),
}))

import { AgentProposal, AgentRun } from '../data/entities'
import {
  AgentExternalRunServiceImpl,
  ExternalRunDeliveryError,
} from '../lib/runtime/agentExternalRunService'
import { buildExternalRunState } from '../lib/runtime/externalRunState'
import { registerAgentRuntimeRunner } from '../lib/runtime/runnerRegistry'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const INSTANCE_ID = '44444444-4444-4444-8444-444444444444'
const ATTEMPT_ID = '55555555-5555-4555-8555-555555555555'

type Operator = { $ne?: unknown; $lt?: Date }

function isOperator(value: unknown): value is Operator {
  return typeof value === 'object' && value !== null && !(value instanceof Date) && ('$ne' in value || '$lt' in value)
}

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    const actual = row[key]
    if (!isOperator(value)) return actual === value
    if ('$ne' in value && actual === value.$ne) return false
    if (value.$lt && !(actual instanceof Date && actual.getTime() < value.$lt.getTime())) return false
    return true
  })
}

const em = {
  fork: () => em,
  findOne: async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === AgentProposal) return proposals.find((row) => matches(row, where)) ?? null
    if (entity === AgentRun) return [...runs.values()].find((row) => matches(row, where)) ?? null
    return null
  },
  find: async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === AgentRun) return [...runs.values()].filter((row) => matches(row, where))
    return []
  },
}

const commandBus = {
  execute: jest.fn(async (id: string, { input }: { input: Record<string, unknown> }) => {
    executedCommands.push(id)
    const run = typeof input.runId === 'string' ? runs.get(input.runId) : undefined
    if (id === 'agent_orchestrator.runs.claim_external') {
      const before = input.interruptedClaimBefore instanceof Date ? input.interruptedClaimBefore : null
      const claimable = before
        ? run?.status === 'running' && run.externalRunner !== null && run.externalClaimedAt !== null && run.externalClaimedAt < before
        : run?.status === 'waiting_external'
      if (run && claimable) {
        run.status = 'running'
        run.externalClaimedAt = new Date()
        return { result: { runId: run.id, claimed: true } }
      }
      return { result: { runId: input.runId, claimed: false } }
    }
    if (id === 'agent_orchestrator.runs.complete' && run) {
      run.status = String(input.status)
      run.output = input.output
      run.resultKind = (input.resultKind as string) ?? null
    }
    if (id === 'agent_orchestrator.runs.fail' && run) {
      run.status = 'error'
      run.errorMessage = String(input.errorMessage)
    }
    if (id === 'agent_orchestrator.runs.cancel' && run) {
      run.status = 'cancelled'
      run.errorMessage = String(input.reason)
    }
    if (id === 'agent_orchestrator.proposals.create') {
      proposals.push({
        id: 'proposal-1',
        runId: String(input.runId),
        tenantId: String(input.tenantId),
        organizationId: String(input.organizationId),
        payload: input.payload,
        disposition: 'pending',
      })
    }
    return { result: { runId: input.runId } }
  }),
}

const workflowCompletion = { complete: jest.fn(async () => ({ status: 'resumed' as const })) }
const dispositionService = { dispose: jest.fn(async () => ({ kind: 'user_task', userTaskId: 'task-1', proposalId: 'proposal-1' })) }
let workflowsInstalled = true

const container = {
  resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
    if (name === 'em') return em
    if (name === 'commandBus') return commandBus
    if (name === 'dispositionService') return dispositionService
    if (name === 'workflowDeferredAgentCompletion') return workflowsInstalled ? workflowCompletion : undefined
    if (options?.allowUnregistered) return undefined
    throw new Error(`unregistered ${name}`)
  },
} as unknown as AwilixContainer

function entry(id: string, overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
  return {
    id,
    moduleId: 'test',
    resultKind: 'research',
    schema: z.object({ kind: z.literal('research'), data: z.object({ outcome: z.string() }) }),
    tools: [],
    skills: [],
    subAgents: [],
    label: id,
    description: id,
    instructions: '',
    runtime: 'external',
    externalRunner: 'fake',
    ...overrides,
  }
}

function seedWaitingRun(overrides: Partial<RunRow> = {}, expiresAt = new Date(Date.now() + 60_000), withDisposition = false): RunRow {
  const row: RunRow = {
    id: RUN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'test.voice',
    status: 'waiting_external',
    runtime: 'external',
    externalRunId: 'conv-1',
    externalRunner: 'fake',
    externalExpiresAt: expiresAt,
    externalClaimedAt: null,
    output: buildExternalRunState({
      userId: 'user-1',
      disposition: withDisposition ? { onResult: { alwaysAsk: true } } : null,
    }),
    workflowInstanceId: INSTANCE_ID,
    stepId: 'call_customer',
    invocationId: ATTEMPT_ID,
    source: 'runtime',
    createdAt: new Date(),
    ...overrides,
  }
  runs.set(row.id, row)
  return row
}

const runnerCancel = jest.fn(async () => undefined)
let unregister: (() => void) | null = null

beforeEach(() => {
  jest.clearAllMocks()
  runs.clear()
  proposals.length = 0
  emitted.length = 0
  executedCommands.length = 0
  workflowsInstalled = true
  guardrailVerdict.current = { result: 'pass', checks: [{ kind: 'schema', result: 'pass', guardrailSetVersion: 'v1' }] }
  registeredEntries.clear()
  registeredEntries.set('test.voice', entry('test.voice'))
  unregister = registerAgentRuntimeRunner({ key: 'fake', start: jest.fn(), cancel: runnerCancel })
})

afterEach(() => {
  unregister?.()
})

function service() {
  return new AgentExternalRunServiceImpl(container)
}

describe('agentExternalRunService.complete', () => {
  it('settles a waiting run, runs the inline evals and resumes the workflow step', async () => {
    seedWaitingRun()
    const settlement = await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })

    expect(settlement).toMatchObject({
      runId: RUN_ID,
      status: 'ok',
      result: { kind: 'research', data: { outcome: 'booked' } },
      alreadySettled: false,
      workflowDelivery: 'delivered',
    })
    expect(evaluateRun).toHaveBeenCalledTimes(1)
    expect(workflowCompletion.complete).toHaveBeenCalledWith({
      tenantId: TENANT,
      organizationId: ORG,
      workflowInstanceId: INSTANCE_ID,
      invocationId: ATTEMPT_ID,
      runId: RUN_ID,
      result: { kind: 'research', data: { outcome: 'booked' } },
    })
  })

  it('is idempotent: a second call returns the stored result and changes nothing', async () => {
    seedWaitingRun()
    await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })
    executedCommands.length = 0
    workflowCompletion.complete.mockResolvedValueOnce({ status: 'ignored' } as never)

    const second = await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'declined' } } })

    expect(second).toMatchObject({ status: 'ok', alreadySettled: true, workflowDelivery: 'ignored' })
    expect(second.result).toEqual({ kind: 'research', data: { outcome: 'booked' } })
    expect(executedCommands).toEqual([])
    expect(runs.get(RUN_ID)?.output).toEqual({ kind: 'research', data: { outcome: 'booked' } })
  })

  it('leaves a run the sweeper already failed untouched (late webhook)', async () => {
    seedWaitingRun()
    await service().fail(RUN_ID, 'external_timeout')
    executedCommands.length = 0
    workflowCompletion.complete.mockClear()

    const late = await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })

    expect(late).toMatchObject({ status: 'error', errorCode: 'external_timeout', alreadySettled: true, result: null })
    expect(executedCommands).toEqual([])
    expect(workflowCompletion.complete).toHaveBeenCalledWith(
      expect.objectContaining({ result: { kind: 'error', code: 'external_timeout' } }),
    )
  })

  it('fails the run on output that violates the agent schema', async () => {
    guardrailVerdict.current = {
      result: 'block',
      checks: [{ kind: 'schema', result: 'block', guardrailSetVersion: 'v1' }],
    }
    seedWaitingRun()
    const settlement = await service().complete(RUN_ID, { output: { kind: 'research', data: { wrong: true } } })

    expect(settlement).toMatchObject({ status: 'error', errorCode: 'agent_output_invalid' })
    expect(workflowCompletion.complete).toHaveBeenCalledWith(
      expect.objectContaining({ result: { kind: 'error', code: 'agent_output_invalid' } }),
    )
  })

  it('routes a guardrail block as guardrail_blocked', async () => {
    guardrailVerdict.current = {
      result: 'block',
      checks: [{ kind: 'grounding', result: 'block', guardrailSetVersion: 'v1' }],
      blockedReason: { phase: 'output', kind: 'grounding' },
    }
    seedWaitingRun()
    const settlement = await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })

    expect(settlement).toMatchObject({ status: 'error', errorCode: 'agent_guardrail_blocked' })
    expect(workflowCompletion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ kind: 'guardrail_blocked', evidenceRef: expect.objectContaining({ kind: 'grounding' }) }),
      }),
    )
  })

  it('treats status error like fail()', async () => {
    seedWaitingRun()
    const settlement = await service().complete(RUN_ID, { status: 'error', errorCode: 'call_failed' })
    expect(settlement).toMatchObject({ status: 'error', errorCode: 'call_failed' })
  })

  it('creates and disposes the proposal of a proposal agent with the stored INVOKE_AGENT config', async () => {
    registeredEntries.set(
      'test.voice',
      entry('test.voice', {
        resultKind: 'proposal',
        schema: z.object({ kind: z.literal('proposal'), proposal: z.object({ options: z.array(z.unknown()) }) }),
      }),
    )
    seedWaitingRun({}, new Date(Date.now() + 60_000), true)
    const settlement = await service().complete(RUN_ID, { output: { kind: 'proposal', proposal: { options: [] } } })

    expect(settlement.status).toBe('ok')
    expect(dispositionService.dispose).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'proposal-1' }),
      { alwaysAsk: true },
      expect.objectContaining({ workflowInstanceId: INSTANCE_ID, stepId: 'call_customer' }),
    )
    expect(workflowCompletion.complete).toHaveBeenCalledWith(
      expect.objectContaining({ result: { kind: 'user_task', proposalId: 'proposal-1' } }),
    )
  })

  it('retries a retryable workflow completion, then gives up with a retryable delivery error', async () => {
    seedWaitingRun()
    const retryable = Object.assign(new Error('not applied'), { retryable: true })
    workflowCompletion.complete.mockRejectedValueOnce(retryable).mockResolvedValueOnce({ status: 'resumed' } as never)
    await expect(service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })).resolves.toMatchObject({
      workflowDelivery: 'delivered',
    })

    workflowCompletion.complete.mockRejectedValue(retryable)
    await expect(service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })).rejects.toBeInstanceOf(
      ExternalRunDeliveryError,
    )
    expect(runs.get(RUN_ID)?.status).toBe('ok')
    workflowCompletion.complete.mockReset()
    workflowCompletion.complete.mockResolvedValue({ status: 'resumed' } as never)
  })

  it('reports unavailable when the workflows module is not installed', async () => {
    workflowsInstalled = false
    seedWaitingRun()
    const settlement = await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })
    expect(settlement.workflowDelivery).toBe('unavailable')
  })

  it('does not deliver for a run that belongs to no workflow', async () => {
    seedWaitingRun({ workflowInstanceId: null, stepId: null, invocationId: null })
    const settlement = await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })
    expect(settlement.workflowDelivery).toBe('not_applicable')
    expect(workflowCompletion.complete).not.toHaveBeenCalled()
  })
})

describe('agentExternalRunService.progress', () => {
  it('emits run.progress for a waiting run and never lets data override the run identity', async () => {
    seedWaitingRun()
    await service().progress(RUN_ID, { status: 'on_call', tenantId: 'other-tenant', id: 'other-run' })
    expect(emitted).toEqual([
      {
        id: 'agent_orchestrator.run.progress',
        payload: expect.objectContaining({ id: RUN_ID, runId: RUN_ID, tenantId: TENANT, organizationId: ORG, status: 'on_call', external: true }),
      },
    ])
  })

  it('emits nothing for a settled run', async () => {
    seedWaitingRun({ status: 'ok' })
    await service().progress(RUN_ID, { status: 'on_call' })
    expect(emitted).toEqual([])
  })
})

describe('agentExternalRunService.sweepExpired', () => {
  it('fails expired waiting runs with external_timeout and cancels them at the runner', async () => {
    seedWaitingRun({}, new Date(Date.now() - 1_000))
    const fresh = seedWaitingRun(
      { id: '66666666-6666-4666-8666-666666666666', externalRunId: 'conv-2', invocationId: 'other-attempt' },
      new Date(Date.now() + 60_000),
    )

    const result = await service().sweepExpired()

    expect(result).toEqual({ scanned: 1, expired: 1, interrupted: 0, failed: 0 })
    expect(runs.get(RUN_ID)).toMatchObject({ status: 'error', errorMessage: 'external_timeout' })
    expect(runs.get(fresh.id)?.status).toBe('waiting_external')
    expect(runnerCancel).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN_ID, externalRunner: 'fake', externalRunId: 'conv-1' }),
      'external_timeout',
    )
    expect(workflowCompletion.complete).toHaveBeenCalledWith(
      expect.objectContaining({ result: { kind: 'error', code: 'external_timeout' } }),
    )
  })
})

describe('agentExternalRunService.sweepExpired — interrupted settlement', () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)

  it('fails an external run stuck in running past the grace period with external_settlement_interrupted', async () => {
    seedWaitingRun({ status: 'running', externalClaimedAt: minutesAgo(10) })

    const result = await service().sweepExpired()

    expect(result).toEqual({ scanned: 1, expired: 0, interrupted: 1, failed: 0 })
    expect(runs.get(RUN_ID)).toMatchObject({ status: 'error', errorMessage: 'external_settlement_interrupted' })
    expect(executedCommands).toEqual(['agent_orchestrator.runs.claim_external', 'agent_orchestrator.runs.fail'])
    expect(workflowCompletion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowInstanceId: INSTANCE_ID,
        invocationId: ATTEMPT_ID,
        runId: RUN_ID,
        result: { kind: 'error', code: 'external_settlement_interrupted' },
      }),
    )
    expect(runnerCancel).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN_ID }), 'external_settlement_interrupted')
  })

  it('leaves a settlement inside the grace period and native running runs alone', async () => {
    seedWaitingRun({ status: 'running', externalClaimedAt: minutesAgo(1) })
    seedWaitingRun({
      id: '77777777-7777-4777-8777-777777777777',
      status: 'running',
      runtime: 'native',
      externalRunner: null,
      externalExpiresAt: null,
      externalClaimedAt: minutesAgo(60),
      invocationId: 'native-attempt',
    })

    const result = await service().sweepExpired()

    expect(result).toEqual({ scanned: 0, expired: 0, interrupted: 0, failed: 0 })
    expect(runs.get(RUN_ID)?.status).toBe('running')
    expect(runs.get('77777777-7777-4777-8777-777777777777')?.status).toBe('running')
    expect(executedCommands).toEqual([])
  })

  it('recovers a run once when a concurrent sweeper re-claimed it first', async () => {
    seedWaitingRun({ status: 'running', externalClaimedAt: minutesAgo(10) })
    const claimedBefore = minutesAgo(5)

    await expect(service().failInterruptedSettlement(RUN_ID, claimedBefore)).resolves.toBe(true)
    runs.get(RUN_ID)!.status = 'running'
    executedCommands.length = 0

    await expect(service().failInterruptedSettlement(RUN_ID, claimedBefore)).resolves.toBe(false)
    expect(executedCommands).toEqual(['agent_orchestrator.runs.claim_external'])
  })

  it('still counts the recovery when the workflow redelivery keeps failing', async () => {
    seedWaitingRun({ status: 'running', externalClaimedAt: minutesAgo(10) })
    workflowCompletion.complete.mockRejectedValue(Object.assign(new Error('not applied'), { retryable: true }))

    const result = await service().sweepExpired()

    expect(result).toMatchObject({ interrupted: 1, failed: 0 })
    expect(runs.get(RUN_ID)?.status).toBe('error')
    workflowCompletion.complete.mockReset()
    workflowCompletion.complete.mockResolvedValue({ status: 'resumed' } as never)
  })
})

describe('agentExternalRunService.cancelForWorkflowInstance', () => {
  it('cancels the waiting runs of a cancelled workflow and stops them at the runner', async () => {
    seedWaitingRun()
    const cancelled = await service().cancelForWorkflowInstance({ tenantId: TENANT, organizationId: ORG, workflowInstanceId: INSTANCE_ID })

    expect(cancelled).toBe(1)
    expect(runs.get(RUN_ID)).toMatchObject({ status: 'cancelled', errorMessage: 'workflow_cancelled' })
    expect(runnerCancel).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN_ID }), 'workflow_cancelled')
    expect(workflowCompletion.complete).not.toHaveBeenCalled()

    const late = await service().complete(RUN_ID, { output: { kind: 'research', data: { outcome: 'booked' } } })
    expect(late).toMatchObject({ status: 'cancelled', alreadySettled: true, workflowDelivery: 'not_applicable' })
  })

  it('ignores runs of another tenant', async () => {
    seedWaitingRun()
    const cancelled = await service().cancelForWorkflowInstance({
      tenantId: '99999999-9999-4999-8999-999999999999',
      organizationId: ORG,
      workflowInstanceId: INSTANCE_ID,
    })
    expect(cancelled).toBe(0)
    expect(runs.get(RUN_ID)?.status).toBe('waiting_external')
  })
})

describe('agentExternalRunService.findByExternalRunId', () => {
  it('finds a run by runtime label or runner key, scoped when a scope is given', async () => {
    seedWaitingRun()
    await expect(service().findByExternalRunId('external', 'conv-1')).resolves.toMatchObject({
      runId: RUN_ID,
      externalRunner: 'fake',
      status: 'waiting_external',
      invocationId: ATTEMPT_ID,
    })
    await expect(service().findByExternalRunId('fake', 'conv-1', { tenantId: TENANT, organizationId: ORG })).resolves.toMatchObject({
      runId: RUN_ID,
    })
    await expect(service().findByExternalRunId('other', 'conv-1')).resolves.toBeNull()
    await expect(
      service().findByExternalRunId('external', 'conv-1', { tenantId: '99999999-9999-4999-8999-999999999999', organizationId: ORG }),
    ).resolves.toBeNull()
  })
})
