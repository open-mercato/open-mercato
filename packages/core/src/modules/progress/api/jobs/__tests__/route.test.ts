/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockCreateJob = jest.fn()
const mockResolveForRequest = jest.fn()
const mockFindAndCount = jest.fn()
const mockGetJob = jest.fn()
const mockUpdateProgress = jest.fn()
const mockCancelJob = jest.fn()
const mockGetActiveJobs = jest.fn()
const mockGetRecentlyCompletedJobs = jest.fn()
const mockMarkStaleJobsFailed = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()
const mockResolveFeatureScopedOrganizationIds = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(() => mockCreateRequestContainer()),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...args),
  resolveFeatureScopedOrganizationIds: (...args: unknown[]) => mockResolveFeatureScopedOrganizationIds(...args),
}))

type RouteModule = typeof import('../route')
let postHandler: RouteModule['POST']
let listHandler: RouteModule['GET']
let activeHandler: typeof import('../../active/route')['GET']
let detailGetHandler: typeof import('../[id]/route')['GET']
let detailPutHandler: typeof import('../[id]/route')['PUT']
let detailDeleteHandler: typeof import('../[id]/route')['DELETE']
let metadata: RouteModule['metadata']
let activeMetadata: typeof import('../../active/route')['metadata']
let detailMetadata: typeof import('../[id]/route')['metadata']

beforeAll(async () => {
  const routeModule = await import('../route')
  const activeRouteModule = await import('../../active/route')
  const detailRouteModule = await import('../[id]/route')
  postHandler = routeModule.POST
  listHandler = routeModule.GET
  activeHandler = activeRouteModule.GET
  detailGetHandler = detailRouteModule.GET
  detailPutHandler = detailRouteModule.PUT
  detailDeleteHandler = detailRouteModule.DELETE
  metadata = routeModule.metadata
  activeMetadata = activeRouteModule.metadata
  detailMetadata = detailRouteModule.metadata
})

describe('progress jobs route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { findAndCount: mockFindAndCount }
        if (token === 'organizationScopeService') return { resolveForRequest: mockResolveForRequest }
        if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
        if (token === 'progressService') {
          return {
            createJob: mockCreateJob,
            getJob: mockGetJob,
            updateProgress: mockUpdateProgress,
            cancelJob: mockCancelJob,
            getActiveJobs: mockGetActiveJobs,
            getRecentlyCompletedJobs: mockGetRecentlyCompletedJobs,
            markStaleJobsFailed: mockMarkStaleJobsFailed,
          }
        }
        throw new Error(`Unexpected token: ${token}`)
      },
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
    })
    mockFindAndCount.mockResolvedValue([[], 0])
    mockCreateJob.mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111' })
    mockGetJob.mockResolvedValue(null)
    mockUpdateProgress.mockResolvedValue({ progressPercent: 25 })
    mockCancelJob.mockResolvedValue({ id: 'job-1' })
    mockGetActiveJobs.mockResolvedValue([])
    mockGetRecentlyCompletedJobs.mockResolvedValue([])
    mockMarkStaleJobsFailed.mockResolvedValue(0)
    mockUserHasAllFeatures.mockResolvedValue(false)
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue([])
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: 'org-1',
      scope: { tenantId: 'tenant-1' },
    })
  })

  it('requires progress.view for progress read routes', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['progress.view'] })
    expect(activeMetadata.GET).toEqual({ requireAuth: true, requireFeatures: ['progress.view'] })
    expect(detailMetadata.GET).toEqual({ requireAuth: true, requireFeatures: ['progress.view'] })
  })

  it('keeps mutating progress routes on their action-specific features', () => {
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['progress.create'] })
    expect(detailMetadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['progress.update'] })
    expect(detailMetadata.DELETE).toEqual({ requireAuth: true, requireFeatures: ['progress.cancel'] })
  })

  it('creates a progress job', async () => {
    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toEqual({ id: '11111111-1111-4111-8111-111111111111' })
    expect(mockCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'export' }),
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        organizationIds: ['org-1'],
        userId: 'user-1',
      },
    )
  })

  it('pins and normalizes the authenticated tenant for request scope resolution', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: ' tenant-1 ',
      orgId: 'org-1',
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: ' tenant-1 ',
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
    })

    const response = await listHandler(new Request('http://localhost/api/progress/jobs'))

    expect(response.status).toBe(200)
    expect(mockResolveForRequest).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }))
    expect(mockFindAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1' }),
      expect.anything(),
    )
  })

  it('keeps an orgless non-superadmin inside the finite scope resolved for the request', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: false,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-2',
      filterIds: ['org-2', 'org-2-child'],
      allowedIds: ['org-2', 'org-2-child'],
    })

    const response = await listHandler(new Request('http://localhost/api/progress/jobs'))

    expect(response.status).toBe(200)
    expect(mockFindAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-2', 'org-2-child'] },
      }),
      expect.anything(),
    )
  })

  it('rejects tenant-wide creation for finite orgless access without a selected organization', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: false,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-1', 'org-2'],
      allowedIds: ['org-1', 'org-2'],
    })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mockCreateJob).not.toHaveBeenCalled()
  })

  it('preserves canonical superadmin creation without an organization target', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: true,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'maintenance', name: 'Tenant maintenance' }),
    }))

    expect(response.status).toBe(201)
    expect(mockCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'maintenance' }),
      {
        tenantId: 'tenant-1',
        organizationId: null,
        organizationIds: null,
        userId: 'superadmin-1',
      },
    )
  })

  it('does not fall back to raw home auth.orgId when "All organizations" is selected', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isSuperAdmin: true,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_org=__all__',
      },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(201)
    expect(mockResolveForRequest).toHaveBeenCalledTimes(1)
    expect(mockCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'export' }),
      {
        tenantId: 'tenant-1',
        organizationId: null,
        organizationIds: null,
        userId: 'superadmin-1',
      },
    )
  })

  it('does not default to home organization when a superadmin switched to another tenant without an org cookie', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-2',
      actorTenantId: 'tenant-1',
      orgId: 'tenant-1-home-org',
      isSuperAdmin: true,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-2',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_tenant=tenant-2',
      },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(201)
    expect(mockResolveForRequest).toHaveBeenCalledTimes(1)
    expect(mockCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'export' }),
      {
        tenantId: 'tenant-2',
        organizationId: null,
        organizationIds: null,
        userId: 'superadmin-1',
      },
    )
  })

  it.each([
    ['absent om_selected_org cookie', undefined],
    ['blank om_selected_org cookie', 'om_selected_org='],
  ])('targets the verified home organization for a same-tenant superadmin with %s', async (_label, cookie) => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: cookie ? null : 'org-1',
      ...(cookie ? { actorOrgId: 'org-1' } : {}),
      isSuperAdmin: true,
    })
    mockResolveForRequest
      .mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      .mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: null,
      })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(201)
    expect(mockResolveForRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
    }))
    expect(mockCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'export' }),
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        organizationIds: ['org-1'],
        userId: 'superadmin-1',
      },
    )
  })

  it('keeps organizationId=null when the superadmin home organization cannot be verified in the tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: 'deleted-home-org',
      isSuperAdmin: true,
    })
    mockResolveForRequest
      .mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      .mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: [],
        allowedIds: null,
        selectionRejected: true,
      })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(201)
    expect(mockCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'export' }),
      {
        tenantId: 'tenant-1',
        organizationId: null,
        organizationIds: null,
        userId: 'superadmin-1',
      },
    )
  })

  it('rejects finite-scope creation without a selected organization even when auth.orgId is set', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isSuperAdmin: false,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-1', 'org-2'],
      allowedIds: ['org-1', 'org-2'],
    })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mockCreateJob).not.toHaveBeenCalled()
  })

  it.each([
    [
      'fallback org scope',
      { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], selectionRejected: true },
    ],
    [
      'narrowed empty filterIds with non-empty allowedIds',
      { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: ['org-1'], selectionRejected: true },
    ],
    [
      'malformed selection for unrestricted caller',
      { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: null, selectionRejected: true },
    ],
  ])('returns 422 organization_selection_invalid and expires om_selected_org on GET when selectionRejected is true (%s)', async (_label, scope) => {
    mockResolveForRequest.mockResolvedValue(scope)

    const response = await listHandler(new Request('http://localhost/api/progress/jobs'))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      code: 'organization_selection_invalid',
      error: expect.any(String),
    })
    expect(response.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it.each([
    [
      'fallback org scope',
      { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], selectionRejected: true },
    ],
    [
      'narrowed empty filterIds with non-empty allowedIds',
      { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: ['org-1'], selectionRejected: true },
    ],
    [
      'malformed selection for unrestricted caller',
      { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: null, selectionRejected: true },
    ],
  ])('returns 422 organization_selection_invalid without clearing cookie on POST when selectionRejected is true (%s)', async (_label, scope) => {
    mockResolveForRequest.mockResolvedValue(scope)

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      code: 'organization_selection_invalid',
      error: expect.any(String),
    })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockCreateJob).not.toHaveBeenCalled()
  })

  it('preserves empty 200 on GET and 403 on POST for explicitly empty allowedIds even when selectionRejected is true', async () => {
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      selectionRejected: true,
    })

    const getRes = await listHandler(new Request('http://localhost/api/progress/jobs'))
    expect(getRes.status).toBe(200)
    await expect(getRes.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    })
    expect(getRes.headers.get('set-cookie')).toBeNull()

    const postRes = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))
    expect(postRes.status).toBe(403)
    await expect(postRes.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(mockFindAndCount).not.toHaveBeenCalled()
    expect(mockCreateJob).not.toHaveBeenCalled()
  })

  it('returns 403 on POST for an explicit finite deny-all scope without selectionRejected', async () => {
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mockCreateJob).not.toHaveBeenCalled()
  })

  it('returns 403 on POST when selectedId is outside allowedIds or filterIds', async () => {
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-outside',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
    })

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mockCreateJob).not.toHaveBeenCalled()
  })

  it('returns an empty list for an explicit finite deny-all scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: false,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const response = await listHandler(new Request('http://localhost/api/progress/jobs'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    })
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('re-resolves organization access on a fresh request after revocation', async () => {
    mockResolveForRequest
      .mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
      })
      .mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })

    const beforeRevocation = await listHandler(new Request('http://localhost/api/progress/jobs'))
    const afterRevocation = await listHandler(new Request('http://localhost/api/progress/jobs'))

    expect(beforeRevocation.status).toBe(200)
    expect(afterRevocation.status).toBe(200)
    expect(mockResolveForRequest).toHaveBeenCalledTimes(2)
    expect(mockResolveForRequest.mock.calls[0][0].request).not.toBe(mockResolveForRequest.mock.calls[1][0].request)
    expect(mockFindAndCount).toHaveBeenCalledTimes(1)
  })

  it('preserves canonical superadmin tenant-wide list access', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: true,
    })
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    await listHandler(new Request('http://localhost/api/progress/jobs'))

    const filter = mockFindAndCount.mock.calls[0][1]
    expect(filter).toMatchObject({ tenantId: 'tenant-1' })
    expect(filter).not.toHaveProperty('organizationId')
  })

  it.each([
    ['', { createdAt: 'DESC', id: 'DESC' }],
    ['?sortDir=asc', { createdAt: 'DESC', id: 'DESC' }],
    ['?sortField=createdAt&sortDir=asc', { createdAt: 'ASC', id: 'ASC' }],
    ['?sortField=startedAt&sortDir=desc', { startedAt: 'DESC', id: 'DESC' }],
    ['?sortField=finishedAt&sortDir=asc', { finishedAt: 'ASC', id: 'ASC' }],
  ])('breaks sort ties by id so offset pages stay stable (%s)', async (query, expectedOrderBy) => {
    await listHandler(new Request(`http://localhost/api/progress/jobs${query}`))

    const options = mockFindAndCount.mock.calls[0][2]
    expect(options.orderBy).toEqual(expectedOrderBy)
    expect(Object.keys(options.orderBy)).toEqual(Object.keys(expectedOrderBy))
  })

  it('returns same-organization detail and passes the finite scope to the service', async () => {
    mockGetJob.mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222',
      jobType: 'export',
      name: 'Export',
      status: 'running',
      progressPercent: 10,
      processedCount: 1,
      totalCount: 10,
      cancellable: true,
      createdAt: new Date('2026-10-04T00:00:00.000Z'),
      updatedAt: new Date('2026-10-04T00:00:00.000Z'),
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    const response = await detailGetHandler(
      new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222'),
      { params: { id: '22222222-2222-4222-8222-222222222222' } },
    )

    expect(response.status).toBe(200)
    expect(mockGetJob).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      organizationIds: ['org-1'],
      userId: 'user-1',
    })
  })

  it('never returns internal job meta from the detail or active routes', async () => {
    const internal = { __importResume: { cursor: 'q=from:(alice@example.com)' } }
    const job = {
      id: '22222222-2222-4222-8222-222222222222',
      jobType: 'communication_channels.channel.import_history',
      name: 'Import history',
      status: 'running',
      progressPercent: 10,
      processedCount: 1,
      totalCount: 10,
      cancellable: true,
      startedByUserId: 'user-1',
      meta: { channelId: 'channel-1', ...internal },
      createdAt: new Date('2026-10-04T00:00:00.000Z'),
      updatedAt: new Date('2026-10-04T00:00:00.000Z'),
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }
    mockGetJob.mockResolvedValue(job)
    mockGetActiveJobs.mockResolvedValue([job])
    mockGetRecentlyCompletedJobs.mockResolvedValue([{ ...job, id: 'recent', status: 'failed' }])
    mockUserHasAllFeatures.mockResolvedValue(false)
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue([])

    const detail = await detailGetHandler(
      new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222'),
      { params: { id: '22222222-2222-4222-8222-222222222222' } },
    )
    const detailBody = await detail.json()
    expect(detail.status).toBe(200)
    expect(detailBody.meta).toEqual({ channelId: 'channel-1' })

    const active = await activeHandler(new Request('http://localhost/api/progress/active', { headers: { cookie: 'om_selected_org=org-1' } }))
    const activeBody = await active.json()
    expect(active.status).toBe(200)
    expect(activeBody.active).toHaveLength(1)
    expect(activeBody.recentlyCompleted).toHaveLength(1)
    for (const listed of [...activeBody.active, ...activeBody.recentlyCompleted]) {
      expect(listed.meta).toEqual({ channelId: 'channel-1' })
    }
    expect(JSON.stringify([detailBody, activeBody])).not.toContain('alice@example.com')
  })

  it('drops internal meta keys a client sends when creating or updating a job', async () => {
    mockCreateJob.mockResolvedValue({ id: 'job-1' })
    const created = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=org-1' },
      body: JSON.stringify({ jobType: 'export', name: 'Export', meta: { source: 'ui', __importResume: { cursor: 'forged' } } }),
    }))
    expect(created.status).toBe(201)
    expect(mockCreateJob.mock.calls[0][0].meta).toEqual({ source: 'ui' })

    mockGetJob.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', status: 'running', startedByUserId: 'user-1', organizationId: 'org-1', tenantId: 'tenant-1' })
    mockUpdateProgress.mockResolvedValue({ progressPercent: 5 })
    const updated = await detailPutHandler(new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ processedCount: 1, meta: { step: 'two', __importResume: { cursor: 'forged' } } }),
    }), { params: { id: '22222222-2222-4222-8222-222222222222' } })
    expect(updated.status).toBe(200)
    expect(mockUpdateProgress.mock.calls[0][1]).toEqual(expect.objectContaining({ processedCount: 1, meta: { step: 'two' } }))
  })

  it('returns a non-disclosing 404 for a job outside the resolved organization scope', async () => {
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-2',
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
    })

    const response = await detailGetHandler(
      new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222'),
      { params: { id: '22222222-2222-4222-8222-222222222222' } },
    )

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Not found' })
    expect(mockGetJob).toHaveBeenCalledWith(
      '22222222-2222-4222-8222-222222222222',
      expect.objectContaining({ organizationIds: ['org-2'] }),
    )
  })

  it('denies detail mutations when an explicit organization selection was rejected', async () => {
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
      selectionRejected: true,
    })

    const response = await detailPutHandler(
      new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ processedCount: 2 }),
      }),
      { params: { id: '22222222-2222-4222-8222-222222222222' } },
    )

    expect(response.status).toBe(404)
    expect(mockGetJob).not.toHaveBeenCalled()
    expect(mockUpdateProgress).not.toHaveBeenCalled()
  })

  it('cancels an allowed selected-organization job with the resolved scope', async () => {
    mockGetJob.mockResolvedValue({ id: 'job-1', startedByUserId: 'user-1', organizationId: 'org-1' })

    const response = await detailDeleteHandler(
      new Request('http://localhost/api/progress/jobs/job-1', { method: 'DELETE' }),
      { params: { id: 'job-1' } },
    )

    expect(response.status).toBe(200)
    expect(mockCancelJob).toHaveBeenCalledWith('job-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      organizationIds: ['org-1'],
      userId: 'user-1',
    })
  })

  describe('job ownership on update and cancel', () => {
    const putRequest = () => new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ processedCount: 5 }),
    })
    const deleteRequest = () => new Request('http://localhost/api/progress/jobs/job-1', { method: 'DELETE' })

    it('hides another user\'s job from PUT when the caller lacks progress.manage', async () => {
      mockGetJob.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', startedByUserId: 'owner-1', organizationId: 'org-1' })

      const response = await detailPutHandler(putRequest(), { params: { id: '22222222-2222-4222-8222-222222222222' } })

      expect(response.status).toBe(404)
      await expect(response.json()).resolves.toEqual({ error: 'Not found' })
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['progress.manage'], {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(mockUpdateProgress).not.toHaveBeenCalled()
    })

    it('refuses to cancel another user\'s job when the caller lacks progress.manage', async () => {
      mockGetJob.mockResolvedValue({ id: 'job-1', startedByUserId: 'owner-1', organizationId: 'org-1' })

      const response = await detailDeleteHandler(deleteRequest(), { params: { id: 'job-1' } })

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: 'Cannot cancel this job' })
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['progress.manage'], {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(mockCancelJob).not.toHaveBeenCalled()
    })

    it('treats a job without a recorded starter as not owned by the caller', async () => {
      mockGetJob.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', startedByUserId: null, organizationId: 'org-1' })

      const updateResponse = await detailPutHandler(putRequest(), { params: { id: '22222222-2222-4222-8222-222222222222' } })
      const deleteResponse = await detailDeleteHandler(deleteRequest(), { params: { id: '22222222-2222-4222-8222-222222222222' } })

      expect(updateResponse.status).toBe(404)
      expect(deleteResponse.status).toBe(400)
      expect(mockUpdateProgress).not.toHaveBeenCalled()
      expect(mockCancelJob).not.toHaveBeenCalled()
    })

    it('lets the job owner update and cancel without a progress.manage lookup', async () => {
      mockGetJob.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', startedByUserId: 'user-1', organizationId: 'org-1' })

      const updateResponse = await detailPutHandler(putRequest(), { params: { id: '22222222-2222-4222-8222-222222222222' } })
      const deleteResponse = await detailDeleteHandler(deleteRequest(), { params: { id: '22222222-2222-4222-8222-222222222222' } })

      expect(updateResponse.status).toBe(200)
      expect(deleteResponse.status).toBe(200)
      expect(mockUpdateProgress).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', { processedCount: 5 }, expect.objectContaining({ userId: 'user-1' }))
      expect(mockCancelJob).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', expect.objectContaining({ userId: 'user-1' }))
      expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    })

    it('lets a progress.manage holder update and cancel another user\'s job', async () => {
      mockGetJob.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', startedByUserId: 'owner-1', organizationId: 'org-1' })
      mockUserHasAllFeatures.mockResolvedValue(true)

      const updateResponse = await detailPutHandler(putRequest(), { params: { id: '22222222-2222-4222-8222-222222222222' } })
      const deleteResponse = await detailDeleteHandler(deleteRequest(), { params: { id: '22222222-2222-4222-8222-222222222222' } })

      expect(updateResponse.status).toBe(200)
      expect(deleteResponse.status).toBe(200)
      expect(mockUpdateProgress).toHaveBeenCalledTimes(1)
      expect(mockCancelJob).toHaveBeenCalledTimes(1)
    })

    it('checks progress.manage against the job organization, including a tenant-level job', async () => {
      mockGetJob.mockResolvedValue({ id: 'job-1', startedByUserId: 'owner-1', organizationId: null })
      mockUserHasAllFeatures.mockResolvedValue(true)

      const response = await detailDeleteHandler(deleteRequest(), { params: { id: 'job-1' } })

      expect(response.status).toBe(200)
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['progress.manage'], {
        tenantId: 'tenant-1',
        organizationId: null,
      })
    })

    it('keeps the documented 400 when the owner\'s job cannot be cancelled', async () => {
      mockGetJob.mockResolvedValue({ id: 'job-1', startedByUserId: 'user-1', organizationId: 'org-1' })
      mockCancelJob.mockRejectedValueOnce(new Error('[internal] Job job-1 is not cancellable'))

      const response = await detailDeleteHandler(deleteRequest(), { params: { id: 'job-1' } })

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: 'Cannot cancel this job' })
      expect(mockCancelJob).toHaveBeenCalledTimes(1)
    })

    it('keeps the documented 400 for cancelling an unknown job id', async () => {
      mockGetJob.mockResolvedValue(null)

      const response = await detailDeleteHandler(deleteRequest(), { params: { id: 'job-1' } })

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: 'Cannot cancel this job' })
      expect(mockCancelJob).not.toHaveBeenCalled()
    })

    it('keeps the documented 400 when the job lookup rejects for a malformed id', async () => {
      mockGetJob.mockRejectedValueOnce(new Error('[internal] invalid input syntax for type uuid: "not-a-uuid"'))

      const response = await detailDeleteHandler(
        new Request('http://localhost/api/progress/jobs/not-a-uuid', { method: 'DELETE' }),
        { params: { id: 'not-a-uuid' } },
      )

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: 'Cannot cancel this job' })
      expect(mockCancelJob).not.toHaveBeenCalled()
    })
  })

  it('answers a malformed id on GET with the not-found 404 without reaching the uuid column', async () => {
    mockGetJob.mockRejectedValue(new Error('[internal] invalid input syntax for type uuid: "not-a-uuid"'))

    const response = await detailGetHandler(
      new Request('http://localhost/api/progress/jobs/not-a-uuid'),
      { params: { id: 'not-a-uuid' } },
    )

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Not found' })
    expect(mockGetJob).not.toHaveBeenCalled()
  })

  it('answers a malformed id on PUT with the not-found 404 without reaching the uuid column', async () => {
    mockGetJob.mockRejectedValue(new Error('[internal] invalid input syntax for type uuid: "not-a-uuid"'))

    const response = await detailPutHandler(
      new Request('http://localhost/api/progress/jobs/not-a-uuid', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ processedCount: 5 }),
      }),
      { params: { id: 'not-a-uuid' } },
    )

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Not found' })
    expect(mockGetJob).not.toHaveBeenCalled()
    expect(mockUpdateProgress).not.toHaveBeenCalled()
  })

  it('still looks up an uppercase uuid on GET and PUT', async () => {
    const uppercaseId = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D'
    mockGetJob.mockResolvedValue(null)

    const getResponse = await detailGetHandler(
      new Request(`http://localhost/api/progress/jobs/${uppercaseId}`),
      { params: { id: uppercaseId } },
    )
    const putResponse = await detailPutHandler(
      new Request(`http://localhost/api/progress/jobs/${uppercaseId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ processedCount: 5 }),
      }),
      { params: { id: uppercaseId } },
    )

    expect(getResponse.status).toBe(404)
    expect(putResponse.status).toBe(404)
    expect(mockGetJob).toHaveBeenCalledTimes(2)
    expect(mockGetJob).toHaveBeenNthCalledWith(1, uppercaseId, expect.objectContaining({ tenantId: 'tenant-1' }))
    expect(mockGetJob).toHaveBeenNthCalledWith(2, uppercaseId, expect.objectContaining({ tenantId: 'tenant-1' }))
  })

  describe('active job visibility and cancellation capabilities', () => {
    const ownJob = {
      id: 'owned',
      jobType: 'export',
      name: 'Own export',
      status: 'running',
      cancellable: true,
      startedByUserId: 'user-1',
      organizationId: 'org-1',
    }

    it.each([
      { cancel: false, manage: false, own: false, other: false },
      { cancel: false, manage: true, own: false, other: false },
      { cancel: true, manage: false, own: true, other: false },
      { cancel: true, manage: true, own: true, other: true },
    ])('uses cancel=$cancel and manage=$manage grants with job ownership', async ({ cancel, manage, own, other }) => {
      mockGetActiveJobs.mockResolvedValue([
        ownJob,
        { ...ownJob, id: 'other', startedByUserId: 'user-2' },
        { ...ownJob, id: 'system', startedByUserId: null },
        { ...ownJob, id: 'non-cancellable', cancellable: false },
      ])
      mockGetRecentlyCompletedJobs.mockResolvedValue([
        { ...ownJob, id: 'owned-recent', status: 'failed' },
        { ...ownJob, id: 'other-recent', status: 'completed', startedByUserId: 'user-2' },
        { ...ownJob, id: 'system-recent', status: 'completed', startedByUserId: null },
      ])
      mockUserHasAllFeatures.mockImplementation(async (_userId, features: string[]) =>
        features.includes('progress.cancel') ? cancel : manage,
      )

      mockResolveFeatureScopedOrganizationIds.mockResolvedValue(manage ? ['org-1'] : [])

      const request = new Request('http://localhost/api/progress/active', {
        headers: { cookie: 'om_selected_org=org-1' },
      })
      const response = await activeHandler(request)
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      expect(body.active).toEqual([
        expect.objectContaining({ id: 'owned', cancellable: true, canCancel: own }),
        ...(manage ? [
          expect.objectContaining({ id: 'other', cancellable: true, canCancel: other }),
          expect.objectContaining({ id: 'system', cancellable: true, canCancel: other }),
        ] : []),
        expect.objectContaining({ id: 'non-cancellable', cancellable: false, canCancel: false }),
      ])
      expect(body.recentlyCompleted.map((job: { id: string }) => job.id)).toEqual(
        manage ? ['owned-recent', 'other-recent', 'system-recent'] : ['owned-recent'],
      )
      expect(mockGetActiveJobs).toHaveBeenCalledWith(expect.objectContaining({
        listViewer: { userId: 'user-1', managedOrganizationIds: manage ? ['org-1'] : [], canManageWithoutOrganization: false },
      }))
      expect(mockResolveFeatureScopedOrganizationIds).toHaveBeenCalledTimes(1)
      expect(mockResolveFeatureScopedOrganizationIds).toHaveBeenCalledWith(expect.objectContaining({
        organizationIds: ['org-1'],
        requiredFeatures: ['progress.manage'],
      }))
      expect(mockGetRecentlyCompletedJobs).toHaveBeenCalledWith(mockGetActiveJobs.mock.calls[0][0])
      for (const job of body.active) expect(job).not.toHaveProperty('startedByUserId')
      expect(mockResolveFeatureCheckContext).toHaveBeenCalledWith(expect.objectContaining({
        requiredFeatures: detailMetadata.DELETE.requireFeatures,
        request: expect.any(Request),
      }))
      const cancelRequest: Request = mockResolveFeatureCheckContext.mock.calls[0][0].request
      expect(cancelRequest).not.toBe(request)
      expect(cancelRequest.headers.get('cookie')).toBe(request.headers.get('cookie'))
      expect(mockUserHasAllFeatures).toHaveBeenCalledTimes(cancel && manage ? 2 : 1)
      if (cancel && manage) {
        expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['progress.manage'], {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        })
      }
    })

    it('limits unrestricted organization scope to the organizations the caller manages or jobs they started', async () => {
      mockResolveForRequest.mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      mockResolveFeatureScopedOrganizationIds.mockResolvedValueOnce(['org-2'])
      mockGetActiveJobs.mockResolvedValue([
        { ...ownJob, cancellable: false },
        { ...ownJob, id: 'other-in-org-1', startedByUserId: 'user-2' },
        { ...ownJob, id: 'other-in-org-2', startedByUserId: 'user-2', organizationId: 'org-2', cancellable: false },
        { ...ownJob, id: 'own-without-org', organizationId: null, cancellable: false },
        { ...ownJob, id: 'system-without-org', organizationId: null, startedByUserId: null },
      ])

      const response = await activeHandler(new Request('http://localhost/api/progress/active'))
      const body = await response.json()
      expect(body.active.map((job: { id: string }) => job.id)).toEqual([
        'owned', 'other-in-org-2', 'own-without-org',
      ])
      expect(mockGetActiveJobs).toHaveBeenCalledWith(expect.objectContaining({
        listViewer: { userId: 'user-1', managedOrganizationIds: ['org-2'], canManageWithoutOrganization: false },
      }))
    })

    it('uses the cancellation scope even when the read scope includes more organizations', async () => {
      mockResolveForRequest.mockResolvedValueOnce({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: ['org-1', 'org-2'],
        allowedIds: ['org-1', 'org-2'],
      })
      mockGetActiveJobs.mockResolvedValue([
        ownJob,
        { ...ownJob, id: 'outside-cancel-scope', organizationId: 'org-2' },
      ])
      mockUserHasAllFeatures.mockResolvedValue(true)
      mockResolveFeatureScopedOrganizationIds.mockResolvedValue(null)

      const response = await activeHandler(new Request('http://localhost/api/progress/active'))
      expect((await response.json()).active).toEqual([
        expect.objectContaining({ id: 'owned', canCancel: true }),
        expect.objectContaining({ id: 'outside-cancel-scope', canCancel: false }),
      ])
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['progress.cancel'], {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    })

    it('offers no cancellation when an explicit organization selection was rejected', async () => {
      mockResolveForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        selectionRejected: true,
      })
      mockGetActiveJobs.mockResolvedValue([ownJob])
      mockUserHasAllFeatures.mockResolvedValue(true)

      const response = await activeHandler(new Request('http://localhost/api/progress/active'))
      expect((await response.json()).active).toEqual([expect.objectContaining({ id: 'owned', canCancel: false })])
      expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
      expect(mockResolveFeatureCheckContext).not.toHaveBeenCalled()
    })
  })

  it('returns an empty active payload without sweeping for explicit empty scope', async () => {
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const response = await activeHandler(new Request('http://localhost/api/progress/active'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ active: [], recentlyCompleted: [] })
    expect(mockMarkStaleJobsFailed).not.toHaveBeenCalled()
    expect(mockGetActiveJobs).not.toHaveBeenCalled()
  })

  it('fails closed without data calls when initial request scope resolves to another tenant', async () => {
    mockResolveForRequest.mockResolvedValue({
      tenantId: 'tenant-2',
      selectedId: 'org-2',
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
    })

    const listResponse = await listHandler(new Request('http://localhost/api/progress/jobs'))
    const activeResponse = await activeHandler(new Request('http://localhost/api/progress/active'))
    const detailResponse = await detailGetHandler(
      new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222'),
      { params: { id: '22222222-2222-4222-8222-222222222222' } },
    )
    const updateResponse = await detailPutHandler(
      new Request('http://localhost/api/progress/jobs/22222222-2222-4222-8222-222222222222', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ processedCount: 2 }),
      }),
      { params: { id: '22222222-2222-4222-8222-222222222222' } },
    )
    const deleteResponse = await detailDeleteHandler(
      new Request('http://localhost/api/progress/jobs/job-1', { method: 'DELETE' }),
      { params: { id: 'job-1' } },
    )
    const createResponse = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(listResponse.status).toBe(200)
    await expect(listResponse.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    })
    expect(activeResponse.status).toBe(200)
    await expect(activeResponse.json()).resolves.toEqual({ active: [], recentlyCompleted: [] })
    for (const response of [detailResponse, updateResponse, deleteResponse]) {
      expect(response.status).toBe(404)
      await expect(response.json()).resolves.toEqual({ error: 'Not found' })
    }
    expect(createResponse.status).toBe(403)
    await expect(createResponse.json()).resolves.toEqual({ error: 'Forbidden' })

    for (const [input] of mockResolveForRequest.mock.calls) {
      expect(input).toEqual(expect.objectContaining({
        auth: expect.objectContaining({ tenantId: 'tenant-1' }),
        request: expect.any(Request),
        tenantId: 'tenant-1',
      }))
    }
    expect(mockFindAndCount).not.toHaveBeenCalled()
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(mockGetJob).not.toHaveBeenCalled()
    expect(mockUpdateProgress).not.toHaveBeenCalled()
    expect(mockCancelJob).not.toHaveBeenCalled()
    expect(mockMarkStaleJobsFailed).not.toHaveBeenCalled()
    expect(mockGetActiveJobs).not.toHaveBeenCalled()
    expect(mockGetRecentlyCompletedJobs).not.toHaveBeenCalled()
  })

  it('does not leak the error message or stack in the 500 response (CWE-209)', async () => {
    const internalDetail = '/srv/app/internal at progress_jobs_pkey; connection tenant_secret'
    mockCreateJob.mockRejectedValueOnce(new Error(internalDetail))

    const response = await postHandler(new Request('http://localhost/api/progress/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobType: 'export', name: 'Export job' }),
    }))

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({ error: 'Failed to create progress job.' })
    expect(JSON.stringify(body)).not.toContain(internalDetail)
  })
})
