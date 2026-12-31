jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockCreateSessionApiKey = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  __esModule: true,
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  __esModule: true,
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  __esModule: true,
  generateSessionToken: () => 'sess_route_token',
  createSessionApiKey: (...args: unknown[]) => mockCreateSessionApiKey(...args),
}))

jest.mock('../lib/user-role-ids', () => ({
  __esModule: true,
  getUserRoleIds: async () => ['role-a'],
}))

import { POST } from '../api/session-key/route'

const auth = { sub: 'user-alice', tenantId: 'tenant-1', orgId: 'org-1' }

function request() {
  return new Request('http://localhost/api/ai_assistant/session-key', { method: 'POST' }) as never
}

describe('POST /api/ai_assistant/session-key', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateSessionApiKey.mockResolvedValue({ keyId: 'key-1' })
  })

  it('seals the session key with the request container tenantEncryptionService (D55)', async () => {
    const em = { identityCacheKey: 'em' }
    const tenantEncryptionService = { requireWriteDek: async () => null }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'tenantEncryptionService' ? tenantEncryptionService : em),
    })

    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(mockCreateSessionApiKey).toHaveBeenCalledWith(
      em,
      expect.objectContaining({ sessionToken: 'sess_route_token', userId: 'user-alice', tenantId: 'tenant-1', userRoles: ['role-a'] }),
      { encryptionService: tenantEncryptionService },
    )
  })
})
