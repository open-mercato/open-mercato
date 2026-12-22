/** @jest-environment node */

import { POST } from '@open-mercato/inbox-ops/modules/inbox_ops/api/emails/[id]/reprocess/route'
import { InboxDiscrepancy, InboxEmail, InboxProposal, InboxProposalAction } from '@open-mercato/inbox-ops/modules/inbox_ops/data/entities'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const mockGetAuth = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

const mockEm = {
  fork: jest.fn(),
  flush: jest.fn(),
  begin: jest.fn(),
  commit: jest.fn(),
  rollback: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/eventBus', () => ({
  resolveOptionalEventBus: jest.fn(() => null),
}))

const mockEmitInboxOpsEvent = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/events', () => ({
  emitInboxOpsEvent: (...args: unknown[]) => mockEmitInboxOpsEvent(...args),
}))

function makeRequest() {
  return new Request('http://localhost/api/inbox_ops/emails/0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e/reprocess', {
    method: 'POST',
  })
}

describe('POST /api/inbox_ops/emails/[id]/reprocess', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.flush.mockResolvedValue(undefined)
    mockEm.begin.mockResolvedValue(undefined)
    mockEm.commit.mockResolvedValue(undefined)
    mockEm.rollback.mockResolvedValue(undefined)
    mockEmitInboxOpsEvent.mockResolvedValue(undefined)
    mockGetAuth.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockContainer.resolve.mockImplementation((token: string) => {
      if (token === 'em') return mockEm
      return null
    })
  })

  it('returns 409 when an active proposal has a recorded ERP result', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: 'email-1', status: 'needs_review' })
    mockFindWithDecryption
      .mockResolvedValueOnce([{ id: 'proposal-1' }])
      .mockResolvedValueOnce([{ status: 'pending', createdEntityId: 'order-1' }])
    expect((await POST(makeRequest())).status).toBe(409)
    expect(mockEmitInboxOpsEvent).not.toHaveBeenCalled()
  })

  it.each(['processing', 'accepted', 'executed', 'failed'])('blocks retirement for an action with status %s', async (status) => {
    const email = {
      id: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e',
      status: 'failed',
      processingError: 'previous error',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      forwardedByAddress: 'ops@example.com',
      subject: 'Order request',
    } as unknown as InboxEmail

    const proposal = {
      id: 'proposal-1',
      inboxEmailId: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e',
      status: 'pending',
      isActive: true,
      metadata: null,
    } as unknown as InboxProposal

    const startedAction = {
      id: 'action-1',
      proposalId: 'proposal-1',
      status,
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption.mockResolvedValueOnce(email)
    mockFindWithDecryption
      .mockResolvedValueOnce([proposal])
      .mockResolvedValueOnce([startedAction])

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.error).toContain('Cannot reprocess')
    expect(email.status).toBe('failed')
    expect(email.processingError).toBe('previous error')
    expect(mockEmitInboxOpsEvent).not.toHaveBeenCalled()
  })

  it('retries a failed dispatch without a second retirement', async () => {
    const email = { id: 'email-1', tenantId: 'tenant-1', organizationId: 'org-1', status: 'failed' }
    mockFindOneWithDecryption.mockResolvedValue(email)
    mockFindWithDecryption.mockResolvedValue([])
    mockEmitInboxOpsEvent.mockRejectedValueOnce(new Error('queue unavailable'))
    expect((await POST(makeRequest())).status).toBe(503)
    expect(email.status).toBe('received')
    expect((await POST(makeRequest())).status).toBe(200)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockEmitInboxOpsEvent.mock.calls.map(([event]) => event)).toEqual([
      'inbox_ops.email.received', 'inbox_ops.email.received', 'inbox_ops.email.reprocessed',
    ])
  })

  it('supersedes active proposals and requeues email for processing', async () => {
    const email = {
      id: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e',
      status: 'failed',
      processingError: 'previous error',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      forwardedByAddress: 'ops@example.com',
      subject: 'Order request',
    } as unknown as InboxEmail

    const proposal = {
      id: 'proposal-1',
      inboxEmailId: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e',
      status: 'pending',
      isActive: true,
      metadata: {},
      reviewedAt: null,
      reviewedByUserId: null,
    } as unknown as InboxProposal

    const pendingAction = {
      id: 'action-1',
      proposalId: 'proposal-1',
      status: 'pending',
      executionError: null,
      executedAt: null,
      executedByUserId: null,
    } as unknown as InboxProposalAction

    const discrepancy = {
      id: 'disc-1',
      proposalId: 'proposal-1',
      resolved: false,
    } as unknown as InboxDiscrepancy

    mockFindOneWithDecryption.mockResolvedValueOnce(email)
    mockFindWithDecryption
      .mockResolvedValueOnce([proposal])
      .mockResolvedValueOnce([pendingAction])
      .mockResolvedValueOnce([discrepancy])

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({
      ok: true,
      retiredProposalCount: 1,
      retiredActionCount: 1,
    })

    expect(proposal.isActive).toBe(false)
    expect(proposal.status).toBe('rejected')
    expect(proposal.reviewedByUserId).toBe('user-1')
    expect(proposal.reviewedAt).toBeInstanceOf(Date)
    expect((proposal.metadata as Record<string, unknown>).supersededReason).toBe('email_reprocessed')

    expect(pendingAction.status).toBe('rejected')
    expect(discrepancy.resolved).toBe(true)

    expect(email.status).toBe('received')
    expect(email.processingError).toBeNull()

    expect(mockEmitInboxOpsEvent).toHaveBeenNthCalledWith(
      2,
      'inbox_ops.email.reprocessed',
      expect.objectContaining({ emailId: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e' }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(mockEmitInboxOpsEvent).toHaveBeenNthCalledWith(
      1,
      'inbox_ops.email.received',
      expect.objectContaining({ emailId: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e' }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )

    expect(mockEm.begin).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).toHaveBeenCalledTimes(1)
    expect(mockEm.rollback).not.toHaveBeenCalled()
    expect(mockEm.begin.mock.invocationCallOrder[0]).toBeLessThan(
      mockEm.commit.mock.invocationCallOrder[0],
    )
  })

  it('rolls back and emits no events when the atomic flush fails', async () => {
    const email = {
      id: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e',
      status: 'failed',
      processingError: 'previous error',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      forwardedByAddress: 'ops@example.com',
      subject: 'Order request',
    } as unknown as InboxEmail

    const proposal = {
      id: 'proposal-1',
      inboxEmailId: '0b5f2c1e-3d4a-4b6c-8d7e-9f0a1b2c3d4e',
      status: 'pending',
      isActive: true,
      metadata: {},
      reviewedAt: null,
      reviewedByUserId: null,
    } as unknown as InboxProposal

    const pendingAction = {
      id: 'action-1',
      proposalId: 'proposal-1',
      status: 'pending',
      executionError: null,
      executedAt: null,
      executedByUserId: null,
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption.mockResolvedValueOnce(email)
    mockFindWithDecryption
      .mockResolvedValueOnce([proposal])
      .mockResolvedValueOnce([pendingAction])
      .mockResolvedValueOnce([])
    mockEm.flush.mockRejectedValueOnce(new Error('[internal] flush failed'))

    const response = await POST(makeRequest())

    expect(response.status).toBe(500)
    expect(mockEm.begin).toHaveBeenCalledTimes(1)
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(mockEmitInboxOpsEvent).not.toHaveBeenCalled()
  })
})
