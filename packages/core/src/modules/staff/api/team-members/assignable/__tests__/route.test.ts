/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockFindWithDecryption = jest.fn()
const mockResolveAssignableStaffContext = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()
const mockIsModuleEnabled = jest.fn()

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => true,
  isModuleEnabled: (moduleId: string) => mockIsModuleEnabled(moduleId),
}))

function resolveTestService(token: string) {
  if (token !== 'rbacService') return null
  return {
    userHasAllFeatures: mockUserHasAllFeatures,
    resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
  }
}

function useAllOrganizationsScope(visibleIds: string[] | null, homeOrganizationId: string | null) {
  mockResolveAssignableStaffContext.mockResolvedValueOnce({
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

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ dispose: jest.fn() })),
}))

jest.mock('../../../../lib/assignableStaffContext', () => ({
  resolveAssignableStaffContext: (...args: unknown[]) => mockResolveAssignableStaffContext(...args),
}))

describe('staff assignable team-members route', () => {
  beforeEach(() => {
    mockIsModuleEnabled.mockReset().mockReturnValue(true)
    mockFindWithDecryption.mockReset()
    mockResolveAssignableStaffContext.mockReset()
    mockUserHasAllFeatures.mockReset()
    mockResolveFeatureOrganizationAccess.mockReset()
    mockResolveFeatureCheckContext.mockReset()
    mockResolveAssignableStaffContext.mockResolvedValue({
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

  it('rejects stale grants when the CRM module is disabled', async () => {
    mockIsModuleEnabled.mockReturnValue(false)
    mockUserHasAllFeatures.mockResolvedValue(true)
    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))
    expect(response.status).toBe(403)
    expect(mockIsModuleEnabled).toHaveBeenCalledWith('customers')
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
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
    expect(mockFindWithDecryption.mock.calls[0][3]).toMatchObject({ limit: 200, offset: 0 })
    expect(mockFindWithDecryption.mock.calls[1][2]).toMatchObject({ tenantId: 'tenant-1', deletedAt: null })
    expect(mockFindWithDecryption.mock.calls[1][2]).not.toHaveProperty('organizationId')
    expect(mockFindWithDecryption.mock.calls[2][2]).toMatchObject({ tenantId: 'tenant-1', organizationId: { $in: ['org-1'] } })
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
    mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: true })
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
    mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: false, filterOrganizationIds: () => ['org-2'] })
    mockResolveFeatureCheckContext.mockResolvedValueOnce({
      organizationId: 'org-1',
      scope: { selectedId: null, filterIds: ['org-1', 'org-3'], allowedIds: ['org-1', 'org-3'], tenantId: 'tenant-1' },
    })
    mockUserHasAllFeatures.mockImplementation(async (_actor, features: string[], scope: { organizationId: string }) =>
      scope.organizationId === 'org-1'
      && features.every((feature) => ['customers.roles.view', 'customers.roles.manage'].includes(feature)),
    )
    mockFindWithDecryption
      .mockResolvedValueOnce(visibleIds.map((id) => ({ id })))
      .mockResolvedValueOnce([])

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))

    expect(response.status).toBe(200)
    expect(mockResolveFeatureCheckContext).toHaveBeenCalledWith(
      expect.objectContaining({ requiredFeatures: ['customers.roles.view'] }),
    )
    expect(mockFindWithDecryption.mock.calls[0][2]).toEqual({
      tenant: 'tenant-1', deletedAt: null, id: { $in: visibleIds },
    })
    expect(mockFindWithDecryption.mock.calls[1][2]).toEqual({
      tenantId: 'tenant-1', organizationId: { $in: ['org-1', 'org-2', 'org-3'] }, deletedAt: null, isActive: true,
    })
  })

  it.each([
    { calendarIds: [], status: 403 },
    { calendarIds: ['org-2'], status: 200 },
  ])('ignores an empty legacy feature scope when calendar access is $calendarIds', async ({ calendarIds, status }) => {
    useAllOrganizationsScope(['org-1', 'org-2'], null)
    mockResolveFeatureCheckContext.mockResolvedValueOnce({
      organizationId: null,
      scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' },
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({
      unrestricted: false, filterOrganizationIds: () => calendarIds,
    })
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
      mockResolveAssignableStaffContext.mockRejectedValueOnce(new Error('Scope unavailable'))
    } else {
      useAllOrganizationsScope(null, null)
      mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: false })
      mockResolveFeatureCheckContext.mockRejectedValueOnce(new CrudHttpError(503, 'Scope unavailable'))
    }

    const { GET } = await import('../route')
    const response = await GET(new Request('http://localhost/api/staff/team-members/assignable'))

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('2')
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_unavailable' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
