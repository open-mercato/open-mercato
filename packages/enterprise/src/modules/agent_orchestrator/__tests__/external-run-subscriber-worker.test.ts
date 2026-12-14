/** @jest-environment node */
const sweepExpired = jest.fn(async () => ({ scanned: 1, expired: 0, interrupted: 0, startInterrupted: 0, redelivered: 1, failed: 0 }))
const cancelForWorkflowInstance = jest.fn(async () => 1)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => (name === 'agentExternalRunService' ? { sweepExpired } : undefined),
  })),
}))

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_EXTERNAL_RUN_EXPIRY_QUEUE: 'agent-external-run-expiry',
}))

import handleCancelled, { metadata as cancelledMetadata } from '../subscribers/external-run-workflow-cancelled'
import handleExpiry, { metadata as expiryMetadata } from '../workers/external-run-expiry'

const ctx = {
  resolve: <T,>(name: string): T => (name === 'agentExternalRunService' ? ({ cancelForWorkflowInstance } as T) : (undefined as T)),
}

beforeEach(() => jest.clearAllMocks())

describe('external-run-workflow-cancelled subscriber', () => {
  it('listens to workflows.instance.cancelled and cancels the instance runs in its scope', async () => {
    expect(cancelledMetadata.event).toBe('workflows.instance.cancelled')
    await handleCancelled({ id: 'wf-1', tenantId: 'tenant-1', organizationId: 'org-1' }, ctx)
    expect(cancelForWorkflowInstance).toHaveBeenCalledWith({ tenantId: 'tenant-1', organizationId: 'org-1', workflowInstanceId: 'wf-1' })
  })

  it('ignores a payload without scope', async () => {
    await handleCancelled({ id: 'wf-1' }, ctx)
    expect(cancelForWorkflowInstance).not.toHaveBeenCalled()
  })
})

describe('agent-external-run-expiry worker', () => {
  it('runs the expiry sweep on its queue', async () => {
    expect(expiryMetadata.queue).toBe('agent-external-run-expiry')
    await handleExpiry({ id: 'job-1', payload: {}, createdAt: new Date().toISOString() } as never, {} as never)
    expect(sweepExpired).toHaveBeenCalledTimes(1)
  })
})
