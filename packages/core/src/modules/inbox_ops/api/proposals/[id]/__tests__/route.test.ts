/** @jest-environment node */

import { GET } from '@open-mercato/core/modules/inbox_ops/api/proposals/[id]/route'
import { InboxProposal } from '@open-mercato/core/modules/inbox_ops/data/entities'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const authResult = {
  sub: 'user-1',
  tenantId: 'tenant-1',
  orgId: 'org-1',
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authResult),
}))

const mockEm = { fork: jest.fn() }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

function makeRequest(proposalId = '11111111-1111-4111-8111-111111111111') {
  return new Request(`http://localhost/api/inbox_ops/proposals/${proposalId}`, { method: 'GET' })
}

describe('GET /api/inbox_ops/proposals/[id]', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockFindWithDecryption.mockResolvedValue([])
  })

  it('returns proposal detail with actions, discrepancies, and email', async () => {
    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      inboxEmailId: 'email-1',
      summary: 'Order for widgets',
      status: 'pending',
      isActive: true,
    }
    const actions = [{ id: '22222222-2222-4222-8222-222222222222', actionType: 'create_order' }]
    const discrepancies = [{ id: 'disc-1', type: 'price_mismatch' }]
    const email = { id: 'email-1', subject: 'Order request' }

    mockFindOneWithDecryption.mockResolvedValueOnce(proposal)
    mockFindWithDecryption
      .mockResolvedValueOnce(actions)
      .mockResolvedValueOnce(discrepancies)
    mockFindOneWithDecryption.mockResolvedValueOnce(email)

    const response = await GET(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.proposal.id).toBe('11111111-1111-4111-8111-111111111111')
    expect(payload.proposal.actions).toHaveLength(1)
    expect(payload.actions).toHaveLength(1)
    expect(payload.discrepancies).toHaveLength(1)
    expect(payload.email.subject).toBe('Order request')
  })

<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/__tests__/route.test.ts
=======
  it('strips the internal attachment-ingest columns from the email and keeps attachmentsStatus', async () => {
    const proposal = { id: '11111111-1111-4111-8111-111111111111', inboxEmailId: 'email-1', summary: 'Offer', status: 'pending', isActive: true }
    const email = {
      id: 'email-1',
      subject: 'Offer',
      attachmentIds: ['attachment-1'],
      attachmentsStatus: 'completed',
      attachmentsClaimToken: '99999999-9999-4999-8999-999999999999',
      attachmentsClaimedAt: new Date('2026-11-08T10:01:00.000Z'),
      attachmentsFirstFailureAt: new Date('2026-11-08T10:02:00.000Z'),
      attachmentsReleaseRequestedAt: null,
      attachmentsReleasedAt: null,
      attachmentsIngestGeneration: 2,
      attachmentsCurrentGeneration: 2,
      attachmentsNextRunAt: new Date('2026-11-08T10:00:00.000Z'),
    }
    mockFindOneWithDecryption.mockResolvedValueOnce(proposal)
    mockFindOneWithDecryption.mockResolvedValueOnce(email)

    const response = await GET(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.email).toEqual({
      id: 'email-1',
      subject: 'Offer',
      attachmentIds: ['attachment-1'],
      attachmentsStatus: 'completed',
    })
  })

  it('returns each action with its sourceRefs', async () => {
    const sourceRefs = [
      { kind: 'attachment', attachmentId: '11111111-1111-4111-8111-111111111111', fileName: 'order.pdf', snippet: '20 x Widget' },
      { kind: 'email_body', snippet: 'see attached' },
    ]
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', inboxEmailId: 'email-1', isActive: true })
    mockFindWithDecryption
      .mockResolvedValueOnce([
        { id: '22222222-2222-4222-8222-222222222222', actionType: 'create_order', sourceRefs },
        { id: 'action-2', actionType: 'create_contact', sourceRefs: null },
      ])
      .mockResolvedValueOnce([])
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await GET(makeRequest())
    const payload = await response.json()

    expect(payload.proposal.actions[0].sourceRefs).toEqual(sourceRefs)
    expect(payload.actions[0].sourceRefs).toEqual(sourceRefs)
    expect(payload.actions[1].sourceRefs).toBeNull()
  })

  it('returns a null email when the source email is gone', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', inboxEmailId: 'email-1', isActive: true })
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await GET(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.email).toBeNull()
  })

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/__tests__/route.test.ts
  it('returns 404 when proposal not found', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await GET(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(404)
    expect(payload.error).toContain('not found')
  })

  it('filters by isActive: true', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    await GET(makeRequest())

    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposal,
      expect.objectContaining({
        isActive: true,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        deletedAt: null,
      }),
      undefined,
      expect.any(Object),
    )
  })

  it('returns 401 when not authenticated', async () => {
    const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
      getAuthFromRequest: jest.Mock
    }
    getAuthFromRequest.mockResolvedValueOnce(null)

    const response = await GET(makeRequest())
    expect(response.status).toBe(401)
  })

  it('returns 400 when proposal ID is missing from path', async () => {
    const response = await GET(
      new Request('http://localhost/api/inbox_ops/proposals/', { method: 'GET' }),
    )
    const payload = await response.json()

    expect(response.status).toBe(400)
    expect(payload.error).toContain('Missing proposal ID')
  })
})
