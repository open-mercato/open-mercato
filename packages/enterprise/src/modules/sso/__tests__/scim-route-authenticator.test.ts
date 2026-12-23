import { createContainer } from 'awilix'
import type { ScimRouteAuthenticator } from '@open-mercato/shared/modules/api-auth'

const mockResolveScimContext = jest.fn()
const mockTranslate = jest.fn((key: string, fallback?: string) => (
  key === 'api.errors.serviceUnavailable' ? 'Translated service unavailable' : (fallback ?? key)
))

jest.mock('../lib/oidc-provider', () => ({
  OidcProvider: class {},
}))

jest.mock('../api/scim/context', () => ({
  resolveScimContext: (...args: unknown[]) => mockResolveScimContext(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: mockTranslate,
    translate: mockTranslate,
  }),
}))

import { register } from '../di'

describe('SSO DI scimRouteAuthenticator', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  function resolveAuthenticator() {
    const container = createContainer()
    register(container as never)
    return {
      container,
      authenticate: container.resolve<ScimRouteAuthenticator>('scimRouteAuthenticator'),
    }
  }

  it('forwards the active request container scope to resolveScimContext', async () => {
    mockResolveScimContext.mockResolvedValueOnce({
      ok: true,
      scope: { ssoConfigId: 'cfg-1', organizationId: 'org-1', tenantId: 'tenant-1' },
    })
    const { container, authenticate } = resolveAuthenticator()
    const request = new Request('http://localhost/api/sso/scim/v2/Users')

    const result = await authenticate(request)

    expect(result.ok).toBe(true)
    expect(mockResolveScimContext).toHaveBeenCalledTimes(1)
    expect(mockResolveScimContext).toHaveBeenCalledWith(request, { container })
  })

  it('converts thrown verifier errors into a SCIM-formatted response', async () => {
    mockResolveScimContext.mockRejectedValueOnce(new Error('database offline'))
    const { authenticate } = resolveAuthenticator()

    const result = await authenticate(new Request('http://localhost/api/sso/scim/v2/Users'))

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected denial')
    expect(result.response.status).toBe(500)
    expect(result.response.headers.get('content-type')).toBe('application/scim+json')
    await expect(result.response.json()).resolves.toMatchObject({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '500',
    })
  })

  it('rejects a verified SCIM scope without a tenantId with a translated SCIM-formatted 503', async () => {
    mockResolveScimContext.mockResolvedValueOnce({
      ok: true,
      scope: { ssoConfigId: 'cfg-1', organizationId: 'org-1', tenantId: null },
    })
    const { authenticate } = resolveAuthenticator()

    const result = await authenticate(new Request('http://localhost/api/sso/scim/v2/Users'))

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected denial')
    expect(result.response.status).toBe(503)
    expect(result.response.headers.get('content-type')).toBe('application/scim+json')
    await expect(result.response.json()).resolves.toMatchObject({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '503',
      detail: 'Translated service unavailable',
    })
    expect(mockTranslate).toHaveBeenCalledWith('api.errors.serviceUnavailable', 'Service temporarily unavailable')
  })
})
