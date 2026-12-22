/** @jest-environment node */

import type { NextRequest } from 'next/server'

const mockFindOne = jest.fn()
const mockBuildFormsRouteContext = jest.fn()

jest.mock('../../../helpers', () => ({
  buildFormsRouteContext: (...args: unknown[]) => mockBuildFormsRouteContext(...args),
  handleRouteError: jest.fn((_scope: string, error: unknown) => {
    throw error
  }),
  jsonError: jest.fn((status: number, error: string) => new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json' },
  })),
}))

describe('POST /api/forms/[id]/theme-logo structural tenant scope (#2825)', () => {
  const formId = '550e8400-e29b-41d4-a716-446655440000'
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const orgId = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    mockFindOne.mockReset()
    mockBuildFormsRouteContext.mockReset()
  })

  it('denies non-super-admin principals with null tenantId before querying Form', async () => {
    mockBuildFormsRouteContext.mockResolvedValueOnce({
      ctx: {
        container: { resolve: jest.fn(() => ({ findOne: mockFindOne })) },
        auth: { sub: 'api-key-1', tenantId: null, orgId: null, isSuperAdmin: false },
      },
      organizationId: null,
      tenantId: null,
      translate: (_k: string, f?: string) => f ?? _k,
    })

    const { POST } = await import('../route')
    const req = new Request(`http://localhost/api/forms/${formId}/theme-logo`, { method: 'POST' }) as NextRequest
    const response = await POST(req, { params: { id: formId } })

    expect(response.status).toBe(404)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('injects caller tenantId into the Form WHERE clause for tenant-bound callers', async () => {
    mockBuildFormsRouteContext.mockResolvedValueOnce({
      ctx: {
        container: { resolve: jest.fn(() => ({ findOne: mockFindOne })) },
        auth: { sub: 'user-1', tenantId, orgId, isSuperAdmin: false },
      },
      organizationId: orgId,
      tenantId,
      translate: (_k: string, f?: string) => f ?? _k,
    })
    mockFindOne.mockResolvedValueOnce(null)

    const { POST } = await import('../route')
    const req = new Request(`http://localhost/api/forms/${formId}/theme-logo`, { method: 'POST' }) as NextRequest
    const response = await POST(req, { params: { id: formId } })

    expect(response.status).toBe(404)
    expect(mockFindOne).toHaveBeenCalledTimes(1)
    expect(mockFindOne.mock.calls[0][1]).toEqual({
      id: formId,
      organizationId: orgId,
      tenantId,
    })
  })
})
