/** @jest-environment node */

const mockEm = {
  fork: jest.fn((): unknown => mockEm),
  // The route now also resolves the caller's conversation-share grants before
  // building the thread list. No shares in these org-scoping fixtures.
  find: jest.fn(async () => []),
}
const mockUserHasAllFeatures = jest.fn(async () => true)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return mockEm
      if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('../../../../../lib/personEmailThreads', () => ({
  buildPersonEmailThreads: jest.fn(async () => []),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { bindVerifiedReadUser } from '@open-mercato/shared/lib/ai/session-user'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { buildPersonEmailThreads } from '../../../../../lib/personEmailThreads'
import { GET, metadata } from '../route'

const PERSON_ID = '44444444-4444-4444-8444-444444444444'

function request() {
  return new Request(`http://localhost/api/customers/people/${PERSON_ID}/email-threads`)
}

describe('person email-threads — organization scoping and ACL', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUserHasAllFeatures.mockResolvedValue(true)
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: PERSON_ID, organizationId: 'org-x' })
  })

  it('requires both customers.people.view and customers.interactions.view in route metadata (#13962)', () => {
    expect(metadata.GET.requireAuth).toBe(true)
    expect(metadata.GET.requireFeatures).toEqual(['customers.people.view', 'customers.interactions.view'])
  })

  it('loads the person by tenant + id under "All organizations" and uses the record\'s own org', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: true,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-1',
    })

    const response = await GET(request(), { params: { id: PERSON_ID } })

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const where = (findOneWithDecryption as jest.Mock).mock.calls[0][2]
    expect(where).toMatchObject({ id: PERSON_ID, kind: 'person', tenantId: 'tenant-1' })
    expect(where).not.toHaveProperty('organizationId')
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['customers.people.view', 'customers.interactions.view'],
      { tenantId: 'tenant-1', organizationId: 'org-x' },
    )
    // Downstream thread query is scoped to the person's real organization.
    expect(buildPersonEmailThreads).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ personId: PERSON_ID, organizationId: 'org-x' }),
    )
  })

  it('returns 403 when the caller lacks customers.interactions.view in the person\'s organization (#13962)', async () => {
    mockUserHasAllFeatures.mockResolvedValue(false)
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-x',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-x',
      filterIds: ['org-x'],
      allowedIds: ['org-x'],
      tenantId: 'tenant-1',
    })

    const response = await GET(request(), { params: { id: PERSON_ID } })

    expect(response.status).toBe(403)
    expect(buildPersonEmailThreads).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps API-key visibility shared-only unless session verified (%s)', async (verified) => {
    const auth = {
      tenantId: 'tenant-1', orgId: 'org-x', sub: 'api_key:key-1', isApiKey: true, keyId: 'key-1', userId: 'user-1',
    }
    if (verified) bindVerifiedReadUser(auth, {
      userId: auth.sub, principalApiKeyId: auth.keyId, apiKeyUserId: auth.userId,
    })
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(auth)
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-x', filterIds: ['org-x'], allowedIds: ['org-x'], tenantId: 'tenant-1',
    })
    const response = await GET(request(), { params: { id: PERSON_ID } })
    expect(response.status).toBe(200)
    expect(buildPersonEmailThreads).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ personId: PERSON_ID, viewerUserId: verified ? 'user-1' : null }),
    )
  })

  it('denies a restricted caller who cannot see the record\'s organization', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-a',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: ['org-a'],
      allowedIds: ['org-a'],
      tenantId: 'tenant-1',
    })

    const response = await GET(request(), { params: { id: PERSON_ID } })

    expect(response.status).toBe(404)
    expect(buildPersonEmailThreads).not.toHaveBeenCalled()
  })
})
