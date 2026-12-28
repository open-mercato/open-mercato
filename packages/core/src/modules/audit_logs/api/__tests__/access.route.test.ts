/** @jest-environment node */
import { getAuthFromRequest as getAuthFromRequestMock } from '@open-mercato/shared/lib/auth/server'
import { resolveFeatureCheckContext as resolveFeatureCheckContextMock } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { describeReadScopeCharacterization } from './readScopeCharacterization'
import { GET } from '@open-mercato/core/modules/audit_logs/api/audit-logs/access/route'
import { accessLogListSchema } from '@open-mercato/core/modules/audit_logs/data/validators'

const mockRbac = { userHasAllFeatures: jest.fn(), resolveFeatureOrganizationAccess: jest.fn() }
const mockAccess = { list: jest.fn() }
const mockEm = {}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'accessLogService') return mockAccess
      if (token === 'em') return mockEm
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/audit_logs/api/audit-logs/display', () => ({
  loadAuditLogDisplayMaps: jest.fn(),
}))

function makeRequest(url: string) {
  return new Request(url, { method: 'GET' })
}

describe('GET /api/audit_logs/audit-logs/access', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
    const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: 'org-1',
      scope: { allowedIds: null },
    })
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({
      actors: { 'log-1': 'Alice' },
      tenants: { 'tenant-1': 'Tenant' },
      organizations: { 'org-1': 'Org' },
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockAccess.list.mockResolvedValue({
      items: [
        {
          id: 'log-1',
          resourceKind: 'auth.user',
          resourceId: 'user-42',
          accessType: 'view',
          actorUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          fieldsJson: ['email'],
          contextJson: { ip: '127.0.0.1' },
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })
  })

  it('returns 401 when unauthenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access'))
    expect(res.status).toBe(401)
  })

  it('returns list payload when authenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?page=2&pageSize=25'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.page).toBe(1)
    expect(data.items).toEqual([
      {
        id: 'log-1',
        resourceKind: 'auth.user',
        resourceId: 'user-42',
        accessType: 'view',
        actorUserId: 'user-1',
        actorUserName: 'Alice',
        tenantId: 'tenant-1',
        tenantName: 'Tenant',
        organizationId: 'org-1',
        organizationName: 'Org',
        fields: ['email'],
        context: { ip: '127.0.0.1' },
        createdAt: '2024-01-01T00:00:00.000Z',
      },
    ])
    expect(data.canViewTenant).toBe(false)
    expect(data.retention).toEqual({
      coreRetentionDays: 7,
      nonCoreRetentionHours: 8,
      coreResourceKinds: ['auth.user', 'auth.role'],
    })
    expect(data.retention.rotateIntervalMs).toBeUndefined()
    expect(mockAccess.list).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      actorUserId: 'user-1',
      page: 2,
      pageSize: 25,
    }))
  })

  it('reflects configured access log retention env overrides without exposing rotateIntervalMs', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const prevDays = process.env.AUDIT_LOGS_CORE_RETENTION_DAYS
    const prevHours = process.env.AUDIT_LOGS_NON_CORE_RETENTION_HOURS
    const prevExtra = process.env.AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA
    process.env.AUDIT_LOGS_CORE_RETENTION_DAYS = '14'
    process.env.AUDIT_LOGS_NON_CORE_RETENTION_HOURS = '24'
    process.env.AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA = 'ai_assistant.mcp_tool_call, catalog.product'
    try {
      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.retention).toEqual({
        coreRetentionDays: 14,
        nonCoreRetentionHours: 24,
        coreResourceKinds: ['auth.user', 'auth.role', 'ai_assistant.mcp_tool_call', 'catalog.product'],
      })
      expect(data.retention.rotateIntervalMs).toBeUndefined()
    } finally {
      if (prevDays === undefined) delete process.env.AUDIT_LOGS_CORE_RETENTION_DAYS
      else process.env.AUDIT_LOGS_CORE_RETENTION_DAYS = prevDays
      if (prevHours === undefined) delete process.env.AUDIT_LOGS_NON_CORE_RETENTION_HOURS
      else process.env.AUDIT_LOGS_NON_CORE_RETENTION_HOURS = prevHours
      if (prevExtra === undefined) delete process.env.AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA
      else process.env.AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA = prevExtra
    }
  })

  it('returns 400 (not 500) when a filter fails uuid validation', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const parsed = accessLogListSchema.safeParse({ actorUserId: 'not-a-uuid' })
    if (parsed.success) throw new Error('expected accessLogListSchema to reject a non-uuid actorUserId')
    mockAccess.list.mockRejectedValueOnce(parsed.error)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorUserId=not-a-uuid'))
    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error).toBe('Validation failed')
  })

  // Regression for issue #3818 — the access-log route accepted a caller-supplied
  // `actorUserId` override without confirming it belongs to the caller's tenant. Requiring
  // a resolved tenant (or an explicit superadmin) before listing closes that override
  // together with the unscoped read described in #3817.
  //
  // Null, omitted and empty-string tenant are all exercised: `.ai/lessons.md` (2026-07-11)
  // records that covering only explicit null misses the omitted-scope path.
  const tenantlessAuthContexts: Array<[string, Record<string, unknown>]> = [
    ['explicit null tenantId', { sub: 'user-1', tenantId: null, orgId: null }],
    ['omitted tenantId', { sub: 'user-1', orgId: null }],
    ['empty-string tenantId', { sub: 'user-1', tenantId: '', orgId: null }],
  ]

  describe.each(tenantlessAuthContexts)('tenant-less non-superadmin caller (%s)', (_label, authContext) => {
    it('is rejected with 403 before the access-log service is reached', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue(authContext)
      mockRbac.userHasAllFeatures.mockResolvedValue(true)

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access'))

      expect(res.status).toBe(403)
      expect(mockAccess.list).not.toHaveBeenCalled()
    })

    it('rejects a foreign actorUserId override instead of serving it', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue(authContext)
      mockRbac.userHasAllFeatures.mockResolvedValue(true)

      const res = await GET(
        makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorUserId=11111111-1111-4111-8111-111111111111'),
      )

      expect(res.status).toBe(403)
      expect(mockAccess.list).not.toHaveBeenCalled()
    })
  })

  it('preserves the intentional cross-tenant read for a tenant-less superadmin', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
      isSuperAdmin: true,
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access'))

    expect(res.status).toBe(200)
    expect(mockAccess.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: undefined }))
  })

  it('leaves a tenant-scoped caller tenant-filtered as before', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access'))

    expect(res.status).toBe(200)
    expect(mockAccess.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }))
  })
})

describe('GET /api/audit_logs/audit-logs/access actor scope and organization scoping', () => {
  const viewerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const otherActorId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const orgA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const orgB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const tenantAuth = { sub: viewerId, tenantId: 'tenant-1', orgId: null }

  async function arrange(options: {
    auth?: Record<string, unknown>
    canViewTenant: boolean
    organizationId: string | null
    allowedIds: string[] | null
  }) {
    jest.clearAllMocks()
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(options.auth ?? tenantAuth)
    const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: options.organizationId,
      scope: { allowedIds: options.allowedIds },
    })
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(options.canViewTenant)
    mockAccess.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 })
  }

  function listQuery(): Record<string, unknown> {
    return mockAccess.list.mock.calls[0][0] as Record<string, unknown>
  }

  it('keeps the caller-only default when actorScope is omitted, even for tenant auditors', async () => {
    await arrange({ canViewTenant: true, organizationId: orgA, allowedIds: null })
    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access'))
    expect(res.status).toBe(200)
    expect(listQuery().actorUserId).toBe(viewerId)
  })

  it('ignores actorScope=all for callers without audit_logs.view_tenant', async () => {
    await arrange({ canViewTenant: false, organizationId: orgA, allowedIds: [orgA] })
    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorScope=all'))
    expect(res.status).toBe(200)
    expect(listQuery().actorUserId).toBe(viewerId)
    expect(listQuery().organizationIds).toBeUndefined()
  })

  it('lists every actor within the tenant and organization for tenant auditors with actorScope=all', async () => {
    await arrange({ canViewTenant: true, organizationId: orgA, allowedIds: [orgA, orgB] })
    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorScope=all'))
    expect(res.status).toBe(200)
    expect(listQuery()).toEqual(expect.objectContaining({ tenantId: 'tenant-1', organizationId: orgA, actorUserId: undefined }))
  })

  it('restricts a widened read to the visible organizations when no organization is selected', async () => {
    await arrange({ canViewTenant: true, organizationId: null, allowedIds: [orgA, orgB] })
    await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorScope=all'))
    expect(listQuery()).toEqual(expect.objectContaining({ organizationId: undefined, organizationIds: [orgA, orgB], actorUserId: undefined }))
  })

  it('returns an empty page without reading (fail closed) when a restricted auditor sees no organizations', async () => {
    await arrange({ canViewTenant: true, organizationId: null, allowedIds: [] })
    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorScope=all'))
    expect(res.status).toBe(200)
    expect(mockAccess.list).not.toHaveBeenCalled()
    expect((await res.json()).items).toEqual([])
  })

  it('applies the same organization restriction to an explicit foreign actorUserId', async () => {
    await arrange({ canViewTenant: true, organizationId: null, allowedIds: [] })
    const res = await GET(makeRequest(`http://localhost/api/audit_logs/audit-logs/access?actorUserId=${otherActorId}`))
    expect(res.status).toBe(200)
    expect(mockAccess.list).not.toHaveBeenCalled()
  })

  it('restricts an own-entries read without an effective organization to the visible organizations (R4a)', async () => {
    await arrange({ canViewTenant: true, organizationId: null, allowedIds: [orgA] })
    await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access'))
    expect(listQuery()).toEqual(expect.objectContaining({ organizationId: orgA, actorUserId: viewerId }))
  })

  it('checks audit_logs.view_tenant against the organization actually queried', async () => {
    await arrange({ canViewTenant: false, organizationId: orgA, allowedIds: [orgA, orgB] })
    await GET(makeRequest(`http://localhost/api/audit_logs/audit-logs/access?organizationId=${orgB}&actorScope=all`))
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(
      viewerId,
      ['audit_logs.view_tenant'],
      { tenantId: 'tenant-1', organizationId: orgB },
    )
    expect(listQuery()).toEqual(expect.objectContaining({ organizationId: orgB, actorUserId: viewerId }))
  })

  it('does not let actorScope=all bypass the tenant-scope guard', async () => {
    await arrange({ auth: { sub: viewerId, tenantId: null, orgId: null }, canViewTenant: true, organizationId: null, allowedIds: null })
    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorScope=all'))
    expect(res.status).toBe(403)
    expect(mockAccess.list).not.toHaveBeenCalled()
  })

  it('keeps the intentional cross-tenant, all-actor read for a tenant-less superadmin that opts in', async () => {
    await arrange({ auth: { sub: viewerId, tenantId: null, orgId: null, isSuperAdmin: true }, canViewTenant: true, organizationId: null, allowedIds: null })
    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/access?actorScope=all'))
    expect(res.status).toBe(200)
    expect(listQuery()).toEqual(expect.objectContaining({ tenantId: undefined, actorUserId: undefined, organizationIds: undefined }))
  })
})

describeReadScopeCharacterization({
  label: 'GET /api/audit_logs/audit-logs/access',
  handler: GET,
  kind: 'access',
  path: 'access',
  service: mockAccess,
  rbac: mockRbac,
  setAuth: (auth) => {
    ;(getAuthFromRequestMock as jest.Mock).mockResolvedValue(auth)
  },
  setFeatureContext: (context) => {
    ;(resolveFeatureCheckContextMock as jest.Mock).mockResolvedValue(context)
  },
  listSchema: accessLogListSchema,
})
