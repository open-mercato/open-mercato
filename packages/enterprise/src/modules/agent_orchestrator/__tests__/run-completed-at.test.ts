/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { AgentRun } from '../data/entities'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => {}),
}))

import { completeAgentRunCommand, failAgentRunCommand } from '../commands/runs'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_ORG = '33333333-3333-4333-8333-333333333333'
const OTHER_TENANT = '44444444-4444-4444-8444-444444444444'

/** Minimal in-memory EntityManager fake (see run-flag-rerun.test.ts). */
function createFakeEm() {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const pending: Array<Record<string, unknown>> = []
  let idSeq = 0

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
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
        if (!row.id) row.id = `id-${++idSeq}`
        const entity = (row as { __entity?: unknown }).__entity
        const store = storeFor(entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      return (
        storeFor(entity).find((row) =>
          Object.entries(where).every(([key, value]) => (row[key] ?? null) === value),
        ) ?? null
      )
    },
  }
  return { em: em as unknown as EntityManager, storeFor }
}

function makeCtx(em: EntityManager): CommandRuntimeContext {
  const container = {
    resolve(name: string) {
      if (name === 'em') return em
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  }
  return { container, auth: { tenantId: TENANT }, selectedOrganizationId: ORG } as unknown as CommandRuntimeContext
}

function seedRunningRun(
  storeFor: (entity: unknown) => Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
) {
  const row = {
    id: RUN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'deals.health_check',
    status: 'running',
    completedAt: null,
    ...overrides,
  }
  storeFor(AgentRun).push(row)
  return row
}

describe('runs.complete / runs.fail — forensic completed_at stamping', () => {
  beforeEach(() => jest.clearAllMocks())

  it('runs.complete stamps completed_at at the terminal transition', async () => {
    const { em, storeFor } = createFakeEm()
    const row = seedRunningRun(storeFor)
    await completeAgentRunCommand.execute(
      { runId: RUN_ID, status: 'ok', output: { kind: 'research', data: {} }, resultKind: 'research' },
      makeCtx(em),
    )
    expect(row.status).toBe('ok')
    expect(row.completedAt).toBeInstanceOf(Date)
  })

  it('runs.fail stamps completed_at at the terminal transition', async () => {
    const { em, storeFor } = createFakeEm()
    const row = seedRunningRun(storeFor)
    await failAgentRunCommand.execute({ runId: RUN_ID, errorMessage: 'boom' }, makeCtx(em))
    expect(row.status).toBe('error')
    expect(row.completedAt).toBeInstanceOf(Date)
  })

  it('never overwrites a pre-existing completed_at', async () => {
    const { em, storeFor } = createFakeEm()
    const original = new Date('2026-07-01T10:00:00Z')
    const row = seedRunningRun(storeFor, { completedAt: original })
    await completeAgentRunCommand.execute(
      { runId: RUN_ID, status: 'ok', output: { kind: 'research', data: {} }, resultKind: 'research' },
      makeCtx(em),
    )
    expect(row.completedAt).toBe(original)
  })

  it('a late complete or fail does not overwrite an external run another settler already finished', async () => {
    const { em, storeFor } = createFakeEm()
    const settledAt = new Date('2026-12-14T10:00:00Z')
    const row = seedRunningRun(storeFor, {
      status: 'error',
      externalRunner: 'elevenlabs',
      errorMessage: 'external_settlement_interrupted',
      completedAt: settledAt,
    })
    await completeAgentRunCommand.execute(
      { runId: RUN_ID, status: 'ok', output: { kind: 'research', data: {} }, resultKind: 'research' },
      makeCtx(em),
    )
    await failAgentRunCommand.execute({ runId: RUN_ID, errorMessage: 'late' }, makeCtx(em))
    expect(row.status).toBe('error')
    expect(row.errorMessage).toBe('external_settlement_interrupted')
    expect(row.output).toBeUndefined()
  })

  it('settles an external run the caller holds in running', async () => {
    const { em, storeFor } = createFakeEm()
    const row = seedRunningRun(storeFor, { externalRunner: 'elevenlabs' })
    await failAgentRunCommand.execute({ runId: RUN_ID, errorMessage: 'external_timeout' }, makeCtx(em))
    expect(row.status).toBe('error')
  })
})

describe('runs.complete / runs.fail — tenant and organization scoping', () => {
  beforeEach(() => jest.clearAllMocks())

  const completeInput = { runId: RUN_ID, status: 'ok' as const, output: { kind: 'research' as const, data: {} }, resultKind: 'research' as const }

  it.each([
    ['another organization', { organizationId: OTHER_ORG }],
    ['another tenant', { tenantId: OTHER_TENANT }],
  ])('runs.complete does not touch a run from %s', async (_label, owner) => {
    const { em, storeFor } = createFakeEm()
    const row = seedRunningRun(storeFor, owner)
    await expect(completeAgentRunCommand.execute(completeInput, makeCtx(em))).rejects.toThrow('agent run not found')
    expect(row.status).toBe('running')
    expect(row.completedAt).toBeNull()
  })

  it.each([
    ['another organization', { organizationId: OTHER_ORG }],
    ['another tenant', { tenantId: OTHER_TENANT }],
  ])('runs.fail does not touch a run from %s', async (_label, owner) => {
    const { em, storeFor } = createFakeEm()
    const row = seedRunningRun(storeFor, owner)
    await expect(failAgentRunCommand.execute({ runId: RUN_ID, errorMessage: 'boom' }, makeCtx(em))).rejects.toThrow('agent run not found')
    expect(row.status).toBe('running')
    expect(row).not.toHaveProperty('errorMessage')
  })

  it('refuses to run without a tenant and organization in the command context', async () => {
    const { em, storeFor } = createFakeEm()
    const row = seedRunningRun(storeFor)
    const unscoped = { container: makeCtx(em).container } as unknown as CommandRuntimeContext
    await expect(completeAgentRunCommand.execute(completeInput, unscoped)).rejects.toThrow('requires tenant and organization')
    await expect(failAgentRunCommand.execute({ runId: RUN_ID, errorMessage: 'boom' }, unscoped)).rejects.toThrow('requires tenant and organization')
    expect(row.status).toBe('running')
  })
})
