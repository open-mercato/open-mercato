import { beforeEach, describe, expect, jest, test } from '@jest/globals'

const enqueueForDisposedProposal = jest.fn<(...args: unknown[]) => Promise<boolean>>()

jest.mock('../lib/trace/otel/exportJob', () => ({
  enqueueOtelExportForDisposedProposal: (...args: unknown[]) => enqueueForDisposedProposal(...args),
}))

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE: 'agent-orchestrator-otel-export',
  getAgentOrchestratorQueue: () => ({ enqueue: jest.fn() }),
}))

jest.mock('../data/entities', () => ({
  AgentProposal: class AgentProposal {},
  AgentRun: class AgentRun {},
}))

import handler, { metadata } from '../subscribers/otel-export-proposal-disposed'
import { findDisposedProposalRun } from '../lib/trace/otel/disposedProposalExport'
import { AgentProposal, AgentRun } from '../data/entities'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const PROPOSAL_ID = '44444444-4444-4444-8444-444444444444'
const COMPLETED_AT = new Date('2026-10-27T10:00:00.000Z')
const CREATED_AT = new Date('2026-10-27T09:59:00.000Z')

function makeFindOne(rows: { proposal: unknown; run: unknown }) {
  return jest.fn(async (entity: unknown, ..._args: unknown[]) => {
    if (entity === AgentProposal) return rows.proposal
    if (entity === AgentRun) return rows.run
    return null
  })
}

const proposalRow = { id: PROPOSAL_ID, runId: RUN_ID, agentId: 'sales.quote_drafter' }
const runRow = { id: RUN_ID, status: 'ok', createdAt: CREATED_AT, completedAt: COMPLETED_AT }
const expectedRun = {
  runId: RUN_ID,
  agentId: 'sales.quote_drafter',
  runStatus: 'ok',
  runCreatedAt: CREATED_AT,
  runCompletedAt: COMPLETED_AT,
}
const scope = { proposalId: PROPOSAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID }

beforeEach(() => {
  enqueueForDisposedProposal.mockReset()
  enqueueForDisposedProposal.mockResolvedValue(true)
})

describe('otel-export-proposal-disposed subscriber', () => {
  test('is a persistent subscriber on proposal.disposed with its own id', () => {
    expect(metadata).toEqual({
      event: 'agent_orchestrator.proposal.disposed',
      persistent: true,
      id: 'agent_orchestrator:otel-export-proposal-disposed',
    })
  })

  test('hands the event to the disposed-proposal export gate with a proposal lookup', async () => {
    const findOne = makeFindOne({ proposal: proposalRow, run: runRow })
    const em = { fork: () => em, findOne }
    const ctx = { resolve: <T = unknown>(_name: string) => em as unknown as T }
    const event = { ...scope }
    await handler(event, ctx)
    expect(enqueueForDisposedProposal).toHaveBeenCalledTimes(1)
    const [payload, container, deps] = enqueueForDisposedProposal.mock.calls[0] as [
      unknown,
      unknown,
      { findProposalRun: (scope: { proposalId: string; tenantId: string; organizationId: string }) => Promise<unknown> },
    ]
    expect(payload).toBe(event)
    expect(container).toBe(ctx)
    await expect(deps.findProposalRun(scope)).resolves.toEqual(expectedRun)
  })
})

describe('findDisposedProposalRun', () => {
  test('scopes both lookups to tenant, organization and live rows', async () => {
    const findOne = makeFindOne({ proposal: proposalRow, run: runRow })
    const em = { findOne } as unknown as Parameters<typeof findDisposedProposalRun>[0]
    const run = await findDisposedProposalRun(em, scope)
    expect(run).toEqual(expectedRun)
    expect(findOne).toHaveBeenNthCalledWith(
      1,
      AgentProposal,
      { id: PROPOSAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { fields: ['id', 'runId', 'agentId'] },
    )
    expect(findOne).toHaveBeenNthCalledWith(
      2,
      AgentRun,
      { id: RUN_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { fields: ['id', 'status', 'createdAt', 'completedAt'] },
    )
  })

  test('reports a run without a completion time as runCompletedAt null, with its status', async () => {
    const em = {
      findOne: makeFindOne({ proposal: proposalRow, run: { ...runRow, status: 'running', completedAt: null } }),
    } as unknown as Parameters<typeof findDisposedProposalRun>[0]
    expect(await findDisposedProposalRun(em, scope)).toEqual({ ...expectedRun, runStatus: 'running', runCompletedAt: null })
  })

  test('returns null when the proposal or its run is not in scope', async () => {
    const noProposal = { findOne: makeFindOne({ proposal: null, run: runRow }) } as unknown as Parameters<typeof findDisposedProposalRun>[0]
    expect(await findDisposedProposalRun(noProposal, scope)).toBeNull()
    const noRun = { findOne: makeFindOne({ proposal: proposalRow, run: null }) } as unknown as Parameters<typeof findDisposedProposalRun>[0]
    expect(await findDisposedProposalRun(noRun, scope)).toBeNull()
  })
})
