/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'
import type { AgentRunnerStartCtx, AgentRunnerStartResult, ExternalRunRef } from '../lib/runtime/runnerRegistry'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => undefined),
}))
jest.mock('../lib/crudCache', () => ({
  invalidateAgentRunCache: jest.fn(async () => undefined),
  invalidateAgentProposalCache: jest.fn(async () => undefined),
}))
jest.mock('../lib/trace/definitionHash', () => ({
  resolveAgentDefinitionHash: () => null,
  resolveRunAgentVersion: () => null,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
}))

import { AgentProposal, AgentRun } from '../data/entities'
import {
  cancelAgentRunCommand,
  claimExternalAgentRunCommand,
  completeAgentRunCommand,
  createAgentRunCommand,
  failAgentRunCommand,
  waitExternalAgentRunCommand,
} from '../commands/runs'
import { ExternalAgentRunDispatcher, EXTERNAL_RUN_NOT_PARKED_CODE } from '../lib/runtime/externalAgentRunner'
import { createAgentExternalRunService } from '../lib/runtime/agentExternalRunService'
import { registerAgentRuntimeRunner } from '../lib/runtime/runnerRegistry'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const INSTANCE_ID = '44444444-4444-4444-8444-444444444444'

type Row = Record<string, unknown>

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  if (expected !== null && typeof expected === 'object') {
    const operator = expected as { $in?: unknown[]; $ne?: unknown; $lt?: Date }
    if (operator.$in) return operator.$in.includes(actual)
    if ('$ne' in operator) return actual !== operator.$ne
    if (operator.$lt) return actual instanceof Date && actual.getTime() < operator.$lt.getTime()
  }
  return actual === expected
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === '$or' && Array.isArray(value)) return value.some((branch) => matches(row, branch as Row))
    return matchesValue(row[key] ?? null, value)
  })
}

/** In-memory EntityManager: conditional `nativeUpdate`, and `transactional` that rolls every row back on a throw. */
function createDatabase() {
  const stores = new Map<unknown, Row[]>()
  const pending: Array<{ entity: unknown; row: Row }> = []
  const failFlush: { entity: unknown | null } = { entity: null }
  const storeFor = (entity: unknown): Row[] => {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  const em = {
    fork: () => em,
    create: (entity: unknown, data: Row) => {
      const row: Row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data }
      Object.defineProperty(row, '__entity', { value: entity, enumerable: false })
      return row
    },
    persist: (row: Row) => {
      pending.push({ entity: (row as { __entity?: unknown }).__entity, row })
      return em
    },
    flush: async () => {
      if (failFlush.entity && pending.some((entry) => entry.entity === failFlush.entity)) {
        failFlush.entity = null
        pending.length = 0
        throw new Error('insert failed')
      }
      for (const { entity, row } of pending.splice(0)) {
        const store = storeFor(entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    findOne: async (entity: unknown, where: Row) => storeFor(entity).find((row) => matches(row, where)) ?? null,
    find: async (entity: unknown, where: Row) => storeFor(entity).filter((row) => matches(row, where)),
    count: async (entity: unknown, where: Row) => storeFor(entity).filter((row) => matches(row, where)).length,
    nativeUpdate: async (entity: unknown, where: Row, data: Row) => {
      const hits = storeFor(entity).filter((row) => matches(row, where))
      for (const row of hits) Object.assign(row, data)
      return hits.length
    },
    transactional: async <T>(callback: (tx: typeof em) => Promise<T>): Promise<T> => {
      const snapshot = [...stores.entries()].map(([entity, rows]) => [entity, rows.map((row) => [row, { ...row }] as const)] as const)
      try {
        return await callback(em)
      } catch (error) {
        for (const [entity, rows] of snapshot) {
          stores.set(entity, rows.map(([row]) => row))
          for (const [row, copy] of rows) {
            for (const key of Object.keys(row)) delete row[key]
            Object.assign(row, copy)
          }
        }
        throw error
      }
    },
  }
  return { em, storeFor, failFlush }
}

const handlers = new Map<string, CommandHandler<unknown, unknown>>(
  [
    createAgentRunCommand,
    completeAgentRunCommand,
    failAgentRunCommand,
    waitExternalAgentRunCommand,
    claimExternalAgentRunCommand,
    cancelAgentRunCommand,
  ].map((handler) => [handler.id, handler as CommandHandler<unknown, unknown>]),
)

function setup() {
  const database = createDatabase()
  const commandBus = {
    execute: async (id: string, { input, ctx }: { input: unknown; ctx: CommandRuntimeContext }) => {
      const handler = handlers.get(id)
      if (!handler) throw new Error(`unexpected command ${id}`)
      return { result: await handler.execute(input, ctx) }
    },
  }
  const container = {
    resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
      if (name === 'em') return database.em
      if (name === 'commandBus') return commandBus
      if (options?.allowUnregistered) return undefined
      throw new Error(`unregistered ${name}`)
    },
  } as unknown as AwilixContainer
  return { ...database, commandBus, container }
}

function entry(overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
  return {
    id: 'test.voice',
    moduleId: 'test',
    resultKind: 'research',
    schema: z.unknown(),
    tools: [],
    skills: [],
    subAgents: [],
    label: 'voice',
    description: 'voice',
    instructions: '',
    runtime: 'external',
    externalRunner: 'race',
    ...overrides,
  }
}

const runnerCancel = jest.fn<Promise<void>, [ExternalRunRef, string]>(async () => undefined)
let unregister: (() => void) | null = null

afterEach(() => {
  unregister?.()
  unregister = null
  runnerCancel.mockClear()
})

describe('external run start vs. workflow cancellation', () => {
  it('cancels a run whose runner is still starting; the late park does not apply and the started call is cancelled', async () => {
    const harness = setup()
    const service = createAgentExternalRunService(harness.container)
    const start = jest.fn<Promise<AgentRunnerStartResult>, [AgentRegistryEntry, unknown, AgentRunnerStartCtx]>(async () => {
      const cancelled = await service.cancelForWorkflowInstance({ tenantId: TENANT, organizationId: ORG, workflowInstanceId: INSTANCE_ID })
      expect(cancelled).toBe(1)
      return { kind: 'pending', externalRunId: 'conv-9', expiresAt: new Date(Date.now() + 60_000) }
    })
    unregister = registerAgentRuntimeRunner({ key: 'race', start, cancel: runnerCancel })
    const dispatcher = new ExternalAgentRunDispatcher({ container: harness.container, commandBus: harness.commandBus as never })

    await expect(
      dispatcher.run(entry(), {}, {
        tenantId: TENANT,
        organizationId: ORG,
        userId: 'user-1',
        workflowInstanceId: INSTANCE_ID,
        stepId: 'call_customer',
        invocationId: 'attempt-1',
      }),
    ).rejects.toMatchObject({ code: EXTERNAL_RUN_NOT_PARKED_CODE })

    const rows = harness.storeFor(AgentRun)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'cancelled', errorMessage: 'workflow_cancelled', externalRunId: null })
    expect(rows.filter((row) => row.status === 'waiting_external')).toEqual([])
    expect(runnerCancel).toHaveBeenCalledTimes(1)
    expect(runnerCancel).toHaveBeenCalledWith(
      expect.objectContaining({ runId: rows[0].id, externalRunner: 'race', externalRunId: 'conv-9' }),
      EXTERNAL_RUN_NOT_PARKED_CODE,
    )
  })

  it('still cancels through the claim when the run parked before the cancellation arrived', async () => {
    const harness = setup()
    const start = jest.fn<Promise<AgentRunnerStartResult>, [AgentRegistryEntry, unknown, AgentRunnerStartCtx]>(async () => ({
      kind: 'pending',
      externalRunId: 'conv-10',
      expiresAt: new Date(Date.now() + 60_000),
    }))
    unregister = registerAgentRuntimeRunner({ key: 'race', start, cancel: runnerCancel })
    const dispatcher = new ExternalAgentRunDispatcher({ container: harness.container, commandBus: harness.commandBus as never })
    await expect(
      dispatcher.run(entry(), {}, {
        tenantId: TENANT,
        organizationId: ORG,
        userId: 'user-1',
        workflowInstanceId: INSTANCE_ID,
        stepId: 'call_customer',
        invocationId: 'attempt-1',
      }),
    ).resolves.toMatchObject({ kind: 'pending', externalRunId: 'conv-10' })

    const service = createAgentExternalRunService(harness.container)
    expect(await service.cancelForWorkflowInstance({ tenantId: TENANT, organizationId: ORG, workflowInstanceId: INSTANCE_ID })).toBe(1)
    expect(harness.storeFor(AgentRun)[0]).toMatchObject({ status: 'cancelled', errorMessage: 'workflow_cancelled' })
    expect(runnerCancel).toHaveBeenCalledWith(expect.objectContaining({ externalRunId: 'conv-10' }), 'workflow_cancelled')
  })

  it('leaves a run another settler holds to that settler', async () => {
    const harness = setup()
    const claimedAt = new Date()
    harness.storeFor(AgentRun).push({
      id: randomUUID(),
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'test.voice',
      status: 'running',
      externalRunner: 'race',
      externalClaimedAt: claimedAt,
      workflowInstanceId: INSTANCE_ID,
    })
    const service = createAgentExternalRunService(harness.container)
    expect(await service.cancelForWorkflowInstance({ tenantId: TENANT, organizationId: ORG, workflowInstanceId: INSTANCE_ID })).toBe(0)
    expect(harness.storeFor(AgentRun)[0]).toMatchObject({ status: 'running', externalClaimedAt: claimedAt })
  })
})

describe('runs.complete with the proposal of an external run', () => {
  const proposalPayload = { options: [] }

  function seedClaimedRun(harness: ReturnType<typeof setup>) {
    const claimedAt = new Date()
    const row: Row = {
      id: randomUUID(),
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'test.voice',
      status: 'running',
      externalRunner: 'race',
      externalClaimedAt: claimedAt,
      externalDeliveryPending: false,
      workflowInstanceId: INSTANCE_ID,
      invocationId: 'attempt-1',
    }
    harness.storeFor(AgentRun).push(row)
    return { row, claimToken: claimedAt.toISOString() }
  }

  function completeInput(row: Row, claimToken: string) {
    return {
      runId: row.id,
      status: 'ok',
      output: { kind: 'proposal', proposal: proposalPayload },
      resultKind: 'proposal',
      externalClaimToken: claimToken,
      proposal: {
        tenantId: TENANT,
        organizationId: ORG,
        agentId: 'test.voice',
        runId: row.id,
        payload: proposalPayload,
        confidence: null,
        workflowInstanceId: INSTANCE_ID,
        stepId: 'call_customer',
      },
    }
  }

  function commandCtx(harness: ReturnType<typeof setup>): CommandRuntimeContext {
    return {
      container: harness.container,
      auth: { tenantId: TENANT },
      selectedOrganizationId: ORG,
    } as unknown as CommandRuntimeContext
  }

  it('commits the terminal transition and the proposal in one write', async () => {
    const harness = setup()
    const { row, claimToken } = seedClaimedRun(harness)
    const result = await completeAgentRunCommand.execute(completeInput(row, claimToken), commandCtx(harness))
    expect(result).toEqual({ runId: row.id, applied: true })
    expect(row).toMatchObject({ status: 'ok', externalDeliveryPending: true })
    expect(harness.storeFor(AgentProposal)).toHaveLength(1)
    expect(harness.storeFor(AgentProposal)[0]).toMatchObject({ runId: row.id, disposition: 'none_proposed' })
  })

  it('rolls the terminal transition back when the proposal cannot be written: never ok without a proposal', async () => {
    const harness = setup()
    const { row, claimToken } = seedClaimedRun(harness)
    harness.failFlush.entity = AgentProposal
    await expect(completeAgentRunCommand.execute(completeInput(row, claimToken), commandCtx(harness))).rejects.toThrow('insert failed')
    expect(row).toMatchObject({ status: 'running', externalClaimedAt: new Date(claimToken) })
    expect(harness.storeFor(AgentProposal)).toEqual([])

    const retried = await completeAgentRunCommand.execute(completeInput(row, claimToken), commandCtx(harness))
    expect(retried.applied).toBe(true)
    expect(row.status).toBe('ok')
    expect(harness.storeFor(AgentProposal)).toHaveLength(1)
  })

  it('refuses a proposal that belongs to another run', async () => {
    const harness = setup()
    const { row, claimToken } = seedClaimedRun(harness)
    const input = completeInput(row, claimToken)
    input.proposal.runId = randomUUID()
    await expect(completeAgentRunCommand.execute(input, commandCtx(harness))).rejects.toThrow('does not belong')
    expect(row.status).toBe('running')
    expect(harness.storeFor(AgentProposal)).toEqual([])
  })
})
