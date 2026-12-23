import { createContainer } from 'awilix'
import type { ScimRouteAuthenticator } from '@open-mercato/shared/modules/api-auth'

const mockResolveScimContext = jest.fn()

jest.mock('../lib/oidc-provider', () => ({
  OidcProvider: class {},
}))

jest.mock('../api/scim/context', () => ({
  resolveScimContext: (...args: unknown[]) => mockResolveScimContext(...args),
}))

import { register } from '../di'

describe('SSO DI scimRouteAuthenticator', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  function resolveAuthenticator(): ScimRouteAuthenticator {
    const container = createContainer()
    register(container as never)
    return container.resolve<ScimRouteAuthenticator>('scimRouteAuthenticator')
  }

  it('converts thrown verifier errors into a SCIM-formatted response', async () => {
    mockResolveScimContext.mockRejectedValueOnce(new Error('database offline'))
    const authenticate = resolveAuthenticator()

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

  it('rejects a verified SCIM scope without a tenantId with a SCIM-formatted 503', async () => {
    mockResolveScimContext.mockResolvedValueOnce({
      ok: true,
      scope: { ssoConfigId: 'cfg-1', organizationId: 'org-1', tenantId: null },
    })
    const authenticate = resolveAuthenticator()

    const result = await authenticate(new Request('http://localhost/api/sso/scim/v2/Users'))

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected denial')
    expect(result.response.status).toBe(503)
    expect(result.response.headers.get('content-type')).toBe('application/scim+json')
    await expect(result.response.json()).resolves.toMatchObject({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '503',
    })
  })
})
