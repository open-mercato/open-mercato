const mockFind = jest.fn()
const mockFindOne = jest.fn()
const mockOwnedClaim = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({}) }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))
jest.mock('../lib/portalClaimAccess', () => ({
  loadPortalOwnedClaim: (...args: unknown[]) => mockOwnedClaim(...args),
}))
jest.mock('../lib/portalAuthGuard', () => ({
  resolveAuthorizedLinkedCustomerAuth: async () => ({
    sub: 'user', tenantId: 'tenant', orgId: 'organization', customerEntityId: 'customer',
  }),
}))

import { GET } from '../api/portal/events/route'
import { WarrantyClaimEvent } from '../data/entities'

const id = '11111111-1111-4111-8111-111111111111'
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const where = { ...scope, claim: id, visibility: 'customer' }
const createdAt = new Date('2026-07-01T00:00:00.000Z')
const event = { id, createdAt, claim: id, visibility: 'customer', kind: 'comment', body: 'Hello' }
const request = (params = '') => new Request('http://localhost/api/warranty_claims/portal/events?claimId=' + id + params)

beforeEach(() => {
  jest.clearAllMocks()
  mockOwnedClaim.mockResolvedValue({ id, status: 'closed' })
  mockFind.mockResolvedValue([event])
})

it('preserves the unpaged customer event response by default', async () => {
  const response = await GET(request())
  expect(await response.json()).toEqual({ items: [expect.objectContaining({ id, body: 'Hello' })] })
  expect(mockFind).toHaveBeenCalledWith({}, WarrantyClaimEvent, where, { orderBy: { createdAt: 'ASC', id: 'ASC' } }, scope)
  expect(mockFindOne).not.toHaveBeenCalled()
})

it('bounds decryption, pins transition metadata to the same customer timeline and resumes below the timestamp tie', async () => {
  mockFind.mockResolvedValueOnce([event, { ...event, id: 'sentinel' }])
  mockFindOne.mockResolvedValueOnce({ createdAt, payload: { from: 'in_review' } })
    .mockResolvedValueOnce({ createdAt, payload: { from: 'rejected' } })
  const response = await GET(request('&pageSize=1'))
  const body = await response.json()
  expect(body.items).toHaveLength(1)
  expect(mockFind).toHaveBeenCalledWith({}, WarrantyClaimEvent, where, { orderBy: { createdAt: 'DESC', id: 'DESC' }, limit: 2 }, scope)
  expect(mockOwnedClaim).toHaveBeenCalledWith({}, { ...scope, customerId: 'customer' }, id)
  expect(mockFindOne).toHaveBeenCalledWith({}, WarrantyClaimEvent, {
    ...where, kind: 'status_changed', payload: { to: 'closed' },
  }, expect.objectContaining({ orderBy: { createdAt: 'DESC', id: 'DESC' } }), scope)
  expect(body.endingTransitions[1].payload).toEqual({ from: 'rejected', to: 'closed' })
  const next = await GET(request('&pageSize=1&cursor=' + encodeURIComponent(body.nextCursor)))
  expect(await next.json()).toEqual({ items: [expect.anything()], nextCursor: null })
  expect(mockFind).toHaveBeenLastCalledWith({}, WarrantyClaimEvent, {
    ...where, $or: [{ createdAt: { $lt: createdAt } }, { createdAt, id: { $lt: id } }],
  }, expect.objectContaining({ limit: 2 }), scope)
  expect(mockFindOne).toHaveBeenCalledTimes(2)
})

it.each(['&pageSize=0', '&pageSize=101', '&cursor=invalid'])('rejects invalid pagination %s before reading events', async (params) => {
  expect((await GET(request(params))).status).toBe(400)
  expect(mockFind).not.toHaveBeenCalled()
})
