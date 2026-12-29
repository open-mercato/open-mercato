const mockFind = jest.fn()
const mockFindOne = jest.fn()
const mockRequireScopedClaim = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({}) }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: 'tenant', orgId: 'organization' }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: 'organization', filterIds: ['organization'] }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: () => 'organization',
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))
jest.mock('../commands/shared', () => ({
  WARRANTY_CLAIM_RESOURCE_KIND: 'warranty_claims.claim',
  requireScopedClaim: (...args: unknown[]) => mockRequireScopedClaim(...args),
}))

import { GET } from '../api/events/route'
import { WarrantyClaimEvent } from '../data/entities'

const id = '11111111-1111-4111-8111-111111111111'
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const createdAt = new Date('2026-07-01T00:00:00.000Z')
const event = { id, createdAt, claim: id, visibility: 'internal', kind: 'comment', body: 'Staff note' }
const request = (params = '') => new Request('http://localhost/api/warranty_claims/events?claimId=' + id + params)

describe('GET /api/warranty_claims/events endingTransitions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRequireScopedClaim.mockResolvedValue({ id, status: 'closed' })
    mockFind.mockResolvedValue([event])
  })

  it('includes endingTransitions on paged first requests for closed claims when older pages exist', async () => {
    mockFind.mockResolvedValueOnce([event, { ...event, id: '22222222-2222-4222-8222-222222222222' }])
    mockFindOne
      .mockResolvedValueOnce({ createdAt, payload: { from: 'in_review' } })
      .mockResolvedValueOnce({ createdAt, payload: { from: 'rejected' } })

    const response = await GET(request('&pageSize=1'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items).toHaveLength(1)
    expect(body.endingTransitions).toEqual([
      { kind: 'status_changed', payload: { from: 'in_review', to: 'rejected' }, createdAt: createdAt.toISOString() },
      { kind: 'status_changed', payload: { from: 'rejected', to: 'closed' }, createdAt: createdAt.toISOString() },
    ])
    expect(mockFindOne).toHaveBeenCalledWith(
      {},
      WarrantyClaimEvent,
      { ...scope, claim: id, kind: 'status_changed', payload: { to: 'closed' } },
      expect.objectContaining({ orderBy: { createdAt: 'DESC', id: 'DESC' } }),
      scope,
    )
  })

  it('omits endingTransitions when all events fit on the first page or when loading older cursor pages', async () => {
    const first = await GET(request('&pageSize=50'))
    expect((await first.json()).endingTransitions).toBeUndefined()
    expect(mockFindOne).not.toHaveBeenCalled()

    const older = await GET(request(`&pageSize=1&cursor=${encodeURIComponent(`${createdAt.toISOString()}~${id}`)}`))
    expect((await older.json()).endingTransitions).toBeUndefined()
    expect(mockFindOne).not.toHaveBeenCalled()
  })
})
