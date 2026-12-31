/** @jest-environment node */
import type { AppContainer } from '../../di/container'
import { resetSharedApiKeyAuthCacheForTests } from '../apiKeyAuthCache'
import { registerMfaPendingAccessRoutes } from '../mfaPendingAccess'
import { signJwt } from '../jwt'
import { resolveAuthFromRequestDetailed } from '../server'

const createRequestContainerMock = jest.fn(async () => {
  throw new Error('createRequestContainer must not be called when caller container is supplied')
})

jest.mock('../../di/container', () => ({
  createRequestContainer: () => createRequestContainerMock(),
}))

const resolveCanonicalStaffAuthContextMock = jest.fn(async (_em: unknown, auth: unknown) => auth)

jest.mock('@open-mercato/core/modules/auth/lib/sessionIntegrity', () => ({
  resolveCanonicalStaffAuthContext: (...args: unknown[]) => resolveCanonicalStaffAuthContextMock(...(args as [unknown, unknown])),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: jest.fn(async () => null),
}))

describe('resolveAuthFromRequestDetailed basePath and container forwarding', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    resetSharedApiKeyAuthCacheForTests()
    process.env = { ...originalEnv, JWT_SECRET: 'test-secret-for-basepath-server-tests' }
  })

  afterAll(() => {
    process.env = { ...originalEnv }
  })

  it('strips OM_BASE_PATH in readRequestPathname when checking MFA-pending access', async () => {
    process.env.OM_BASE_PATH = '/app'
    delete process.env.NEXT_PUBLIC_OM_BASE_PATH
    registerMfaPendingAccessRoutes([{ path: '/api/security/mfa/verify', methods: ['POST'] }])

    const pendingToken = signJwt({
      sub: 'user-1',
      sid: 'session-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      email: 'user@example.com',
      roles: ['admin'],
      mfa_pending: true,
      mfa_verified: false,
    })

    const authService = {
      resolveCanonicalInteractiveSession: jest.fn(async () => ({
        user: {
          id: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          email: 'user@example.com',
        },
        roles: ['admin'],
      })),
    }
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return {}
        if (name === 'authService') return authService
        return null
      }),
    } as unknown as AppContainer

    const allowedReq = new Request('http://localhost/app/api/security/mfa/verify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pendingToken}` },
    })
    const allowed = await resolveAuthFromRequestDetailed(allowedReq, container)
    expect(allowed.status).toBe('authenticated')
    expect(allowed.auth?.sub).toBe('user-1')
    expect(resolveCanonicalStaffAuthContextMock).toHaveBeenCalledTimes(1)

    resolveCanonicalStaffAuthContextMock.mockClear()
    const deniedReq = new Request('http://localhost/app/api/customers/people', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pendingToken}` },
    })
    const denied = await resolveAuthFromRequestDetailed(deniedReq, container)
    expect(denied.status).toBe('invalid')
    expect(denied.auth).toBeNull()
    expect(resolveCanonicalStaffAuthContextMock).not.toHaveBeenCalled()
  })

  it('forwards the caller-supplied container to API-key resolution without allocating a new container', async () => {
    const em = { findOne: jest.fn(async () => null) }
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        return null
      }),
    } as unknown as AppContainer

    const req = new Request('http://localhost/api/auth/login-tokens', {
      method: 'POST',
      headers: { 'x-api-key': 'omk_test_forward_container_secret' },
    })

    const result = await resolveAuthFromRequestDetailed(req, container)
    expect(result.status).toBe('missing')
    expect(createRequestContainerMock).not.toHaveBeenCalled()
    expect(container.resolve).toHaveBeenCalledWith('em')
  })
})
