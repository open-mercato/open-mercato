import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { SsoConfigError } from '../../../services/ssoConfigService'
import { GET as getConfig, PUT as updateConfig, DELETE as deleteConfig } from '../[id]/route'
import { POST as activateConfig } from '../[id]/activate/route'
import { POST as testConfig } from '../[id]/test/route'
import { GET as getDomains, POST as addDomain, DELETE as removeDomain } from '../[id]/domains/route'
import { POST as issueChallenge } from '../[id]/domains/challenge/route'
import { POST as verifyDomain } from '../[id]/domains/verify/route'

const mockFindConfig = jest.fn()
const mockRequireConfig = jest.fn()
const mockService = {
  getById: mockFindConfig,
  update: mockRequireConfig,
  delete: mockRequireConfig,
  activate: mockRequireConfig,
  testConnection: mockRequireConfig,
  getDomainVerification: mockRequireConfig,
  addDomain: mockRequireConfig,
  removeDomain: mockRequireConfig,
  issueDomainChallenge: mockRequireConfig,
  verifyDomain: mockRequireConfig,
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'ssoConfigService') return mockService
      throw new Error(`Unexpected dependency: ${name}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback: string) => key === 'sso.admin.error.notFound' ? 'SSO configuration not found.' : fallback,
  }),
}))

const auth = { sub: 'user-id', orgId: 'org-id', tenantId: 'tenant-id' }
const scope = { actorUserId: auth.sub, organizationId: auth.orgId, tenantId: auth.tenantId, isSuperAdmin: false }
const configId = '12345678-4321-4ABC-8DEF-0123456789AB'
const notFound = { error: 'SSO configuration not found.' }
const domain = { domain: 'example.com' }

const routes = [
  { method: 'GET', suffix: '', handler: getConfig, lookup: mockFindConfig },
  { method: 'PUT', suffix: '', handler: updateConfig, body: { name: 'Updated' } },
  { method: 'DELETE', suffix: '', handler: deleteConfig },
  { method: 'POST', suffix: '/activate', handler: activateConfig, body: { active: true } },
  { method: 'POST', suffix: '/test', handler: testConfig },
  { method: 'GET', suffix: '/domains', handler: getDomains },
  { method: 'POST', suffix: '/domains', handler: addDomain, body: domain },
  { method: 'DELETE', suffix: '/domains?domain=example.com', handler: removeDomain },
  { method: 'POST', suffix: '/domains/challenge', handler: issueChallenge, body: domain },
  { method: 'POST', suffix: '/domains/verify', handler: verifyDomain, body: domain },
]

describe.each(routes)('$method /api/sso/config/[id]$suffix', ({ method, suffix, handler, body, lookup = mockRequireConfig }) => {
  function call(id: string) {
    const req = new Request(`http://localhost/api/sso/config/${id}${suffix}`, {
      method,
      body: body && JSON.stringify(body),
    })
    return handler(req, { params: Promise.resolve({ id }) })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
    mockFindConfig.mockResolvedValue(null)
    mockRequireConfig.mockRejectedValue(new SsoConfigError('Config missing', 404, { key: 'sso.admin.error.notFound' }))
  })

  it('returns the localized 404 before opening the request container for a malformed ID', async () => {
    const response = await call('invalid-id')
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(notFound)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('preserves authentication before handling a malformed ID', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(null)
    const response = await call('invalid-id')
    expect(response.status).toBe(401)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('forwards a valid UUID and the authenticated scope to the existing lookup', async () => {
    const response = await call(configId)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(notFound)
    expect(lookup.mock.calls[0]?.slice(0, 2)).toEqual([scope, configId])
  })
})
