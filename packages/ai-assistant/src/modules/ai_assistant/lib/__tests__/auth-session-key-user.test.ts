import type { AwilixContainer } from 'awilix'

const findApiKeyBySecret = jest.fn()
const resolveVerifiedSessionKeyUserId = jest.fn()
const loadAcl = jest.fn()
const mockTenantActive = jest.fn()
jest.mock('@open-mercato/core/modules/auth/lib/tenantEligibility', () => ({
  isStaffTenantActive: (...args: unknown[]) => mockTenantActive(...args),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: (...args: unknown[]) => findApiKeyBySecret(...args),
}))
jest.mock('@open-mercato/core/modules/api_keys/services/sessionKeyRoles', () => ({
  resolveVerifiedSessionKeyUserId: (...args: unknown[]) => resolveVerifiedSessionKeyUserId(...args),
}))

import { authenticateMcpRequest } from '../auth'

const em = { persist: () => ({ flush: async () => undefined }) }
const container = {
  resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? { loadAcl } : undefined),
} as unknown as AwilixContainer

describe('authenticateMcpRequest key principal', () => {
  beforeEach(() => {
    jest.clearAllMocks()
<<<<<<< HEAD
=======
    mockTenantActive.mockResolvedValue(true)
    isSessionBoundApiKey.mockReturnValue(false)
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['ai_assistant.view'], organizations: null })
    findApiKeyBySecret.mockResolvedValue({ id: 'key-1', name: 'key', tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('rejects a key when its tenant is inactive', async () => {
    mockTenantActive.mockResolvedValueOnce(false)
    expect(await authenticateMcpRequest('omk_key.secret', container)).toMatchObject({ success: false })
    expect(loadAcl).not.toHaveBeenCalled()
  })

  it('returns the verified user of a session-bound key', async () => {
    resolveVerifiedSessionKeyUserId.mockResolvedValue('user-1')
    const result = await authenticateMcpRequest('omk_key.secret', container)
    expect(result).toMatchObject({ success: true, keyId: 'key-1', userId: 'api_key:key-1', apiKeyUserId: 'user-1' })
  })

  it('returns no backing user for a regular key', async () => {
    resolveVerifiedSessionKeyUserId.mockResolvedValue(null)
    const result = await authenticateMcpRequest('omk_key.secret', container)
    expect(result).toMatchObject({ success: true, keyId: 'key-1' })
    expect(result).not.toHaveProperty('apiKeyUserId')
  })
})
