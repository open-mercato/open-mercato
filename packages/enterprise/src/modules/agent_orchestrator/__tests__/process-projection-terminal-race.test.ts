import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentProposal, AgentRun, ProcessInstance } from '../data/entities'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => {}),
}))

import { recomputeProcessInstance } from '../lib/processes/processProjection'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const PROCESS = '33333333-3333-4333-8333-333333333333'
const SCOPE = { tenantId: TENANT, organizationId: ORG }

type Row = Record<string, unknown>

/**
 * Snapshot-isolated fake: every read returns a COPY of the committed row and only
 * a flush writes it back, so two recomputes that read before either writes see
 * the same stale status — the interleaving PostgreSQL allows without a row lock.
 * `transactional` serializes its callbacks, standing in for `FOR UPDATE`.
 */
function createSnapshotEm() {
  const stores = new Map<unknown, Row[]>()
  const storeFor = (entity: unknown): Row[] => {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, value]) => (row[key] ?? null) === value)
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const lockedReads: Array<{ inTransaction: boolean; opts: unknown }> = []
  let transactionDepth = 0
  let chain: Promise<unknown> = Promise.resolve()
  const pending: Row[] = []

  const em = {
    fork: () => em,
    async transactional<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        transactionDepth += 1
        try {
          return await work(em)
        } finally {
          transactionDepth -= 1
        }
      })
      chain = run.catch(() => undefined)
      return run
    },
    create(entity: unknown, data: Row) {
      return { ...data, __entity: entity }
    },
    persist(row: Row) {
      pending.push(row)
      return em
    },
    async flush() {
      await tick()
      for (const row of pending.splice(0)) {
        const entity = row.__entity ?? ProcessInstance
        const store = storeFor(entity)
        const committed = store.find((candidate) => candidate.id === row.id)
        if (committed) Object.assign(committed, row)
        else store.push({ ...row, id: row.id ?? `id-${store.length + 1}` })
      }
    },
    async findOne(entity: unknown, where: Row, opts?: unknown) {
      if (entity === ProcessInstance) lockedReads.push({ inTransaction: transactionDepth > 0, opts })
      await tick()
      const row = storeFor(entity).find((candidate) => matches(candidate, where))
      return row ? { ...row, __entity: entity } : null
    },
    async find(entity: unknown, where: Row) {
      await tick()
      return storeFor(entity).filter((row) => matches(row, where)).map((row) => ({ ...row }))
    },
  }
  return { em: em as unknown as EntityManager, storeFor, lockedReads }
}

function seed(storeFor: (entity: unknown) => Row[]) {
  storeFor(ProcessInstance).push({
    id: 'exec-1',
    tenantId: TENANT,
    organizationId: ORG,
    workflowInstanceId: PROCESS,
    status: 'running',
    openedAt: new Date('2026-07-10T09:00:00Z'),
    lastActivityAt: new Date('2026-07-10T09:00:00Z'),
    deletedAt: null,
  })
  storeFor(AgentRun).push({
    id: 'run-1',
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'claims.intake',
    workflowInstanceId: PROCESS,
    stepId: 'intake',
    costMinor: null,
    currency: null,
    createdAt: new Date('2026-07-10T09:00:00Z'),
    updatedAt: new Date('2026-07-10T09:00:05Z'),
    deletedAt: null,
  })
  storeFor(AgentProposal).push({
    id: 'prop-1',
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'claims.intake',
    workflowInstanceId: PROCESS,
    stepId: 'intake',
    disposition: 'approved',
    createdAt: new Date('2026-07-10T09:00:10Z'),
    updatedAt: new Date('2026-07-10T09:00:20Z'),
    deletedAt: null,
  })
}

describe('recomputeProcessInstance — terminal latch under concurrency', () => {
  it('reads the execution row FOR UPDATE inside a transaction', async () => {
    const { em, storeFor, lockedReads } = createSnapshotEm()
    seed(storeFor)

    await recomputeProcessInstance(em, SCOPE, PROCESS)

    expect(lockedReads).toEqual([
      {
        inTransaction: true,
        opts: { exclude: ['milestonesReached'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      },
    ])
  })

  it('keeps a terminal status when a completed signal and a disposed recompute race', async () => {
    const { em, storeFor } = createSnapshotEm()
    seed(storeFor)

    await Promise.all([
      recomputeProcessInstance(em, SCOPE, PROCESS, { terminal: 'completed' }),
      recomputeProcessInstance(em, SCOPE, PROCESS),
    ])

    expect(storeFor(ProcessInstance)).toHaveLength(1)
    expect(storeFor(ProcessInstance)[0].status).toBe('completed')
  })

  it('never moves a terminal row back to a non-terminal status on a late recompute', async () => {
    const { em, storeFor } = createSnapshotEm()
    seed(storeFor)
    storeFor(ProcessInstance)[0].status = 'failed'

    const result = await recomputeProcessInstance(em, SCOPE, PROCESS)

    expect(result?.status).toBe('failed')
    expect(storeFor(ProcessInstance)[0].status).toBe('failed')
  })
})
