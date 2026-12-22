/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(
    async (em: { findOne: (entity: unknown, where: unknown) => Promise<unknown> }, entity: unknown, where: unknown) =>
      em.findOne(entity, where),
  ),
  findWithDecryption: jest.fn(
    async (em: { find: (entity: unknown, where: unknown) => Promise<unknown> }, entity: unknown, where: unknown) =>
      em.find(entity, where),
  ),
}))

import { emitAgentOrchestratorEvent } from '../events'
import { executeCaseRun, replaySuiteRun } from '../lib/eval/evalReplayService'
import { AgentEvalCaseRun, AgentEvalSuiteRun } from '../data/entities'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const SCOPE = { tenantId: TENANT, organizationId: ORG }
const SUITE = '33333333-3333-4333-8333-333333333333'
const CASE_RUN = '44444444-4444-4444-8444-444444444444'
const CASE = '55555555-5555-4555-8555-555555555555'

type Row = Record<string, unknown>

/**
 * Snapshot fake: reads hand out copies of the committed rows and only a flush
 * writes an entity back, so a value read before a concurrent writer committed
 * stays stale in memory — what a second worker replica actually sees.
 */
function createSnapshotEm(seed: Array<[unknown, Row[]]>, hooks: { afterFirstRead?: (entity: unknown) => void } = {}) {
  const stores = new Map<unknown, Row[]>(seed.map(([entity, rows]) => [entity, rows.map((row) => ({ ...row }))]))
  const storeFor = (entity: unknown) => {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity) as Row[]
  }
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value)
  const managed: Row[] = []
  const nativeUpdates: Array<{ entity: unknown; where: Row; data: Row; affected: number }> = []
  const readEntities = new Set<unknown>()
  const em = {
    fork: () => em,
    async findOne(entity: unknown, where: Row) {
      const row = storeFor(entity).find((candidate) => matches(candidate, where))
      if (!row) return null
      const copy = { ...row, __entity: entity }
      managed.push(copy)
      if (!readEntities.has(entity)) {
        readEntities.add(entity)
        hooks.afterFirstRead?.(entity)
      }
      return copy
    },
    async find(entity: unknown, where: Row) {
      return storeFor(entity)
        .filter((row) => matches(row, where))
        .map((row) => {
          const copy = { ...row, __entity: entity }
          managed.push(copy)
          return copy
        })
    },
    async nativeUpdate(entity: unknown, where: Row, data: Row) {
      const rows = storeFor(entity).filter((row) => matches(row, where))
      for (const row of rows) Object.assign(row, data)
      nativeUpdates.push({ entity, where, data, affected: rows.length })
      return rows.length
    },
    async refresh(entity: Row) {
      const committed = storeFor(entity.__entity).find((row) => row.id === entity.id)
      if (committed) Object.assign(entity, committed)
      return entity
    },
    async flush() {
      for (const entity of managed) {
        const committed = storeFor(entity.__entity).find((row) => row.id === entity.id)
        if (!committed) continue
        for (const [key, value] of Object.entries(entity)) {
          if (key !== '__entity') committed[key] = value
        }
      }
    },
  }
  return { em: em as unknown as EntityManager, storeFor, nativeUpdates }
}

function containerFor(em: EntityManager) {
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    throw new Error(`[test] unexpected resolve: ${name}`)
  })
  return { container: { resolve } as unknown as AwilixContainer, resolve }
}

describe('eval case run claim', () => {
  beforeEach(() => {
    ;(emitAgentOrchestratorEvent as jest.Mock).mockClear()
  })

  it('claims a pending case run with a conditional pending → running update', async () => {
    const { em, nativeUpdates } = createSnapshotEm([
      [AgentEvalCaseRun, [{ id: CASE_RUN, ...SCOPE, suiteRunId: SUITE, evalCaseId: CASE, status: 'pending' }]],
    ])
    const { container } = containerFor(em)

    await executeCaseRun(container, CASE_RUN, SCOPE, 'user-1')

    expect(nativeUpdates[0]).toMatchObject({
      entity: AgentEvalCaseRun,
      where: { id: CASE_RUN, ...SCOPE, status: 'pending' },
      data: { status: 'running' },
      affected: 1,
    })
  })

  it('skips a case run another worker already claimed: no inference, no progress event', async () => {
    const { em, storeFor } = createSnapshotEm([
      [AgentEvalCaseRun, [{ id: CASE_RUN, ...SCOPE, suiteRunId: SUITE, evalCaseId: CASE, status: 'running' }]],
    ])
    const { container, resolve } = containerFor(em)

    const outcome = await executeCaseRun(container, CASE_RUN, SCOPE, 'user-1')

    expect(outcome).toEqual({ caseRunId: CASE_RUN, status: 'running', passed: null, score: null })
    expect(resolve.mock.calls.map(([name]) => name)).toEqual(['em'])
    expect(emitAgentOrchestratorEvent).not.toHaveBeenCalled()
    expect(storeFor(AgentEvalCaseRun)[0].status).toBe('running')
  })

  it('never runs a case the suite cancel skipped', async () => {
    const { em, storeFor } = createSnapshotEm([
      [AgentEvalCaseRun, [{ id: CASE_RUN, ...SCOPE, suiteRunId: SUITE, evalCaseId: CASE, status: 'skipped' }]],
    ])
    const { container, resolve } = containerFor(em)

    const outcome = await executeCaseRun(container, CASE_RUN, SCOPE, 'user-1')

    expect(outcome.status).toBe('skipped')
    expect(resolve.mock.calls.map(([name]) => name)).toEqual(['em'])
    expect(storeFor(AgentEvalCaseRun)[0].status).toBe('skipped')
  })
})

describe('replaySuiteRun — queued → running', () => {
  it('does not flip a suite cancelled after it was read back to running', async () => {
    const { em, storeFor } = createSnapshotEm(
      [
        [AgentEvalSuiteRun, [{ id: SUITE, ...SCOPE, agentDefinitionId: 'agent', status: 'queued' }]],
        [AgentEvalCaseRun, [{ id: CASE_RUN, ...SCOPE, suiteRunId: SUITE, evalCaseId: CASE, status: 'pending' }]],
      ],
      {
        afterFirstRead(entity) {
          if (entity !== AgentEvalSuiteRun) return
          storeFor(AgentEvalSuiteRun)[0].status = 'cancelled'
          storeFor(AgentEvalCaseRun)[0].status = 'skipped'
        },
      },
    )
    const { container, resolve } = containerFor(em)

    await replaySuiteRun(container, SUITE, SCOPE, 'user-1')

    expect(storeFor(AgentEvalSuiteRun)[0].status).toBe('cancelled')
    expect(storeFor(AgentEvalCaseRun)[0].status).toBe('skipped')
    expect(resolve.mock.calls.every(([name]) => name === 'em')).toBe(true)
  })
})
