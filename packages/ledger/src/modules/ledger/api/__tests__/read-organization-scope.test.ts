const mockFindAndCount = jest.fn()
const mockFindOne = jest.fn()
const mockResolveScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockGetAuthFromRequest = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: () => ({ findAndCount: mockFindAndCount, findOne: mockFindOne }),
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveScope(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: () => ({}),
}))

const routeLoaders = {
  'account-groups': () => import('../account-groups/route'),
  'account-types': () => import('../account-types/route'),
  accounts: () => import('../accounts/route'),
  'fiscal-periods': () => import('../fiscal-periods/route'),
  'journal-entries': () => import('../journal-entries/route'),
}

const DETAIL_ID = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  jest.resetAllMocks()
  mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  mockGetAuthFromRequest.mockResolvedValue({
    sub: 'user',
    tenantId: 'resolved-tenant',
    orgId: 'home-org',
  })
  mockFindAndCount.mockResolvedValue([[], 0])
})

describe.each(Object.entries(routeLoaders))('ledger %s read scope', (route, loadRoute) => {
  it.each(['', `?id=${DETAIL_ID}`])('uses the resolved tenant and every allowed organization for %s', async (query) => {
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: ['allowed-org', 'allowed-descendant'],
      allowedIds: ['allowed-org', 'allowed-descendant'],
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}${query}`))

    expect(response.status).toBe(200)
    expect(mockFindAndCount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: 'resolved-tenant',
      organizationId: { $in: ['allowed-org', 'allowed-descendant'] },
      ...(query ? { id: DETAIL_ID } : {}),
    }), expect.anything())
  })

  it('allows a non-superadmin without a home orgId when their role grants allowed organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user',
      tenantId: 'resolved-tenant',
      orgId: null,
    })
    mockResolveScope.mockResolvedValue({
      selectedId: 'allowed-org',
      tenantId: 'resolved-tenant',
      filterIds: ['allowed-org'],
      allowedIds: ['allowed-org'],
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}`))

    expect(response.status).toBe(200)
    expect(mockFindAndCount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: 'resolved-tenant',
      organizationId: { $in: ['allowed-org'] },
    }), expect.anything())
  })

  it('returns 401 when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}`))

    expect(response.status).toBe(401)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('returns 422 and clears om_selected_org cookie when selectionRejected is set', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: ['allowed-org'],
      allowedIds: ['allowed-org'],
      selectionRejected: true,
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}`))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('returns 422 and clears om_selected_org cookie when rejected by feature scope', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: [],
      allowedIds: ['allowed-org'],
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}`))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('returns an empty page without querying when authorization narrows to no organizations', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: [],
      allowedIds: [],
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}?page=2&pageSize=5`))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 0, page: 2, pageSize: 5, totalPages: 1 })
    expect(mockFindAndCount).not.toHaveBeenCalled()
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('returns an empty page without querying when allowedIds is empty even if filterIds is null', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: null,
      allowedIds: [],
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}`))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ items: [], total: 0 })
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('returns 403 when a non-superadmin scope resolves to a different tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user',
      tenantId: 'home-tenant',
      orgId: 'home-org',
    })
    mockResolveScope.mockResolvedValue({
      selectedId: 'allowed-org',
      tenantId: 'other-tenant',
      filterIds: ['allowed-org'],
      allowedIds: ['allowed-org'],
    })
    const { GET } = await loadRoute()

    const response = await GET(new Request(`http://localhost/api/ledger/${route}`))

    expect(response.status).toBe(403)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('allows tenant-wide reads only when the resolved scope is unrestricted', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'superadmin',
      tenantId: 'home-tenant',
      orgId: 'home-org',
      isSuperAdmin: true,
    })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: null,
      allowedIds: null,
    })
    const { GET } = await loadRoute()

    await GET(new Request(`http://localhost/api/ledger/${route}`))

    const [, where] = mockFindAndCount.mock.calls[0]
    expect(where).toHaveProperty('tenantId', 'resolved-tenant')
    expect(where).not.toHaveProperty('organizationId')
  })
})

it('looks up a journal filter period only within the resolved tenant and authorized organizations', async () => {
  mockResolveScope.mockResolvedValue({
    selectedId: null,
    tenantId: 'resolved-tenant',
    filterIds: ['allowed-org'],
    allowedIds: ['allowed-org'],
  })
  mockFindOne.mockResolvedValue(null)
  const { GET } = await routeLoaders['journal-entries']()

  const response = await GET(new Request(`http://localhost/api/ledger/journal-entries?periodId=${DETAIL_ID}`))

  expect(response.status).toBe(200)
  expect(mockFindOne).toHaveBeenCalledWith(expect.anything(), {
    id: DETAIL_ID,
    tenantId: 'resolved-tenant',
    organizationId: { $in: ['allowed-org'] },
    deletedAt: null,
  })
  expect(mockFindAndCount).not.toHaveBeenCalled()
})
