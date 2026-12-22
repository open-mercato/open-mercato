/** @jest-environment node */

import type { NextRequest } from 'next/server'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveOrganizationScopeFilter = jest.fn()
const mockFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return { findOne: mockFindOne }
      throw new Error(`Unexpected token: ${token}`)
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveOrganizationScopeFilter: (...args: unknown[]) => mockResolveOrganizationScopeFilter(...args),
  resolveSingleOrganizationIdOrDeny: jest.fn(),
}))

describe('GET /api/workflows/definitions/[id] structural tenant scope (#2825)', () => {
  const defId = '550e8400-e29b-41d4-a716-446655440000'
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const orgId = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockResolveOrganizationScopeFilter.mockReset()
    mockFindOne.mockReset()
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ tenantId, filterIds: [orgId] })
    mockResolveOrganizationScopeFilter.mockReturnValue({ where: { organizationId: { $in: [orgId] } } })
  })

  it('denies non-super-admin principals with null tenantId before querying WorkflowDefinition', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'api-key-1',
      tenantId: null,
      orgId: null,
      isSuperAdmin: false,
    })

    const { GET } = await import('../route')
    const req = new Request(`http://localhost/api/workflows/definitions/${defId}`) as NextRequest
    const response = await GET(req, { params: Promise.resolve({ id: defId }) })

    expect(response.status).toBe(404)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('injects caller tenantId into WorkflowDefinition WHERE clause for tenant-bound reads', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId,
      orgId,
      isSuperAdmin: false,
    })
    mockFindOne.mockResolvedValueOnce(null)

    const { GET } = await import('../route')
    const req = new Request(`http://localhost/api/workflows/definitions/${defId}`) as NextRequest
    const response = await GET(req, { params: Promise.resolve({ id: defId }) })

    expect(response.status).toBe(404)
    expect(mockFindOne).toHaveBeenCalledTimes(1)
    expect(mockFindOne.mock.calls[0][1]).toEqual({
      id: defId,
      organizationId: { $in: [orgId] },
      deletedAt: null,
      tenantId,
    })
  })
})
