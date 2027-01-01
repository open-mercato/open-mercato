/** @jest-environment node */

import { GET } from '@open-mercato/core/modules/auth/api/roles/route'
import { Role, RoleAcl } from '@open-mercato/core/modules/auth/data/entities'

const mockGetAuthFromRequest = jest.fn()
const mockLoadAcl = jest.fn()
const mockLoadCustomFieldValues = jest.fn()
const mockLogCrudAccess = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)

const mockEm = {
  find: jest.fn(),
  findOne: jest.fn(),
  findAndCount: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { loadAcl: mockLoadAcl }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

type CapturedCrudOpts = { metadata: unknown; actions?: Record<string, any> } | null

// `var` so the binding is hoisted as `undefined` at the time jest.mock's
// factory closure runs during `roles/route.ts` import. `let`/`const`
// declarations stay in the TDZ until their source line executes, which
// would throw `Cannot access 'mockCapturedCrudOpts' before initialization`
// because makeCrudRoute is invoked at the route module's top level — before
// the test file's own top-level declarations run. The `mock` prefix also
// satisfies babel-plugin-jest-hoist's allow-list for variables referenced
// inside jest.mock factories.
var mockCapturedCrudOpts: CapturedCrudOpts

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: { metadata: unknown; actions?: Record<string, any> }) => {
    mockCapturedCrudOpts = opts as CapturedCrudOpts
    return {
      metadata: opts.metadata,
      POST: jest.fn(),
      PUT: jest.fn(),
      DELETE: jest.fn(),
    }
  }),
  logCrudAccess: jest.fn((args: unknown) => mockLogCrudAccess(args)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn((args: unknown) => mockLoadCustomFieldValues(args)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: jest.fn((scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope)),
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
}))

const actorTenantId = '123e4567-e89b-12d3-a456-426614174003'
const requestedTenantId = '123e4567-e89b-12d3-a456-426614174004'
const homeOrganizationId = '223e4567-e89b-12d3-a456-426614174003'
const authorizedOrganizationId = '223e4567-e89b-12d3-a456-426614174004'

function makeRequest(path = '/api/auth/roles') {
  return new Request(`http://localhost${path}`, { method: 'GET' })
}

describe('GET /api/auth/roles', () => {
  beforeEach(() => {
    mockGetAuthFromRequest.mockReset()
    mockLoadAcl.mockReset()
    mockEm.find.mockReset()
    mockEm.findOne.mockReset()
    mockEm.findAndCount.mockReset()
    mockEm.findOne.mockResolvedValue(null)
    mockLoadCustomFieldValues.mockReset()
    mockLogCrudAccess.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockContainer.resolve.mockClear()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: actorTenantId,
      orgId: homeOrganizationId,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValue({ isSuperAdmin: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: homeOrganizationId,
      filterIds: [homeOrganizationId],
      allowedIds: null,
      tenantId: actorTenantId,
    })
    mockEm.find.mockResolvedValue([])
    mockEm.findAndCount.mockResolvedValue([[], 0])
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockLogCrudAccess.mockResolvedValue(undefined)
  })

  test('returns an empty collection when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)

    const response = await GET(makeRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1 })
    expect(mockContainer.resolve).not.toHaveBeenCalled()
  })

  test('returns an empty collection for non-superadmin users without tenant context', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: '223e4567-e89b-12d3-a456-426614174003',
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: false })

    const response = await GET(makeRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('applies tenant-scoped filters and excludes superadmin roles for non-superadmin actor', async () => {
    mockEm.find
      .mockResolvedValueOnce([{ role: { id: '323e4567-e89b-12d3-a456-426614174050' } }])
      .mockResolvedValueOnce([])
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    await GET(makeRequest('/api/auth/roles?search=manager'))

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }

    expect(Array.isArray(where.$and)).toBe(true)
    expect(where.$and).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { name: { $ilike: '%manager%' } },
      { tenantId: actorTenantId },
      { name: { $ne: 'superadmin' } },
      { id: { $nin: ['323e4567-e89b-12d3-a456-426614174050'] } },
    ]))
    expect(mockEm.find).toHaveBeenNthCalledWith(
      1,
      RoleAcl,
      { tenantId: actorTenantId, isSuperAdmin: true, deletedAt: null },
      {},
    )
  })

  test('applies requested tenant scope for superadmin actor', async () => {
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockEm.findAndCount.mockResolvedValueOnce([[], 0])

    const response = await GET(makeRequest(`/api/auth/roles?tenantId=${requestedTenantId}&page=1&pageSize=20`))
    const body = await response.json()

    const where = mockEm.findAndCount.mock.calls[0][1] as { $and: Array<Record<string, unknown>> }
    expect(where.$and).toEqual(expect.arrayContaining([
      { deletedAt: null },
      { tenantId: requestedTenantId },
    ]))
    expect(where.$and).not.toEqual(expect.arrayContaining([{ name: { $ne: 'superadmin' } }]))
    expect(body.isSuperAdmin).toBe(true)
  })

  test.each([
    ['non-superadmin', false],
    ['superadmin', true],
  ])('pages roles oldest first with an id tiebreak for %s actor', async (_label, isSuperAdmin) => {
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin })

    await GET(makeRequest('/api/auth/roles?page=2&pageSize=20'))

    const options = mockEm.findAndCount.mock.calls[0][2] as { limit: number; offset: number; orderBy?: Record<string, string> }
    expect(options.limit).toBe(20)
    expect(options.offset).toBe(20)
    expect(Object.entries(options.orderBy ?? {})).toEqual([['createdAt', 'ASC'], ['id', 'ASC']])
  })

  test('DELETE rejects non-super admin actors deleting a super admin role', async () => {
    const superAdminRoleId = '323e4567-e89b-12d3-a456-426614174999'
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: false })
    mockEm.findOne.mockImplementation(async (entity: unknown) => {
      // `isRoleEffectivelySuperAdmin` resolves the role's own tenant first and
      // matches the grant against it, so the role row has to exist here.
      if (entity === Role) return { id: superAdminRoleId, tenantId: actorTenantId }
      if (entity === RoleAcl) return { isSuperAdmin: true }
      return null
    })

    const parsed = { body: {}, query: { id: superAdminRoleId } }
    await expect(mockCapturedCrudOpts?.actions?.delete.mapInput({
      parsed,
      raw: parsed,
      ctx: {
        request: new Request('https://auth.test', { method: 'DELETE' }),
        auth: { sub: 'user-1', tenantId: actorTenantId, orgId: null },
        container: mockContainer,
        selectedOrganizationId: null,
      },
    })).rejects.toMatchObject({ status: 403, body: { error: expect.stringContaining('super administrator') } })
  })

  test('returns roles with usersCount and tenant visibility fields', async () => {
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockEm.findAndCount.mockResolvedValueOnce([
      [{ id: 'role-1', name: 'Manager', tenantId: actorTenantId }],
      1,
    ])
    mockEm.find
      .mockResolvedValueOnce([{ role: 'role-1', deletedAt: null }])
      .mockResolvedValueOnce([{ id: actorTenantId, name: 'Main Tenant' }])

    const response = await GET(makeRequest('/api/auth/roles?page=1&pageSize=10'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.total).toBe(1)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: 'role-1',
      name: 'Manager',
      usersCount: 1,
      tenantId: actorTenantId,
      tenantIds: [actorTenantId],
      tenantName: 'Main Tenant',
    })
  })
})

// Regression coverage for finding #3 in report-high.md: cross-tenant role
// create/update/delete via body-supplied tenantId. The route's mapInput
// callbacks must reject foreign tenantIds before the command bus ever runs.
describe('roles route — cross-tenant tenant guard wiring (finding #3)', () => {
  const roleIdOwn = '323e4567-e89b-12d3-a456-426614174001'
  const roleIdForeign = '323e4567-e89b-12d3-a456-426614174002'

  function makeMapInputCtx({
    isSuperAdmin = false,
    tenantId = actorTenantId as string | null,
    existingRole = null as { id: string; tenantId: string | null } | null,
  } = {}) {
    mockEm.findOne.mockReset()
    mockEm.findOne.mockResolvedValue(existingRole)
    return {
      auth: { sub: 'user-1', tenantId, orgId: null, isSuperAdmin },
      container: {
        resolve: (token: string) => {
          if (token === 'em') return mockEm
          if (token === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin }) }
          throw new Error(`Unexpected service: ${token}`)
        },
      },
      request: undefined,
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId,
      },
      organizationIds: null,
    } as any
  }

  beforeAll(() => {
    expect(mockCapturedCrudOpts).not.toBeNull()
    expect(mockCapturedCrudOpts?.actions).toBeDefined()
  })

  test('create.mapInput rejects body.tenantId when it differs from auth.tenantId for non-superadmin', async () => {
    const action = mockCapturedCrudOpts?.actions?.create
    expect(typeof action?.mapInput).toBe('function')
    const ctx = makeMapInputCtx({ tenantId: actorTenantId })

    await expect(
      action!.mapInput({ parsed: { name: 'Owner', tenantId: requestedTenantId }, raw: {}, ctx }),
    ).rejects.toMatchObject({ status: 403 })
  })

  test('create.mapInput accepts own-tenant payload', async () => {
    const action = mockCapturedCrudOpts?.actions?.create
    const ctx = makeMapInputCtx({ tenantId: actorTenantId })

    await expect(
      action!.mapInput({ parsed: { name: 'Owner', tenantId: actorTenantId }, raw: {}, ctx }),
    ).resolves.toMatchObject({ name: 'Owner', tenantId: actorTenantId })
  })

  test('create.mapInput defaults non-superadmin to auth.tenantId when body tenantId is omitted', async () => {
    const action = mockCapturedCrudOpts?.actions?.create
    const ctx = makeMapInputCtx({ tenantId: actorTenantId })

    await expect(
      action!.mapInput({ parsed: { name: 'Owner' }, raw: {}, ctx }),
    ).resolves.toMatchObject({ name: 'Owner', tenantId: actorTenantId })
  })

  test('update.mapInput rejects cross-tenant role lookup for non-superadmin', async () => {
    const action = mockCapturedCrudOpts?.actions?.update
    expect(typeof action?.mapInput).toBe('function')
    const ctx = makeMapInputCtx({
      tenantId: actorTenantId,
      existingRole: { id: roleIdForeign, tenantId: requestedTenantId },
    })

    await expect(
      action!.mapInput({ parsed: { id: roleIdForeign, name: 'Renamed' }, raw: {}, ctx }),
    ).rejects.toMatchObject({ status: 404 })
  })

  test('update.mapInput allows own-tenant role update for non-superadmin', async () => {
    const action = mockCapturedCrudOpts?.actions?.update
    const ctx = makeMapInputCtx({
      tenantId: actorTenantId,
      existingRole: { id: roleIdOwn, tenantId: actorTenantId },
    })

    await expect(
      action!.mapInput({ parsed: { id: roleIdOwn, name: 'Renamed' }, raw: {}, ctx }),
    ).resolves.toMatchObject({ id: roleIdOwn, name: 'Renamed' })
  })

  test('update.mapInput allows superadmin to update any-tenant role', async () => {
    const action = mockCapturedCrudOpts?.actions?.update
    const ctx = makeMapInputCtx({
      isSuperAdmin: true,
      tenantId: actorTenantId,
      existingRole: { id: roleIdForeign, tenantId: requestedTenantId },
    })

    await expect(
      action!.mapInput({ parsed: { id: roleIdForeign, name: 'Renamed' }, raw: {}, ctx }),
    ).resolves.toMatchObject({ id: roleIdForeign, name: 'Renamed' })
  })

  test('delete.mapInput rejects cross-tenant role for non-superadmin', async () => {
    const action = mockCapturedCrudOpts?.actions?.delete
    expect(typeof action?.mapInput).toBe('function')
    const ctx = makeMapInputCtx({
      tenantId: actorTenantId,
      existingRole: { id: roleIdForeign, tenantId: requestedTenantId },
    })
    mockGetAuthFromRequest.mockResolvedValue(ctx.auth)
    mockLoadAcl.mockResolvedValue({ isSuperAdmin: false })

    await expect(
      action!.mapInput({
        parsed: { body: {}, query: { id: roleIdForeign } },
        raw: { body: {}, query: { id: roleIdForeign } },
        ctx: { ...ctx, request: new Request('https://auth.test', { method: 'DELETE' }) },
      }),
    ).rejects.toMatchObject({ status: 404 })
  })

  test('delete.mapInput allows own-tenant role for non-superadmin', async () => {
    const action = mockCapturedCrudOpts?.actions?.delete
    const ctx = makeMapInputCtx({
      tenantId: actorTenantId,
      existingRole: { id: roleIdOwn, tenantId: actorTenantId },
    })
    mockGetAuthFromRequest.mockResolvedValue(ctx.auth)
    mockLoadAcl.mockResolvedValue({ isSuperAdmin: false })

    const parsed = { body: {}, query: { id: roleIdOwn } }
    await expect(action!.mapInput({
      parsed,
      raw: parsed,
      ctx: { ...ctx, request: new Request('https://auth.test', { method: 'DELETE' }) },
    })).resolves.toEqual({ ...parsed, id: roleIdOwn })
  })
})

describe('roles route — authorized organization scope enforcement (GHSA-gc7f-6wj9-chc2)', () => {
  const roleIdTarget = '323e4567-e89b-12d3-a456-426614174055'

  beforeEach(() => {
    mockGetAuthFromRequest.mockReset()
    mockLoadAcl.mockReset()
    mockEm.find.mockReset()
    mockEm.findOne.mockReset()
    mockEm.findAndCount.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockLogCrudAccess.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: actorTenantId,
      orgId: homeOrganizationId,
      roles: ['admin'],
    })
    mockLoadAcl.mockResolvedValue({ isSuperAdmin: false })
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)
    mockEm.findAndCount.mockResolvedValue([[], 0])
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockLogCrudAccess.mockResolvedValue(undefined)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: authorizedOrganizationId,
      filterIds: [authorizedOrganizationId],
      allowedIds: [authorizedOrganizationId],
      tenantId: actorTenantId,
    })
  })

  test('GET evaluates loadAcl and logCrudAccess in the authorized selected organization rather than raw home auth.orgId', async () => {
    const response = await GET(makeRequest('/api/auth/roles'))
    expect(response.status).toBe(200)
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', {
      tenantId: actorTenantId,
      organizationId: authorizedOrganizationId,
    })
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: authorizedOrganizationId }),
      organizationId: authorizedOrganizationId,
      tenantId: actorTenantId,
    }))
  })

  test('GET logCrudAccess preserves superadmin active home org and never leaks home org across foreign tenants', async () => {
    // 1. Superadmin on home tenant without selected org cookie keeps active auth.orgId
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId: actorTenantId,
      orgId: homeOrganizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: actorTenantId,
    })

    const homeRes = await GET(makeRequest('/api/auth/roles'))
    expect(homeRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: homeOrganizationId }),
      organizationId: homeOrganizationId,
      tenantId: actorTenantId,
    }))

    // 2. Superadmin switched to foreign tenant without selected org cookie does NOT leak home auth.orgId
    mockLogCrudAccess.mockClear()
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId: requestedTenantId,
      actorTenantId,
      orgId: homeOrganizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: requestedTenantId,
    })

    const foreignRes = await GET(makeRequest('/api/auth/roles'))
    expect(foreignRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
      tenantId: requestedTenantId,
    }))

    // 3. Superadmin switched to foreign tenant + foreign org querying ?tenantId=<homeTenant>
    //    must NOT stamp the foreign org alongside the home tenant
    const foreignOrgId = '223e4567-e89b-12d3-a456-426614174099'
    mockLogCrudAccess.mockClear()
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId: requestedTenantId,
      actorTenantId,
      orgId: foreignOrgId,
      actorOrgId: homeOrganizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: foreignOrgId,
      filterIds: [foreignOrgId],
      allowedIds: null,
      tenantId: requestedTenantId,
    })

    const crossFilterRes = await GET(makeRequest(`/api/auth/roles?tenantId=${actorTenantId}`))
    expect(crossFilterRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
      tenantId: actorTenantId,
    }))

    // 4. Superadmin on home tenant querying ?tenantId=<foreignTenant> with selected home org
    //    must NOT stamp the home org alongside the foreign tenant
    mockLogCrudAccess.mockClear()
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId: actorTenantId,
      orgId: homeOrganizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: homeOrganizationId,
      filterIds: [homeOrganizationId],
      allowedIds: null,
      tenantId: actorTenantId,
    })

    const foreignFilterRes = await GET(makeRequest(`/api/auth/roles?tenantId=${requestedTenantId}`))
    expect(foreignFilterRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
      tenantId: requestedTenantId,
    }))

    // 5. Superadmin on home tenant with om_selected_org=__all__ stamps organizationId: null
    mockLogCrudAccess.mockClear()
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'sa-1',
      tenantId: actorTenantId,
      orgId: homeOrganizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: actorTenantId,
    })

    const allOrgsRes = await GET(new Request('http://localhost/api/auth/roles', {
      method: 'GET',
      headers: { cookie: 'om_selected_org=__all__' },
    }))
    expect(allOrgsRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
      tenantId: actorTenantId,
    }))
  })

  test('GET fails closed with 403 on explicitly empty organization scope', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: actorTenantId,
    })

    const response = await GET(makeRequest('/api/auth/roles'))
    expect(response.status).toBe(403)
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('GET fails closed with 422 and clears cookie when organization selection is rejected', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [authorizedOrganizationId],
      allowedIds: [authorizedOrganizationId],
      tenantId: actorTenantId,
      selectionRejected: true,
    })

    const response = await GET(makeRequest('/api/auth/roles'))
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body.code).toBe('organization_selection_invalid')
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('GET fails closed with 403 when selection is rejected by feature scope', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [authorizedOrganizationId],
      tenantId: actorTenantId,
      selectionRejected: true,
    })

    const response = await GET(makeRequest('/api/auth/roles'))
    expect(response.status).toBe(403)
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('PUT evaluates superadmin-role guard and tenant access using authorized org scope instead of raw home auth.orgId', async () => {
    const action = mockCapturedCrudOpts?.actions?.update
    mockEm.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === Role) return { id: roleIdTarget, tenantId: actorTenantId }
      return null
    })

    await action!.mapInput({
      parsed: { id: roleIdTarget, name: 'Updated' },
      raw: { id: roleIdTarget, name: 'Updated' },
      ctx: {
        request: new Request('https://auth.test/api/auth/roles', { method: 'PUT' }),
        auth: { sub: 'user-1', tenantId: actorTenantId, orgId: homeOrganizationId },
        container: mockContainer,
        selectedOrganizationId: null,
        organizationScope: {
          selectedId: authorizedOrganizationId,
          filterIds: [authorizedOrganizationId],
          allowedIds: [authorizedOrganizationId],
          tenantId: actorTenantId,
        },
      },
    })

    expect(mockLoadAcl).toHaveBeenCalled()
    for (const call of mockLoadAcl.mock.calls) {
      expect(call[1]).toEqual({
        tenantId: actorTenantId,
        organizationId: authorizedOrganizationId,
      })
    }
  })

  test.each([
    ['create', 'POST'],
    ['update', 'PUT'],
    ['delete', 'DELETE'],
  ] as const)(
    '%s fails closed with 403 on explicitly empty or missing organization scope',
    async (actionName, method) => {
      const action = mockCapturedCrudOpts?.actions?.[actionName]
      const parsed = actionName === 'delete'
        ? { body: {}, query: { id: roleIdTarget } }
        : actionName === 'update'
          ? { id: roleIdTarget, name: 'Renamed' }
          : { name: 'New Role' }

      await expect(action!.mapInput({
        parsed,
        raw: parsed,
        ctx: {
          request: new Request('https://auth.test/api/auth/roles', { method }),
          auth: { sub: 'user-1', tenantId: actorTenantId, orgId: homeOrganizationId },
          container: mockContainer,
          selectedOrganizationId: null,
          organizationScope: {
            selectedId: null,
            filterIds: [],
            allowedIds: [],
            tenantId: actorTenantId,
          },
        },
      })).rejects.toMatchObject({ status: 403 })

      await expect(action!.mapInput({
        parsed,
        raw: parsed,
        ctx: {
          request: undefined,
          auth: { sub: 'user-1', tenantId: actorTenantId, orgId: homeOrganizationId },
          container: mockContainer,
          selectedOrganizationId: null,
          organizationScope: null,
        },
      })).rejects.toMatchObject({ status: 403 })
      expect(mockLoadAcl).not.toHaveBeenCalled()
    },
  )

  test.each([
    ['create', 'POST'],
    ['update', 'PUT'],
    ['delete', 'DELETE'],
  ] as const)(
    '%s fails closed with 422 on unavailable/rejected organization selection',
    async (actionName, method) => {
      const action = mockCapturedCrudOpts?.actions?.[actionName]
      const parsed = actionName === 'delete'
        ? { body: {}, query: { id: roleIdTarget } }
        : actionName === 'update'
          ? { id: roleIdTarget, name: 'Renamed' }
          : { name: 'New Role' }

      await expect(action!.mapInput({
        parsed,
        raw: parsed,
        ctx: {
          request: new Request('https://auth.test/api/auth/roles', { method }),
          auth: { sub: 'user-1', tenantId: actorTenantId, orgId: homeOrganizationId },
          container: mockContainer,
          selectedOrganizationId: null,
          organizationScope: {
            selectedId: null,
            filterIds: [authorizedOrganizationId],
            allowedIds: [authorizedOrganizationId],
            tenantId: actorTenantId,
            selectionRejected: true,
          },
        },
      })).rejects.toMatchObject({
        status: 422,
        body: { code: 'organization_selection_invalid' },
      })
      expect(mockLoadAcl).not.toHaveBeenCalled()
    },
  )
})
