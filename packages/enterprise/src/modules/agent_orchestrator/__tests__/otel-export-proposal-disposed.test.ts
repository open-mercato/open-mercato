import { beforeEach, describe, expect, jest, test } from '@jest/globals'

const enqueueForDisposedProposal = jest.fn<(...args: unknown[]) => Promise<boolean>>()

jest.mock('../lib/trace/otel/exportJob', () => ({
  enqueueOtelExportForDisposedProposal: (...args: unknown[]) => enqueueForDisposedProposal(...args),
}))

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_OTEL_EXPORT_QUEUE: 'agent-orchestrator-otel-export',
  getAgentOrchestratorQueue: () => ({ enqueue: jest.fn() }),
}))

jest.mock('../data/entities', () => ({ AgentProposal: class AgentProposal {} }))

import handler, { metadata } from '../subscribers/otel-export-proposal-disposed'
import { findDisposedProposalRun } from '../lib/trace/otel/disposedProposalExport'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const PROPOSAL_ID = '44444444-4444-4444-8444-444444444444'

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
    const findOne = jest.fn(async (..._args: unknown[]) => ({ id: PROPOSAL_ID, runId: RUN_ID, agentId: 'sales.quote_drafter' }))
    const em = { fork: () => em, findOne }
    const ctx = { resolve: <T = unknown>(_name: string) => em as unknown as T }
    const event = { proposalId: PROPOSAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID }
    await handler(event, ctx)
    expect(enqueueForDisposedProposal).toHaveBeenCalledTimes(1)
    const [payload, container, deps] = enqueueForDisposedProposal.mock.calls[0] as [
      unknown,
      unknown,
      { findProposalRun: (scope: { proposalId: string; tenantId: string; organizationId: string }) => Promise<unknown> },
    ]
    expect(payload).toBe(event)
    expect(container).toBe(ctx)
    await expect(deps.findProposalRun({ proposalId: PROPOSAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID })).resolves.toEqual({
      runId: RUN_ID,
      agentId: 'sales.quote_drafter',
    })
  })
})

describe('findDisposedProposalRun', () => {
  test('scopes the lookup to tenant, organization and live proposals', async () => {
    const findOne = jest.fn(async (..._args: unknown[]) => ({ id: PROPOSAL_ID, runId: RUN_ID, agentId: 'sales.quote_drafter' }))
    const em = { findOne } as unknown as Parameters<typeof findDisposedProposalRun>[0]
    const run = await findDisposedProposalRun(em, { proposalId: PROPOSAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(run).toEqual({ runId: RUN_ID, agentId: 'sales.quote_drafter' })
    expect(findOne).toHaveBeenCalledWith(
      expect.anything(),
      { id: PROPOSAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { fields: ['id', 'runId', 'agentId'] },
    )
  })

  test('returns null when the proposal is not in scope', async () => {
    const findOne = jest.fn(async (..._args: unknown[]) => null)
    const em = { findOne } as unknown as Parameters<typeof findDisposedProposalRun>[0]
    expect(await findDisposedProposalRun(em, { proposalId: PROPOSAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID })).toBeNull()
  })
})
