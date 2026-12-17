/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const LINK_ID = '123e4567-e89b-12d3-a456-426614174010'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174000'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const USER_ID = '123e4567-e89b-12d3-a456-426614174002'

const mockRequireAdminContext = jest.fn()
const mockUserHasCheckoutFeature = jest.fn()
const mockRunRouteMutationGuards = jest.fn()

jest.mock('../../../../helpers', () => {
  const actual = jest.requireActual('../../../../helpers')
  return {
    ...actual,
    requireAdminContext: (...args: unknown[]) => mockRequireAdminContext(...args),
    userHasCheckoutFeature: (...args: unknown[]) => mockUserHasCheckoutFeature(...args),
  }
})

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

import { POST, metadata, openApi } from '../route'

describe('POST /api/checkout/links/[id]/release-reservations (#10697)', () => {
  const mockCommandExecute = jest.fn()
  const mockRunAfterSuccess = jest.fn()
  const mockContainer = { resolve: jest.fn() }
  const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }

  beforeEach(() => {
    jest.clearAllMocks()
    mockRequireAdminContext.mockResolvedValue({
      auth,
      container: mockContainer,
      commandBus: { execute: mockCommandExecute },
    })
    mockUserHasCheckoutFeature.mockResolvedValue(true)
    mockRunAfterSuccess.mockResolvedValue(undefined)
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      runAfterSuccess: mockRunAfterSuccess,
    })
    mockCommandExecute.mockResolvedValue({
      result: { ok: true, releasedCount: 2, activeReservationCount: 0, isLocked: false },
      logEntry: null,
    })
  })

  it('declares auth + checkout.edit RBAC metadata and OpenAPI documentation', () => {
    expect(metadata).toEqual({
      path: '/checkout/links/[id]/release-reservations',
      POST: { requireAuth: true, requireFeatures: ['checkout.edit'] },
    })
    expect(openApi.methods?.POST).toBeDefined()
    expect(openApi.tag).toBe('Checkout')
  })

  it('returns 401 when unauthenticated', async () => {
    mockRequireAdminContext.mockRejectedValueOnce(new CrudHttpError(401, { error: 'Unauthorized' }))

    const response = await POST(
      new Request(`http://localhost/api/checkout/links/${LINK_ID}/release-reservations`, { method: 'POST' }),
      { params: { id: LINK_ID } },
    )

    expect(response.status).toBe(401)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('returns 403 when caller lacks checkout.edit feature', async () => {
    mockUserHasCheckoutFeature.mockResolvedValueOnce(false)

    const response = await POST(
      new Request(`http://localhost/api/checkout/links/${LINK_ID}/release-reservations`, { method: 'POST' }),
      { params: { id: LINK_ID } },
    )

    expect(response.status).toBe(403)
    expect(mockUserHasCheckoutFeature).toHaveBeenCalledWith(mockContainer, auth, 'checkout.edit')
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('returns guard response when mutation guard blocks the request', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: false,
      response: new Response(JSON.stringify({ error: 'Blocked by guard' }), { status: 403 }),
    })

    const response = await POST(
      new Request(`http://localhost/api/checkout/links/${LINK_ID}/release-reservations`, { method: 'POST' }),
      { params: { id: LINK_ID } },
    )

    expect(response.status).toBe(403)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('returns 400 when link id path parameter is not a valid UUID', async () => {
    const response = await POST(
      new Request('http://localhost/api/checkout/links/not-a-uuid/release-reservations', { method: 'POST' }),
      { params: { id: 'not-a-uuid' } },
    )

    expect(response.status).toBe(400)
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('executes checkout.link.releaseReservations with scoped auth context and returns release summary', async () => {
    const req = new Request(`http://localhost/api/checkout/links/${LINK_ID}/release-reservations`, { method: 'POST' })

    const response = await POST(req, { params: Promise.resolve({ id: LINK_ID }) })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      releasedCount: 2,
      activeReservationCount: 0,
      isLocked: false,
    })
    expect(mockCommandExecute).toHaveBeenCalledWith(
      'checkout.link.releaseReservations',
      expect.objectContaining({
        input: { id: LINK_ID },
        ctx: expect.objectContaining({
          auth,
          selectedOrganizationId: ORG_ID,
          organizationIds: [ORG_ID],
        }),
      }),
    )
    expect(mockRunAfterSuccess).toHaveBeenCalledWith(LINK_ID)
  })
})
