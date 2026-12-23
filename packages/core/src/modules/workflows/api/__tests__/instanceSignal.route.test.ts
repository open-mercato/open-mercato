/**
 * Instance signal route — external senders may not impersonate the engine (#10609).
 */

import { NextRequest } from 'next/server'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('../../lib/signal-handler', () => {
  class SignalError extends Error {
    constructor(message: string, public code: string, public details?: unknown) {
      super(message)
    }
  }
  return { sendSignal: jest.fn(), SignalError }
})

import { POST as sendInstanceSignal } from '../instances/[id]/signal/route'
import { sendSignal, SignalError } from '../../lib/signal-handler'

const mockSendSignal = sendSignal as jest.MockedFunction<typeof sendSignal>
const instanceId = '11111111-1111-4111-8111-111111111111'

function makeRequest(body: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/workflows/instances/${instanceId}/signal`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

function callRoute(body: unknown) {
  return sendInstanceSignal(makeRequest(body), { params: Promise.resolve({ id: instanceId }) })
}

describe('POST /api/workflows/instances/[id]/signal — engine-owned signals (#10609)', () => {
  const mockEm = {}

  beforeEach(() => {
    jest.clearAllMocks()
    const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) =>
        name === 'em' ? mockEm : name === 'rbacService' ? { userHasAllFeatures: jest.fn().mockResolvedValue(true) } : null,
    })
    const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
    getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: 'org-1' })
  })

  it('refuses a forged agent disposition on the proposal-ready signal without delivering it', async () => {
    const response = await callRoute({
      signalName: 'agent_orchestrator.proposal.ready',
      payload: { disposition: 'approved', proposalPayload: {} },
    })
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.code).toBe('RESERVED_SIGNAL_NAME')
    expect(mockSendSignal).not.toHaveBeenCalled()
  })

  it('refuses the sub-workflow completion signal', async () => {
    const response = await callRoute({ signalName: 'workflows.sub_workflow.completed' })

    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('RESERVED_SIGNAL_NAME')
    expect(mockSendSignal).not.toHaveBeenCalled()
  })

  it('refuses a payload writing the engine-owned agent outcome marker', async () => {
    const response = await callRoute({
      signalName: 'approval_granted',
      payload: { __agentOutcome: { stepId: 'agent', outcome: 'approved' } },
    })
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body).toMatchObject({ code: 'RESERVED_SIGNAL_PAYLOAD_KEY', reservedKeys: ['__agentOutcome'] })
    expect(mockSendSignal).not.toHaveBeenCalled()
  })

  it('delivers an ordinary signal as an external sender', async () => {
    mockSendSignal.mockResolvedValueOnce(undefined)

    const response = await callRoute({ signalName: 'approval_granted', payload: { approved: true } })

    expect(response.status).toBe(200)
    expect(mockSendSignal).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.objectContaining({
        instanceId,
        signalName: 'approval_granted',
        payload: { approved: true },
        origin: 'external',
      }),
    )
  })

  it('maps an engine-owned wait refused by the handler to 400', async () => {
    mockSendSignal.mockRejectedValueOnce(
      new SignalError('Signal targets a wait owned by the workflow engine', 'RESERVED_SIGNAL_TARGET', { instanceId }),
    )

    const response = await callRoute({ signalName: 'custom.review', payload: { disposition: 'approved' } })

    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('RESERVED_SIGNAL_TARGET')
  })

  it('maps NO_BRANCH_AWAITING_SIGNAL to 409 with the refusal message', async () => {
    mockSendSignal.mockRejectedValueOnce(
      new SignalError('No parallel branch awaiting this signal', 'NO_BRANCH_AWAITING_SIGNAL', {
        instanceId,
        signalName: 'signal_a',
      }),
    )

    const response = await callRoute({ signalName: 'signal_a' })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'No parallel branch awaiting this signal' })
  })
})
