import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'

const emitAgentOrchestratorEvent = jest.fn(async () => {})
const sendSignal = jest.fn(async () => {})

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => emitAgentOrchestratorEvent(...args),
}))

jest.mock('@open-mercato/core/modules/workflows/lib/signal-handler', () => ({
  sendSignal: (...args: unknown[]) => sendSignal(...args),
}))

import { resumeWorkflowForProposal } from '../lib/disposition/resume'

const BASE_INPUT = {
  proposalId: '66666666-6666-4666-8666-666666666666',
  workflowInstanceId: '99999999-9999-4999-8999-999999999999',
  stepId: 'wait_human',
  proposalPayload: { action: 'refund' },
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  userId: '33333333-3333-4333-8333-333333333333',
}

describe('resumeWorkflowForProposal (G45-signal)', () => {
  const container = {} as AwilixContainer
  const em = {} as EntityManager

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('includes reason in the workflow signal payload when present and omits it from the broadcast event', async () => {
    await resumeWorkflowForProposal(container, em, {
      ...BASE_INPUT,
      disposition: 'rejected',
      reason: 'Customer already received store credit',
    })

    expect(sendSignal).toHaveBeenCalledTimes(1)
    expect(sendSignal).toHaveBeenCalledWith(em, container, {
      instanceId: BASE_INPUT.workflowInstanceId,
      signalName: 'agent_orchestrator.proposal.ready',
      payload: {
        proposalId: BASE_INPUT.proposalId,
        stepId: BASE_INPUT.stepId,
        disposition: 'rejected',
        proposalPayload: BASE_INPUT.proposalPayload,
        reason: 'Customer already received store credit',
      },
      userId: BASE_INPUT.userId,
      tenantId: BASE_INPUT.tenantId,
      organizationId: BASE_INPUT.organizationId,
    })

    // SSE broadcast event must stay IDs-only and never carry free-text operator reason.
    expect(emitAgentOrchestratorEvent).toHaveBeenCalledTimes(1)
    const [, eventPayload] = emitAgentOrchestratorEvent.mock.calls[0] as [string, Record<string, unknown>]
    expect(eventPayload).not.toHaveProperty('reason')
  })

  it('omits reason from the workflow signal payload when null or undefined so existing context.reason is preserved', async () => {
    await resumeWorkflowForProposal(container, em, {
      ...BASE_INPUT,
      disposition: 'approved',
      reason: null,
    })

    expect(sendSignal).toHaveBeenCalledTimes(1)
    const [, , signalArgs] = sendSignal.mock.calls[0] as [
      unknown,
      unknown,
      { payload: Record<string, unknown> },
    ]
    expect(signalArgs.payload).toEqual({
      proposalId: BASE_INPUT.proposalId,
      stepId: BASE_INPUT.stepId,
      disposition: 'approved',
      proposalPayload: BASE_INPUT.proposalPayload,
    })
    expect('reason' in signalArgs.payload).toBe(false)
  })
})
