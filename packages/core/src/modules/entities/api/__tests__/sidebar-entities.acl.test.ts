/** @jest-environment node */

const mockEm = {
  find: jest.fn(),
}

const mockCache = {
  get: jest.fn(),
  set: jest.fn(),
}

const mockRbac = {
  loadAcl: jest.fn(),
}

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'cache') return mockCache
      if (key === 'rbacService') return mockRbac
      return null
    },
  })),
}))

import { GET, metadata } from '../sidebar-entities'

describe('GET /api/entities/sidebar-entities ACL and organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockCache.get.mockResolvedValue(null)
    mockCache.set.mockResolvedValue(undefined)
    mockEm.find.mockResolvedValue([
      {
        entityId: 'user:vendors',
        label: 'Vendors',
        accessRestricted: false,
      },
      {
        entityId: 'hr:salaries',
        label: 'Salaries',
        accessRestricted: true,
      },
    ])
    mockRbac.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['entities.records.view'],
      organizations: null,
    })
  })

  it('requires custom-entity record view access', () => {
    expect(metadata.GET).toEqual({
      requireAuth: true,
      requireFeatures: ['entities.records.view'],
    })
  })

  it('returns 401 when unauthenticated or missing tenantId', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const unauth = await GET(new Request('http://x/api/entities/sidebar-entities'))
    expect(unauth.status).toBe(401)

    mockGetAuthFromRequest.mockResolvedValueOnce({ sub: 'user-1', tenantId: null, orgId: 'org-1', isSuperAdmin: false })
    const noTenant = await GET(new Request('http://x/api/entities/sidebar-entities'))
    expect(noTenant.status).toBe(401)
  })

  it('hides restricted entities from a coarse records reader', async () => {
    const response = await GET(new Request('http://x/api/entities/sidebar-entities'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [{
        entityId: 'user:vendors',
        label: 'Vendors',
        href: '/backend/entities/user/user%3Avendors/records',
      }],
    })
    expect(mockRbac.loadAcl).toHaveBeenCalledWith('user-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('shows a restricted entity when its per-entity view feature is granted', async () => {
    mockRbac.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['entities.records.view', 'entities.records.hr:salaries.view'],
      organizations: null,
    })

    const response = await GET(new Request('http://x/api/entities/sidebar-entities'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          entityId: 'user:vendors',
          label: 'Vendors',
          href: '/backend/entities/user/user%3Avendors/records',
        },
        {
          entityId: 'hr:salaries',
          label: 'Salaries',
          href: '/backend/entities/user/hr%3Asalaries/records',
        },
      ],
    })
  })

  it('re-filters cached candidates for the current caller ACL', async () => {
    mockCache.get.mockResolvedValue({
      candidates: [{
        entityId: 'hr:salaries',
        label: 'Salaries',
        href: '/backend/entities/user/hr%3Asalaries/records',
        accessRestricted: true,
      }],
    })

    const response = await GET(new Request('http://x/api/entities/sidebar-entities'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [] })
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it('loads ACL against the authorized selected organization rather than home auth.orgId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: ['org-1', 'org-b'],
    })
    mockRbac.loadAcl.mockImplementation(async (_sub: string, opts: { organizationId: string | null }) => ({
      isSuperAdmin: false,
      features: opts.organizationId === 'org-1'
        ? ['entities.records.view', 'entities.records.hr:salaries.view']
        : ['entities.records.view'],
      organizations: ['org-1', 'org-b'],
    }))

    const response = await GET(new Request('http://x/api/entities/sidebar-entities', {
      headers: { cookie: 'om_selected_org=org-b' },
    }))

    expect(response.status).toBe(200)
    expect(mockRbac.loadAcl).toHaveBeenCalledWith('user-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-b',
    })
    await expect(response.json()).resolves.toEqual({
      items: [{
        entityId: 'user:vendors',
        label: 'Vendors',
        href: '/backend/entities/user/user%3Avendors/records',
      }],
    })
  })

  it('allows an org-less non-superadmin with a valid authorized organization scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'orgless-admin',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
    })

    const response = await GET(new Request('http://x/api/entities/sidebar-entities', {
      headers: { cookie: 'om_selected_org=org-b' },
    }))

    expect(response.status).toBe(200)
    expect(mockRbac.loadAcl).toHaveBeenCalledWith('orgless-admin', {
      tenantId: 'tenant-1',
      organizationId: 'org-b',
    })
  })

  it('returns 422 and expires om_selected_org when selectionRejected is true', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
      selectionRejected: true,
    })

    const response = await GET(new Request('http://x/api/entities/sidebar-entities', {
      headers: { cookie: 'om_selected_org=inaccessible-org' },
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      code: 'organization_selection_invalid',
    })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    expect(mockRbac.loadAcl).not.toHaveBeenCalled()
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing om_selected_org when selection is rejected by feature scope', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-1'],
      selectionRejected: true,
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)

    const response = await GET(new Request('http://x/api/entities/sidebar-entities', {
      headers: { cookie: 'om_selected_org=org-b' },
    }))

    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockRbac.loadAcl).not.toHaveBeenCalled()
  })

  it.each([
    ['empty allowedIds', { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: [] }],
    ['empty allowedIds even with selectionRejected', { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: [], selectionRejected: true }],
    ['empty filterIds', { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: ['org-1'] }],
    ['foreign tenant mismatch', { tenantId: 'tenant-2', selectedId: 'org-2', filterIds: ['org-2'], allowedIds: ['org-2'] }],
    ['selectedId outside allowedIds', { tenantId: 'tenant-1', selectedId: 'org-b', filterIds: ['org-b'], allowedIds: ['org-1'] }],
  ])('returns 403 for %s without querying RBAC or DB', async (_label, scope) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue(scope)

    const response = await GET(new Request('http://x/api/entities/sidebar-entities'))

    expect(response.status).toBe(403)
    expect(mockRbac.loadAcl).not.toHaveBeenCalled()
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it('evaluates ACL per scoped org for finite multi-org scope with null selectedId instead of leaking out-of-scope home grants', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-b', 'org-c'],
      allowedIds: ['org-b', 'org-c'],
    })
    mockRbac.loadAcl.mockImplementation(async (_sub: string, opts: { organizationId: string | null }) => ({
      isSuperAdmin: false,
      features: opts.organizationId === null || opts.organizationId === 'org-1'
        ? ['entities.records.view', 'entities.records.hr:salaries.view']
        : ['entities.records.view'],
      organizations: ['org-b', 'org-c'],
    }))

    const response = await GET(new Request('http://x/api/entities/sidebar-entities'))

    expect(response.status).toBe(200)
    expect(mockRbac.loadAcl).toHaveBeenCalledWith('user-1', { tenantId: 'tenant-1', organizationId: 'org-b' })
    expect(mockRbac.loadAcl).toHaveBeenCalledWith('user-1', { tenantId: 'tenant-1', organizationId: 'org-c' })
    expect(mockRbac.loadAcl).not.toHaveBeenCalledWith('user-1', { tenantId: 'tenant-1', organizationId: null })
    await expect(response.json()).resolves.toEqual({
      items: [{
        entityId: 'user:vendors',
        label: 'Vendors',
        href: '/backend/entities/user/user%3Avendors/records',
      }],
    })
  })
})
