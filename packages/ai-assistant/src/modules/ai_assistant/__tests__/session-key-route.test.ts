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

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { POST } from '../api/session-key/route'

const auth = { sub: 'user-alice', tenantId: 'tenant-1', orgId: 'org-1' }

function request() {
  return new Request('http://localhost/api/ai_assistant/session-key', { method: 'POST' }) as never
}

describe('POST /api/ai_assistant/session-key', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateRequestContainer.mockResolvedValue({ resolve: () => ({}) })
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

  it.each([
    ['the signed-in session', { sid: 'session-1' }, 'session-1'],
    ['no session', {}, null],
  ])('passes %s of the caller to the key service', async (_label, session, ownerSessionId) => {
    mockGetAuthFromRequest.mockResolvedValue({ ...auth, ...session })

    expect((await POST(request())).status).toBe(200)

    expect(mockCreateSessionApiKey.mock.calls[0][1]).toMatchObject({ ownerSessionId })
  })

  it('returns the refusal of the key service with its status', async () => {
    mockCreateSessionApiKey.mockRejectedValueOnce(new CrudHttpError(401, { error: 'Your session has ended.' }))

    const response = await POST(request())

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Your session has ended.' })
  })

  it('answers 500 without details when the key cannot be created', async () => {
    mockCreateSessionApiKey.mockRejectedValueOnce(new Error('db down'))

    const response = await POST(request())

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Failed to create session key' })
  })
})
