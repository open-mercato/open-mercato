import { NextRequest } from 'next/server'

const mockFindOne = jest.fn()
const mockResolve = jest.fn(() => ({ findOne: mockFindOne }))
const mockGetCustomerAuthFromRequest = jest.fn()

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: mockResolve }),
}))

import { GET } from '../api/form-submissions/[id]/resume-token/route'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const SUBMISSION_ID = '44444444-4444-4444-8444-444444444444'

function callGet(id: string) {
  const request = new NextRequest(`http://localhost/api/forms/form-submissions/${id}/resume-token`)
  return GET(request, { params: { id } })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: USER_ID, orgId: ORGANIZATION_ID, tenantId: TENANT_ID })
  mockFindOne.mockRejectedValue(new Error('invalid input syntax for type uuid'))
})

describe('resume token submission id validation', () => {
  it.each(['abc', 'not-a-uuid', '44444444-4444-4444-8444-44444444444g'])(
    'returns not found for malformed id %s without querying records',
    async (id) => {
      const response = await callGet(id)

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
      expect(mockResolve).not.toHaveBeenCalled()
      expect(mockFindOne).not.toHaveBeenCalled()
    },
  )

  it('still requires a customer session before validating the id', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)

    const response = await callGet('not-a-uuid')

    expect(response.status).toBe(401)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('still looks up a valid UUID within the tenant and organization', async () => {
    mockFindOne.mockResolvedValue(null)

    const response = await callGet(SUBMISSION_ID)

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
    expect(mockFindOne).toHaveBeenCalledWith(expect.anything(), {
      id: SUBMISSION_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
    })
  })
})
