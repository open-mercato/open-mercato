/**
 * Correlation-key signal route (#7185).
 *
 * The fan-out used to answer with a bare success count, so a caller could not
 * tell which instances it failed to advance. The response now carries every
 * per-instance failure next to the count, and the count keeps its meaning.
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

jest.mock('../../lib/signal-handler', () => ({
  ...jest.requireActual('../../lib/signal-handler'),
  sendSignal: jest.fn(),
  sendSignalByCorrelationKeyWithResults: jest.fn(),
}))

import { POST as sendToInstance } from '../instances/[id]/signal/route'
import { POST as sendByCorrelationKey } from '../signals/route'
import { sendSignal, sendSignalByCorrelationKeyWithResults, SignalError } from '../../lib/signal-handler'
import { sendSignalByCorrelationResponseSchema } from '../openapi'

const mockSendWithResults = sendSignalByCorrelationKeyWithResults as jest.MockedFunction<
  typeof sendSignalByCorrelationKeyWithResults
>

const testTenantId = 'tenant-1'
const testOrgId = 'org-1'
const failedInstanceId = '22222222-2222-4222-8222-222222222222'

function makeRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/workflows/signals', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

describe('workflow signal routes', () => {
  const mockEm = {}
  let mockRbac: { userHasAllFeatures: jest.Mock }

  beforeEach(() => {
    jest.clearAllMocks()
    mockRbac = { userHasAllFeatures: jest.fn().mockResolvedValue(true) }

    const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? mockEm : name === 'rbacService' ? mockRbac : null),
    })

    const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
    getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: testTenantId, orgId: testOrgId })

    const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: testOrgId })
  })

  it('returns the per-instance failures next to the success count', async () => {
    mockSendWithResults.mockResolvedValueOnce({
      count: 2,
      failures: [{ instanceId: failedInstanceId, code: 'WORKFLOW_NOT_PAUSED', message: 'Workflow is not paused' }],
    })

    const response = await sendByCorrelationKey(
      makeRequest({ correlationKey: 'batch-1', signalName: 'approval_granted', payload: { approved: true } }),
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({
      success: true,
      message: 'Signal sent to 2 workflow(s)',
      count: 2,
      failures: [{ instanceId: failedInstanceId, code: 'WORKFLOW_NOT_PAUSED', message: 'Workflow is not paused' }],
    })
    expect(sendSignalByCorrelationResponseSchema.safeParse(body).success).toBe(true)
    expect(mockSendWithResults).toHaveBeenCalledWith(mockEm, expect.anything(), {
      correlationKey: 'batch-1',
      signalName: 'approval_granted',
      payload: { approved: true },
      userId: 'user-1',
      tenantId: testTenantId,
      organizationId: testOrgId,
    })
  })

  it('returns an empty failure list when every instance advanced', async () => {
    mockSendWithResults.mockResolvedValueOnce({ count: 1, failures: [] })

    const response = await sendByCorrelationKey(
      makeRequest({ correlationKey: 'batch-2', signalName: 'approval_granted' }),
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.count).toBe(1)
    expect(body.failures).toEqual([])
  })

  it('refuses a caller without the signal feature before fanning out', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

    const response = await sendByCorrelationKey(
      makeRequest({ correlationKey: 'batch-3', signalName: 'approval_granted' }),
    )

    expect(response.status).toBe(403)
    expect(mockSendWithResults).not.toHaveBeenCalled()
  })
<<<<<<< HEAD
=======

  it.each([
    {
      failure: null,
      responseBody: { error: 'Internal server error' },
    },
    {
      failure: { message: 'Synthetic exception', details: 'Synthetic detail' },
      responseBody: { error: 'Internal server error', details: 'Internal server error' },
    },
    {
      failure: new SignalError('Transition failed after signal', 'TRANSITION_FAILED', { error: 'Synthetic detail' }),
      responseBody: { error: 'Transition failed after signal' },
    },
  ])('preserves the instance signal failure status and safe envelope (%#)', async ({ failure, responseBody }) => {
    jest.mocked(sendSignal).mockRejectedValueOnce(failure)
    const request = makeRequest({ signalName: 'approval_granted' })
    request.headers.set('x-request-id', 'instance-signal')

    const response = await sendToInstance(request, { params: Promise.resolve({ id: failedInstanceId }) })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ ...responseBody, requestId: 'instance-signal' })
  })

  it('refuses an engine-internal signal name with 400 before fanning out (#10609)', async () => {
    const response = await sendByCorrelationKey(
      makeRequest({
        correlationKey: 'batch-4',
        signalName: 'agent_orchestrator.proposal.ready',
        payload: { disposition: 'approved' },
      }),
    )
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.code).toBe('RESERVED_SIGNAL_NAME')
    expect(typeof body.error).toBe('string')
    expect(mockSendWithResults).not.toHaveBeenCalled()
  })

  it('refuses a payload carrying reserved context keys with 400 and names them (#10609)', async () => {
    const response = await sendByCorrelationKey(
      makeRequest({
        correlationKey: 'batch-5',
        signalName: 'approval_granted',
        payload: { approved: true, __agentOutcome: { outcome: 'approved' }, _pendingAsyncActivities: [] },
      }),
    )
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body).toMatchObject({
      code: 'RESERVED_SIGNAL_PAYLOAD_KEY',
      reservedKeys: ['__agentOutcome', '_pendingAsyncActivities'],
    })
    expect(mockSendWithResults).not.toHaveBeenCalled()
  })
>>>>>>> 4f949c555d (fix(api): sanitize unexpected server errors (#11206) (#11242))
})
