import { NextRequest } from 'next/server'

const mockGetCustomerAuth = jest.fn()
const mockCreateContainer = jest.fn()

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuth(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateContainer(...args),
}))

import { GET, PATCH } from '../api/form-submissions/[id]/route'
import { POST as uploadAttachment } from '../api/form-submissions/[id]/attachments/route'
import { POST as submit } from '../api/form-submissions/[id]/submit/route'

const routes = [
  { method: 'GET', suffix: '', handler: GET },
  { method: 'PATCH', suffix: '', handler: PATCH },
  { method: 'POST', suffix: '/submit', handler: submit },
  { method: 'POST', suffix: '/attachments', handler: uploadAttachment },
]

beforeEach(() => {
  jest.clearAllMocks()
  mockGetCustomerAuth.mockResolvedValue({
    sub: '11111111-1111-4111-8111-111111111111',
    tenantId: '22222222-2222-4222-8222-222222222222',
    orgId: '33333333-3333-4333-8333-333333333333',
  })
})

describe.each(routes)('$method :id$suffix', ({ method, suffix, handler }) => {
  const id = 'incomplete-id'

  function callRoute() {
    const request = new NextRequest(`http://localhost/api/forms/form-submissions/${id}${suffix}`, {
      method,
      ...(method === 'GET' ? {} : { body: '{}' }),
    })
    return { request, response: handler(request, { params: Promise.resolve({ id }) }) }
  }

  it('returns not found before parsing the body or resolving services', async () => {
    const { request, response } = callRoute()
    const result = await response

    expect(result.status).toBe(404)
    expect(await result.json()).toEqual({ error: 'NOT_FOUND' })
    expect(request.bodyUsed).toBe(false)
    expect(mockCreateContainer).not.toHaveBeenCalled()
  })

  it('requires authentication before returning not found', async () => {
    mockGetCustomerAuth.mockResolvedValue(null)

    expect((await callRoute().response).status).toBe(401)
    expect(mockCreateContainer).not.toHaveBeenCalled()
  })
})
