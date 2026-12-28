const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const roleId = '44444444-4444-4444-8444-444444444444'

const em = {
  fork: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  remove: jest.fn(),
  flush: jest.fn(),
}

const rbac = {
  loadAcl: jest.fn(),
  userHasAllFeatures: jest.fn(),
  resolveFeatureOrganizationAccess: jest.fn(),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'em') return em
    if (name === 'rbacService') return rbac
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const getAuthFromRequestMock = jest.fn()
const resolveDashboardOrganizationMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/layoutScope', () => ({
  resolveDashboardOrganization: (...args: unknown[]) => resolveDashboardOrganizationMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ t: (key: string) => key })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: [unknown, unknown, unknown]) => em.findOne(args[1], args[2]),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/widgets', () => ({
  loadAllWidgets: jest.fn(async () => [{ metadata: { id: 'sales-summary' } }]),
}))

import { GET, PUT } from '../route'

const foreignTenantId = '66666666-6666-4666-8666-666666666666'
const assignFeature = 'dashboards.admin.assign-widgets'

function buildRequest(body: unknown): Request {
  return new Request('http://localhost/api/dashboards/roles/widgets', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function buildGetRequest(scope: Record<string, string> = {}): Request {
  const params = new URLSearchParams({ roleId, ...scope })
  return new Request(`http://localhost/api/dashboards/roles/widgets?${params}`)
}

describe('dashboards role widgets route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.flush.mockResolvedValue(undefined)
    em.remove.mockReturnValue({ flush: jest.fn().mockResolvedValue(undefined) })
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({ id: 'rec', ...payload }))
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [assignFeature] })
    rbac.userHasAllFeatures.mockResolvedValue(true)
    rbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false })
    em.findOne.mockResolvedValue({ id: roleId, tenantId })
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    resolveDashboardOrganizationMock.mockImplementation(async (_req: unknown, _container: unknown, auth: { orgId?: string | null }) => auth.orgId ?? null)
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
  })

  it('short-circuits the write when the mutation guard blocks the request', async () => {
    mutationGuard.validateMutation.mockResolvedValue({ ok: false, status: 409, body: { error: 'conflict' } })

    const response = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'conflict' })
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'dashboards.roleWidgets', resourceId: roleId, operation: 'update' }),
    )
    expect(em.flush).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('runs the after-success hook after a successful write', async () => {
    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.findOne.mockResolvedValueOnce(null)

    const response = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))

    expect(response.status).toBe(200)
    expect(em.flush).toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'dashboards.roleWidgets', resourceId: roleId, operation: 'update' }),
    )
  })
})

describe('dashboards role widgets route tenant ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.flush.mockResolvedValue(undefined)
    em.remove.mockReturnValue({ flush: jest.fn().mockResolvedValue(undefined) })
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({ id: 'rec', ...payload }))
    em.find.mockResolvedValue([])
    rbac.userHasAllFeatures.mockResolvedValue(true)
    rbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false })
    resolveDashboardOrganizationMock.mockImplementation(async (_req: unknown, _container: unknown, auth: { orgId?: string | null }) => auth.orgId ?? null)
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
  })

  it('rejects a null-tenant non-superadmin write instead of writing across tenants', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId: null, orgId: null })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [assignFeature] })
    em.findOne.mockResolvedValue({ id: roleId, tenantId: foreignTenantId })

    const response = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))

    expect(response.status).toBe(403)
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects a null-tenant non-superadmin read of a foreign role', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId: null, orgId: null })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [assignFeature] })
    em.findOne.mockResolvedValue({ id: roleId, tenantId: foreignTenantId })

    const response = await GET(buildGetRequest())

    expect(response.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('keeps rejecting a tenant-scoped caller targeting a foreign role', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [assignFeature] })
    em.findOne.mockResolvedValue({ id: roleId, tenantId: foreignTenantId })

    const response = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))

    expect(response.status).toBe(404)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    { tenantId: null, orgId: null },
    { tenantId, orgId: organizationId },
  ])('uses the role tenant for superadmin reads and writes outside the role tenant', async (authScope) => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, ...authScope })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: [] })
    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId: foreignTenantId })
    em.findOne.mockResolvedValueOnce(null)

    const response = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))

    expect(response.status).toBe(200)
    expect(em.persist).toHaveBeenCalledWith(
      expect.objectContaining({ roleId, tenantId: foreignTenantId, organizationId: null }),
    )

    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId: foreignTenantId })
    em.find.mockResolvedValueOnce([{
      tenantId: foreignTenantId,
      organizationId: null,
      widgetIdsJson: ['sales-summary'],
    }])
    const read = await GET(buildGetRequest())

    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({
      widgetIds: ['sales-summary'],
      scope: { tenantId: foreignTenantId, organizationId: null },
    })
  })

  it('uses the same verified session organization for a superadmin read and write', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: [] })
    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.findOne.mockResolvedValueOnce({ id: organizationId })
    em.findOne.mockResolvedValueOnce(null)

    const response = await PUT(buildRequest({ roleId, tenantId, organizationId, widgetIds: ['sales-summary'] }))

    expect(response.status).toBe(200)
    expect(em.findOne).toHaveBeenCalledWith(expect.anything(), { id: organizationId, tenant: tenantId, deletedAt: null })
    expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({ tenantId, organizationId }))

    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.findOne.mockResolvedValueOnce({ id: organizationId })
    const read = await GET(buildGetRequest({ tenantId, organizationId }))

    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ scope: { tenantId, organizationId } })
  })

  it('rejects an organization outside the role tenant before writing', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: [] })
    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.findOne.mockResolvedValueOnce(null)

    const response = await PUT(buildRequest({ roleId, tenantId, organizationId, widgetIds: ['sales-summary'] }))

    expect(response.status).toBe(404)
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('ignores a scope override from an organization-scoped admin', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [assignFeature] })
    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.findOne.mockResolvedValueOnce(null)
    const otherOrganizationId = '77777777-7777-4777-8777-777777777777'

    const response = await PUT(buildRequest({
      roleId, tenantId: foreignTenantId, organizationId: otherOrganizationId, widgetIds: ['sales-summary'],
    }))

    expect(response.status).toBe(200)
    expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({ tenantId, organizationId }))
  })
})

describe('dashboards role widgets route selected-organization scope (#14631)', () => {
  const orgA = organizationId
  const orgB = '88888888-8888-4888-8888-888888888888'

  beforeEach(() => {
    jest.clearAllMocks()
    em.findOne.mockReset()
    em.find.mockReset()
    em.flush.mockResolvedValue(undefined)
    em.remove.mockReturnValue({ flush: jest.fn().mockResolvedValue(undefined) })
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({ id: 'rec', ...payload }))
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: orgA })
    rbac.loadAcl.mockImplementation(async (_sub: string, scope: { organizationId: string | null }) => ({
      isSuperAdmin: false,
      features: scope.organizationId === orgB ? [assignFeature] : [],
      organizations: [orgB],
    }))
    rbac.userHasAllFeatures.mockImplementation(async (_sub: string, _required: string[], scope: { organizationId: string | null }) => (
      scope.organizationId === orgB
    ))
    rbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false })
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
  })

  it('reads and writes strictly under the authorized selected org B instead of home org A', async () => {
    resolveDashboardOrganizationMock.mockResolvedValue(orgB)
    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.find.mockResolvedValueOnce([
      { roleId, tenantId, organizationId: orgA, widgetIdsJson: ['org-a-widget'] },
      { roleId, tenantId, organizationId: orgB, widgetIdsJson: ['sales-summary'] },
    ])

    const getRes = await GET(buildGetRequest())
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toEqual({
      widgetIds: ['sales-summary'],
      hasCustom: true,
      scope: { tenantId, organizationId: orgB },
    })
    expect(rbac.loadAcl).toHaveBeenCalledWith(userId, { tenantId, organizationId: orgB })
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(userId, [assignFeature], { tenantId, organizationId: orgB })

    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.findOne.mockResolvedValueOnce(null)
    const putRes = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))
    expect(putRes.status).toBe(200)
    expect(em.findOne).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ roleId, tenantId, organizationId: orgB, deletedAt: null }),
    )
    expect(em.persist).toHaveBeenCalledWith(
      expect.objectContaining({ roleId, tenantId, organizationId: orgB, widgetIdsJson: ['sales-summary'] }),
    )
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, organizationId: orgB, resourceKind: 'dashboards.roleWidgets' }),
    )
  })

  it('denies GET and PUT with 403 when the selected organization lacks the assign-widgets grant', async () => {
    resolveDashboardOrganizationMock.mockResolvedValue(orgA)

    const getRes = await GET(buildGetRequest())
    expect(getRes.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()

    const putRes = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))
    expect(putRes.status).toBe(403)
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('propagates 403 and 422 responses from resolveDashboardOrganization without touching RBAC or DB', async () => {
    resolveDashboardOrganizationMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    )
    const forbiddenRes = await GET(buildGetRequest())
    expect(forbiddenRes.status).toBe(403)
    expect(rbac.loadAcl).not.toHaveBeenCalled()

    resolveDashboardOrganizationMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'organization_selection_invalid' }), { status: 422 }),
    )
    const rejectedPut = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))
    expect(rejectedPut.status).toBe(422)
    expect(rbac.loadAcl).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('blocks an org-restricted admin from reading or writing tenant-wide (organizationId: null) defaults', async () => {
    resolveDashboardOrganizationMock.mockResolvedValue(null)
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [assignFeature], organizations: [orgB] })
    rbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false })

    const getRes = await GET(buildGetRequest())
    expect(getRes.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()

    const putRes = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))
    expect(putRes.status).toBe(403)
    expect(em.persist).not.toHaveBeenCalled()
    expect(rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(userId, [assignFeature], { tenantId })
  })

  it('allows a tenant-wide non-superadmin with unrestricted feature access to manage tenant-wide defaults', async () => {
    resolveDashboardOrganizationMock.mockResolvedValue(null)
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [assignFeature], organizations: null })
    rbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true })
    em.findOne.mockResolvedValueOnce({ id: roleId, tenantId })
    em.findOne.mockResolvedValueOnce(null)

    const putRes = await PUT(buildRequest({ roleId, widgetIds: ['sales-summary'] }))
    expect(putRes.status).toBe(200)
    expect(em.persist).toHaveBeenCalledWith(
      expect.objectContaining({ roleId, tenantId, organizationId: null, widgetIdsJson: ['sales-summary'] }),
    )
  })
})
