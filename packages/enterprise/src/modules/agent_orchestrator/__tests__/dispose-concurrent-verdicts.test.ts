import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AgentProposal } from '../data/entities'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => {}),
}))
jest.mock('../lib/disposition/resume', () => ({
  resumeWorkflowForProposal: jest.fn(async () => {}),
}))

import { emitAgentOrchestratorEvent } from '../events'
import { disposeProposalCommand, type DisposeProposalCommandInput } from '../commands/dispose'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OPERATOR_A = '33333333-3333-4333-8333-333333333333'
const OPERATOR_B = '66666666-6666-4666-8666-666666666666'
const PROPOSAL_ID = '44444444-4444-4444-8444-444444444444'

const PAYLOAD = {
  options: [{ id: 'advance', label: 'Advance', confidence: 0.7, actions: [{ type: 'set_stage', payload: {} }] }],
}

type Row = Record<string, unknown>

/**
 * Snapshot fake: every read hands out a COPY of the committed row and a flush
 * writes the copy back, so two verdicts that read before either commits both see
 * `pending` — the interleaving PostgreSQL allows. `nativeUpdate` is atomic like a
 * single UPDATE statement: it checks its predicate against the committed row.
 */
function createSnapshotEm() {
  const proposals: Row[] = []
  const managed: Row[] = []
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, value]) => (row[key] ?? null) === value)
  const em = {
    fork: () => em,
    async begin() {},
    async commit() {},
    async rollback() {},
    async findOne(_entity: unknown, where: Row) {
      await tick()
      const row = proposals.find((candidate) => matches(candidate, where))
      if (!row) return null
      const copy = { ...row }
      managed.push(copy)
      return copy
    },
    async find() {
      return []
    },
    async nativeUpdate(_entity: unknown, where: Row, data: Row) {
      await tick()
      const rows = proposals.filter((row) => matches(row, where))
      for (const row of rows) Object.assign(row, data)
      return rows.length
    },
    create(_entity: unknown, data: Row) {
      return { ...data }
    },
    persist() {
      return em
    },
    async flush() {
      await tick()
      for (const copy of managed.splice(0)) {
        const committed = proposals.find((row) => row.id === copy.id)
        if (committed && copy.disposition !== 'pending') Object.assign(committed, copy)
      }
    },
  }
  proposals.push({
    id: PROPOSAL_ID,
    tenantId: TENANT,
    organizationId: ORG,
    runId: null,
    agentId: 'deals.health_check',
    workflowInstanceId: null,
    stepId: null,
    userTaskId: null,
    source: 'runtime',
    disposition: 'pending',
    dispositionByUserId: null,
    dispositionRule: null,
    dispositionReason: null,
    selectedOptionId: null,
    confidence: 0.7,
    payload: PAYLOAD,
    updatedAt: new Date('2026-08-11T00:00:00.000Z'),
    deletedAt: null,
  })
  return { em: em as unknown as EntityManager, proposals }
}

function makeCtx(em: EntityManager): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return { execute: async () => ({ result: {} }) }
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    },
    request: new Request('http://test/dispose', { method: 'POST' }),
  } as unknown as CommandRuntimeContext
}

const approveBy = (userId: string): DisposeProposalCommandInput => ({
  proposalId: PROPOSAL_ID,
  tenantId: TENANT,
  organizationId: ORG,
  userId,
  disposition: 'approved',
  selectedOptionId: 'advance',
})

const rejectBy = (userId: string): DisposeProposalCommandInput => ({
  proposalId: PROPOSAL_ID,
  tenantId: TENANT,
  organizationId: ORG,
  userId,
  disposition: 'rejected',
  reason: 'not now',
})

const autoApprove: DisposeProposalCommandInput = {
  proposalId: PROPOSAL_ID,
  tenantId: TENANT,
  organizationId: ORG,
  disposition: 'auto_approved',
  selectedOptionId: 'advance',
  dispositionRule: 'threshold',
  skipResume: true,
}

function disposedEvents() {
  return (emitAgentOrchestratorEvent as jest.Mock).mock.calls.filter(
    ([eventId]) => eventId === 'agent_orchestrator.proposal.disposed',
  )
}

describe('dispose command — concurrent verdicts', () => {
  beforeEach(() => {
    ;(emitAgentOrchestratorEvent as jest.Mock).mockClear()
  })

  test.each([
    ['two operators, approve vs reject', approveBy(OPERATOR_A), rejectBy(OPERATOR_B)],
    ['auto-approve vs a human reject', autoApprove, rejectBy(OPERATOR_B)],
  ])('%s: exactly one commits, the other gets 409, one disposed event', async (_label, first, second) => {
    const { em, proposals } = createSnapshotEm()

    const settled = await Promise.allSettled([
      disposeProposalCommand.execute(first, makeCtx(em)),
      disposeProposalCommand.execute(second, makeCtx(em)),
    ])

    const fulfilled = settled.filter((outcome) => outcome.status === 'fulfilled')
    const rejected = settled.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(isCrudHttpError(rejected[0].reason)).toBe(true)
    expect((rejected[0].reason as { status: number }).status).toBe(409)
    expect(disposedEvents()).toHaveLength(1)
    const winner = (fulfilled[0] as PromiseFulfilledResult<{ disposition: string }>).value
    expect(proposals[0].disposition).toBe(winner.disposition)
    expect(disposedEvents()[0][1]).toMatchObject({ disposition: winner.disposition })
  })

  test('the same verdict twice is idempotent: both succeed, one disposed event', async () => {
    const { em, proposals } = createSnapshotEm()

    const results = await Promise.all([
      disposeProposalCommand.execute(approveBy(OPERATOR_A), makeCtx(em)),
      disposeProposalCommand.execute(approveBy(OPERATOR_B), makeCtx(em)),
    ])

    expect(results.map((result) => result.disposition)).toEqual(['approved', 'approved'])
    expect(proposals[0].disposition).toBe('approved')
    expect(disposedEvents()).toHaveLength(1)
  })
})
