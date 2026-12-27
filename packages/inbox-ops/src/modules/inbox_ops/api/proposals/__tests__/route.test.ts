/** @jest-environment node */

import { GET } from '@open-mercato/inbox-ops/modules/inbox_ops/api/proposals/route'
import { InboxProposal, InboxEmail, InboxProposalAction, InboxDiscrepancy } from '@open-mercato/inbox-ops/modules/inbox_ops/data/entities'

const mockFindAndCountWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCountWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/db/escapeLikePattern', () => ({
  escapeLikePattern: (value: string) => value.replace(/\\/g, '\\\\').replace(/[%_]/g, '\\$&'),
}))

const mockFindEntityIdsBySearchTokens = jest.fn(async () => ({ matched: false, reason: 'no-tokens' as const }))

jest.mock('@open-mercato/shared/lib/search/tokenLookup', () => ({
  findEntityIdsBySearchTokens: (...args: unknown[]) => mockFindEntityIdsBySearchTokens(...(args as [])),
}))

const authResult = {
  sub: 'user-1',
  tenantId: 'tenant-1',
  orgId: 'org-1',
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authResult),
}))

const mockEm = { fork: jest.fn(), getKysely: jest.fn(() => ({})) }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

function makeRequest(params?: Record<string, string>) {
  const url = new URL('http://localhost/api/inbox_ops/proposals')
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value)
    }
  }
  return new Request(url.toString(), { method: 'GET' })
}

describe('GET /api/inbox_ops/proposals', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockFindWithDecryption.mockResolvedValue([])
  })

  it('returns paginated proposal list', async () => {
    const proposals = [
      {
        id: 'proposal-1',
        inboxEmailId: 'email-1',
        summary: 'Order for widgets',
        status: 'pending',
        createdAt: new Date('2026-02-18'),
      },
    ]
    mockFindAndCountWithDecryption.mockResolvedValueOnce([proposals, 1])

    const email = {
      id: 'email-1',
      subject: 'Order request',
      forwardedByName: 'John Doe',
      receivedAt: new Date('2026-02-18'),
    }
    mockFindWithDecryption
      .mockResolvedValueOnce([email])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const response = await GET(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.items).toHaveLength(1)
    expect(payload.total).toBe(1)
    expect(payload.items[0].emailSubject).toBe('Order request')
    expect(payload.items[0].emailFrom).toBe('John Doe')
    expect(payload.items[0].actionCount).toBe(0)
  })

  it('filters by status when provided', async () => {
    mockFindAndCountWithDecryption.mockResolvedValueOnce([[], 0])

    await GET(makeRequest({ status: 'pending' }))

    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposal,
      expect.objectContaining({
        status: 'pending',
        isActive: true,
        deletedAt: null,
      }),
      expect.any(Object),
      expect.any(Object),
    )
  })

  it('validates category filters before querying the database', async () => {
    const response = await GET(makeRequest({ category: 'rfq,not-a-real-category' }))
    const payload = await response.json()

    expect(response.status).toBe(400)
    expect(payload.error).toContain('Invalid query parameters')
    expect(mockFindAndCountWithDecryption).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('escapes LIKE wildcards in search', async () => {
    mockFindAndCountWithDecryption.mockResolvedValueOnce([[], 0])

    await GET(makeRequest({ search: '100%_off' }))

    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposal,
      expect.objectContaining({
        $or: [{ summary: { $ilike: '%100\\%\\_off%' } }],
      }),
      expect.any(Object),
      expect.any(Object),
    )
  })

  it('unions the encrypted-summary token matches into the search predicate', async () => {
    mockFindAndCountWithDecryption.mockResolvedValueOnce([[], 0])
    mockFindEntityIdsBySearchTokens.mockResolvedValueOnce({
      matched: true,
      ids: ['proposal-7', 'proposal-9'],
    } as never)

    await GET(makeRequest({ search: 'widgets' }))

    expect(mockFindEntityIdsBySearchTokens).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'inbox_ops:inbox_proposal',
      query: 'widgets',
      fields: ['summary'],
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    }))
    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposal,
      expect.objectContaining({
        $or: [
          { summary: { $ilike: '%widgets%' } },
          { id: { $in: ['proposal-7', 'proposal-9'] } },
        ],
      }),
      expect.any(Object),
      expect.any(Object),
    )
  })

  it('keeps the plain ILIKE predicate when the token index has nothing to say', async () => {
    mockFindAndCountWithDecryption.mockResolvedValueOnce([[], 0])
    mockFindEntityIdsBySearchTokens.mockResolvedValueOnce({ matched: true, ids: [] } as never)

    await GET(makeRequest({ search: 'widgets' }))

    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposal,
      expect.objectContaining({ $or: [{ summary: { $ilike: '%widgets%' } }] }),
      expect.any(Object),
      expect.any(Object),
    )
  })

  it('passes pagination parameters', async () => {
    mockFindAndCountWithDecryption.mockResolvedValueOnce([[], 0])

    await GET(makeRequest({ page: '2', pageSize: '10' }))

    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposal,
      expect.any(Object),
      expect.objectContaining({
        limit: 10,
        offset: 10,
      }),
      expect.any(Object),
    )
  })

  it('orders by createdAt with an id tiebreaker so tied rows page deterministically', async () => {
    mockFindAndCountWithDecryption.mockResolvedValueOnce([[], 0])

    await GET(makeRequest({ page: '2', pageSize: '10' }))

    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposal,
      expect.any(Object),
      expect.objectContaining({
        orderBy: { createdAt: 'DESC', id: 'DESC' },
      }),
      expect.any(Object),
    )
    const options = mockFindAndCountWithDecryption.mock.lastCall?.[3] as { orderBy?: Record<string, string> } | undefined
    expect(Object.keys(options?.orderBy ?? {})).toEqual(['createdAt', 'id'])
  })

  it('includes tenant scope in sub-queries', async () => {
    const proposals = [{ id: 'proposal-1', inboxEmailId: 'email-1', summary: 'Test', status: 'pending', createdAt: new Date() }]
    mockFindAndCountWithDecryption.mockResolvedValueOnce([proposals, 1])
    mockFindWithDecryption
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    await GET(makeRequest())

    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxProposalAction,
      expect.objectContaining({
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        deletedAt: null,
      }),
      expect.any(Object),
      expect.any(Object),
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEm,
      InboxDiscrepancy,
      expect.objectContaining({
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      }),
      expect.any(Object),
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
})
