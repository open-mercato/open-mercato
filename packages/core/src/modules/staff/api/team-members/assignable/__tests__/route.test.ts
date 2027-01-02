/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockFindWithDecryption = jest.fn()
const mockResolveCustomersRequestContext = jest.fn()
const mockResolveAuthActorId = jest.fn(() => 'user-actor')
const mockUserHasAllFeatures = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()

function resolveTestService(token: string) {
  if (token !== 'rbacService') return null
  return {
    userHasAllFeatures: mockUserHasAllFeatures,
    resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
  }
}

function useAllOrganizationsScope(visibleIds: string[] | null, homeOrganizationId: string | null) {
  mockResolveCustomersRequestContext.mockResolvedValueOnce({
    container: { resolve: resolveTestService },
    em: {},
    auth: { sub: 'user-actor', tenantId: 'tenant-1', orgId: homeOrganizationId },
    scope: { selectedId: null, filterIds: visibleIds, allowedIds: visibleIds, tenantId: 'tenant-1' },
    selectedOrganizationId: homeOrganizationId,
  })
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...args),
}))

jest.mock('@open-mercato/core/modules/customers/lib/interactionRequestContext', () => ({
  resolveCustomersRequestContext: jest.fn((...args: unknown[]) =>
    mockResolveCustomersRequestContext(...args),
  ),
  resolveAuthActorId: jest.fn((...args: unknown[]) => mockResolveAuthActorId(...args)),
}))

describe('staff assignable team-members route', () => {
  beforeEach(() => {
    mockFindWithDecryption.mockReset()
    mockResolveCustomersRequestContext.mockReset()
    mockResolveAuthActorId.mockReset()
    mockResolveAuthActorId.mockReturnValue('user-actor')
    mockUserHasAllFeatures.mockReset()
    mockResolveFeatureOrganizationAccess.mockReset()
    mockResolveFeatureCheckContext.mockReset()
    mockResolveCustomersRequestContext.mockResolvedValue({
      container: { resolve: resolveTestService },
      em: {},
      auth: {
        sub: 'user-actor',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      },
      scope: { selectedId: 'org-1', filterIds: ['org-1', 'child-org'], allowedIds: null, tenantId: 'tenant-1' },
      selectedOrganizationId: 'org-1',
    })
  })

  it('allows customer role managers to load assignable staff without staff.view', async () => {
    mockUserHasAllFeatures.mockResolvedValueOnce(true)
    mockFindWithDecryption
      .mockResolvedValueOnce([
        {
          id: '11111111-1111-1111-1111-111111111111',
          displayName: 'Ada Lovelace',
          userId: '22222222-2222-2222-2222-222222222222',
          teamId: '33333333-3333-3333-3333-333333333333',
        },
        {
          id: '44444444-4444-4444-4444-444444444444',
          displayName: 'No User',
          userId: null,
          teamId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: '22222222-2222-2222-2222-222222222222',
          email: 'ada@example.com',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: '33333333-3333-3333-3333-333333333333',
          name: 'Sales',
        },
      ])

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/staff/team-members/assignable?pageSize=10&search=Ada'),
    )
    const body = (await response.json()) as Record<string, unknown>

    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      'user-actor',
      ['customers.roles.view', 'customers.roles.manage'],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    const [, , memberWhere] = mockFindWithDecryption.mock.calls[0]
    expect(memberWhere).toEqual({
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-1'] },
      deletedAt: null,
      isActive: true,
    })
    for (const [, , where] of mockFindWithDecryption.mock.calls.slice(1)) {
      expect(where).toMatchObject({ tenantId: 'tenant-1', organizationId: { $in: ['org-1'] } })
    }
    expect(body.items).toEqual([
      {
        id: '11111111-1111-1111-1111-111111111111',
        teamMemberId: '11111111-1111-1111-1111-111111111111',
        userId: '22222222-2222-2222-2222-222222222222',
        displayName: 'Ada Lovelace',
        email: 'ada@example.com',
        teamName: 'Sales',
        user: {
          id: '22222222-2222-2222-2222-222222222222',
          email: 'ada@example.com',
        },
        team: {
          id: '33333333-3333-3333-3333-333333333333',
          name: 'Sales',
        },
      },
    ])
  })

  it('also accepts callers with customers.activities.manage when roles.manage is absent', async () => {
    mockUserHasAllFeatures
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    mockFindWithDecryption
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/staff/team-members/assignable'),
    )
    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenNthCalledWith(
      2,
      'user-actor',
      ['customers.roles.view', 'customers.activities.manage'],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('allows a calendar manager to load staff without customer role permissions', async () => {
    mockUserHasAllFeatures.mockImplementation(async (_actor, features: string[]) =>
      features.every((feature) => feature === 'customers.interactions.manage'),
    )
    mockFindWithDecryption.mockResolvedValueOnce([])

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))

    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      'user-actor',
      ['customers.interactions.manage'],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('returns 403 when the user can only view customer roles and calendar interactions', async () => {
    mockUserHasAllFeatures.mockImplementation(async (_actor, features: string[]) =>
      features.every((feature) => ['customers.roles.view', 'customers.interactions.view'].includes(feature)),
    )

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))
    const body = (await response.json()) as Record<string, unknown>

    expect(response.status).toBe(403)
    expect(body).toMatchObject({
      error: 'Insufficient permissions to load assignable staff.',
    })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('aggregates tenant-wide staff under the "All organizations" scope (no organizationId filter)', async () => {
    useAllOrganizationsScope(null, null)
    mockResolveFeatureOrganizationAccess.mockImplementation(async (_actor, features: string[]) =>
      features.includes('customers.interactions.manage')
        ? { unrestricted: true, filterOrganizationIds: () => [] }
        : { unrestricted: false, filterOrganizationIds: () => [] },
    )
    mockFindWithDecryption
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable?page=1&pageSize=100'))

    expect(response.status).toBe(200)
    // Tenant-wide feature check: no concrete organization is required.
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      'user-actor',
      ['customers.interactions.manage'],
      { tenantId: 'tenant-1' },
    )
    // Query must stay tenant-scoped but must NOT pin a single organization.
    const [, , memberWhere] = mockFindWithDecryption.mock.calls[0]
    expect(memberWhere).toEqual({
      tenantId: 'tenant-1',
      deletedAt: null,
      isActive: true,
    })
    expect(memberWhere).not.toHaveProperty('organizationId')
  })

  it('combines the existing All organizations role roster with the scoped calendar roster', async () => {
    const visibleIds = ['org-1', 'org-2', 'org-3', 'org-4']
    useAllOrganizationsScope(visibleIds, 'org-1')
    mockResolveFeatureOrganizationAccess.mockImplementation(async (_actor, features: string[]) => {
      if (features.includes('customers.roles.manage')) {
        return { unrestricted: false, filterOrganizationIds: () => ['org-1', 'org-3'] }
      }
      if (features.includes('customers.interactions.manage')) {
        return { unrestricted: false, filterOrganizationIds: () => ['org-2'] }
      }
      return { unrestricted: false, filterOrganizationIds: () => [] }
    })
    mockFindWithDecryption
      .mockResolvedValueOnce(visibleIds.map((id) => ({ id })))
      .mockResolvedValueOnce([])

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))

    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockFindWithDecryption.mock.calls[0][2]).toEqual({
      tenant: 'tenant-1', deletedAt: null, id: { $in: visibleIds },
    })
    expect(mockFindWithDecryption.mock.calls[1][2]).toEqual({
      tenantId: 'tenant-1', organizationId: { $in: ['org-1', 'org-2', 'org-3'] }, deletedAt: null, isActive: true,
    })
  })

  it('does not apply home-org customers.roles.manage across all organizations when customers.roles.view is unrestricted (#13913)', async () => {
    useAllOrganizationsScope(null, 'org-b')
    mockResolveFeatureOrganizationAccess.mockImplementation(async (_actor, features: string[]) => {
      if (features.includes('customers.roles.manage')) {
        return { unrestricted: false, filterOrganizationIds: () => ['org-b'] }
      }
      return { unrestricted: false, filterOrganizationIds: () => [] }
    })
    mockFindWithDecryption
      .mockResolvedValueOnce([{ id: 'org-a', ancestorIds: [] }, { id: 'org-b', ancestorIds: [] }])
      .mockResolvedValueOnce([])

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))

    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockFindWithDecryption.mock.calls[1][2]).toEqual({
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-b'] },
      deletedAt: null,
      isActive: true,
    })
  })

  it.each([
    { calendarIds: [], status: 403 },
    { calendarIds: ['org-2'], status: 200 },
  ])('ignores an empty legacy feature scope when calendar access is $calendarIds', async ({ calendarIds, status }) => {
    useAllOrganizationsScope(['org-1', 'org-2'], null)
    mockResolveFeatureOrganizationAccess.mockImplementation(async (_actor, features: string[]) => ({
      unrestricted: false,
      filterOrganizationIds: () => (features.includes('customers.interactions.manage') ? calendarIds : []),
    }))
    mockFindWithDecryption.mockResolvedValueOnce([{ id: 'org-1' }, { id: 'org-2' }]).mockResolvedValueOnce([])

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))

    expect(response.status).toBe(status)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    if (status === 403) {
      expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    } else {
      expect(mockFindWithDecryption.mock.calls[1][2]).toMatchObject({
        tenantId: 'tenant-1', organizationId: { $in: ['org-2'] },
      })
    }
  })

  it.each(['request', 'feature'])('returns a retryable 503 when %s scope resolution fails', async (stage) => {
    if (stage === 'request') {
      mockResolveCustomersRequestContext.mockRejectedValueOnce(new Error('Scope unavailable'))
    } else {
      useAllOrganizationsScope(null, null)
      mockResolveFeatureOrganizationAccess.mockRejectedValueOnce(new CrudHttpError(503, 'Scope unavailable'))
    }

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('2')
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_unavailable' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
