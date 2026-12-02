import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveSsoAdminContext } from '../admin-context'
import { POST as issueChallengeRoute } from '../config/[id]/domains/challenge/route'
import { POST as verifyDomainRoute } from '../config/[id]/domains/verify/route'
import { POST as releaseDomainRoute } from '../config/[id]/domains/release/route'
import { SsoDomainProofError } from '../../services/ssoDomainProofService'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('../admin-context', () => {
  const actual = jest.requireActual('../admin-context')
  return {
    ...actual,
    resolveSsoAdminContext: jest.fn(),
  }
})

jest.mock('../domain-rate-limit', () => ({
  checkSsoDomainRateLimit: jest.fn().mockResolvedValue(null),
}))

const createRequestContainerMock = createRequestContainer as jest.Mock
const resolveSsoAdminContextMock = resolveSsoAdminContext as jest.Mock

describe('SSO domain proof API routes', () => {
  const configId = '11111111-1111-4111-8111-111111111111'
  const ctx = { params: Promise.resolve({ id: configId }) }

  beforeEach(() => {
    jest.clearAllMocks()
    resolveSsoAdminContextMock.mockResolvedValue({
      auth: { sub: 'user-1', orgId: 'org-1', tenantId: 'tenant-1' },
      scope: {
        actorUserId: 'user-1',
        isSuperAdmin: false,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
    })
  })

  it('passes domain and optimistic lock header to issueChallenge', async () => {
    const issueChallenge = jest.fn().mockResolvedValue({
      proof: { domain: 'northwind.example', status: 'pending' },
      domainProofs: [],
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => (name === 'ssoDomainProofService' ? { issueChallenge } : null),
    })

    const req = new Request(`http://localhost/api/sso/config/${configId}/domains/challenge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-02T12:00:00.000Z',
      },
      body: JSON.stringify({ domain: 'northwind.example' }),
    })

    const res = await issueChallengeRoute(req, ctx)
    expect(res.status).toBe(200)
    expect(issueChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: 'user-1', organizationId: 'org-1' }),
      configId,
      'northwind.example',
      { expectedUpdatedAt: '2026-12-02T12:00:00.000Z' },
    )
  })

  it('maps generic verification conflicts to HTTP 409 with error code', async () => {
    const verifyChallenge = jest.fn().mockRejectedValue(
      new SsoDomainProofError(
        'This email domain is already verified by another configuration.',
        409,
        { key: 'sso.errors.domainVerificationConflict', params: { domain: 'northwind.example' } },
        'domain_already_verified',
      ),
    )
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => (name === 'ssoDomainProofService' ? { verifyChallenge } : null),
    })

    const req = new Request(`http://localhost/api/sso/config/${configId}/domains/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domain: 'northwind.example' }),
    })

    const res = await verifyDomainRoute(req, ctx)
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: string; code?: string }
    expect(body.code).toBe('domain_already_verified')
    expect(body.error).toBeTruthy()
  })

  it('validates audit reason on super-admin release route', async () => {
    const req = new Request(`http://localhost/api/sso/config/${configId}/domains/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domain: 'northwind.example', reason: 'no' }),
    })

    const res = await releaseDomainRoute(req, ctx)
    expect(res.status).toBe(400)
  })

  it('forwards release requests to releaseClaimBySuperAdmin', async () => {
    const releaseClaimBySuperAdmin = jest.fn().mockResolvedValue({
      released: true,
      proof: { domain: 'northwind.example', status: 'unverified' },
      domainProofs: [],
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => (name === 'ssoDomainProofService' ? { releaseClaimBySuperAdmin } : null),
    })

    const req = new Request(`http://localhost/api/sso/config/${configId}/domains/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domain: 'northwind.example', reason: 'Verified ownership dispute #1234' }),
    })

    const res = await releaseDomainRoute(req, ctx)
    expect(res.status).toBe(200)
    expect(releaseClaimBySuperAdmin).toHaveBeenCalledWith(
      expect.anything(),
      configId,
      'northwind.example',
      'Verified ownership dispute #1234',
      { expectedUpdatedAt: null },
    )
  })
})
