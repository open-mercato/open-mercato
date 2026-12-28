/** @jest-environment node */
import { CommandBus } from '@open-mercato/shared/lib/commands'
import '@open-mercato/core/modules/customer_accounts/commands'
import { CustomerRole } from '@open-mercato/core/modules/customer_accounts/data/entities'

const mockGetAuth = jest.fn()
const mockRbac = { loadAcl: jest.fn(), userHasAllFeatures: jest.fn() }
const mockEmFindAndCount = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()

const mockEm = {
  findAndCount: mockEmFindAndCount,
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(),
}

const mockServiceFactories = new Map<string, () => unknown>([
  ['commandBus', () => new CommandBus()],
  ['rbacService', () => mockRbac],
  ['em', () => mockEm],
])
const mockContainer = {
  hasRegistration: (token: string) => mockServiceFactories.has(token),
  resolve: jest.fn((token: string) => mockServiceFactories.get(token)?.() ?? null),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuth(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (args: unknown) => mockResolveOrganizationScopeForRequest(args),
}))

import { GET, POST } from '@open-mercato/core/modules/customer_accounts/api/admin/roles'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const targetOrgId = '66666666-6666-4666-8666-666666666666'
const adminId = '33333333-3333-4333-8333-333333333333'

function rolesRequest(query = '') {
  return new Request(`http://localhost/api/customer_accounts/admin/roles${query}`)
}

describe('admin /api/customer_accounts/admin/roles — GET organization filter (#5576)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockEmFindAndCount.mockResolvedValue([[], 0])
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [orgId, targetOrgId] })
    mockEm.find.mockResolvedValue([{ id: orgId }, { id: targetOrgId }])
    mockResolveOrganizationScopeForRequest.mockImplementation(
      jest.requireActual<typeof import('@open-mercato/core/modules/directory/utils/organizationScope')>(
        '@open-mercato/core/modules/directory/utils/organizationScope',
      ).resolveOrganizationScopeForRequest,
    )
  })

  it('lists roles of the caller organization when no organizationId is passed', async () => {
    const res = await GET(rolesRequest('?pageSize=100'))

    expect(res.status).toBe(200)
    expect(mockEmFindAndCount.mock.calls[0][0]).toBe(CustomerRole)
    expect(mockEmFindAndCount.mock.calls[0][1]).toMatchObject({ tenantId, organizationId: orgId, deletedAt: null })
  })

  it('uses the request selection and checks view permission in that organization', async () => {
    const request = new Request(rolesRequest(), { headers: { cookie: `om_selected_org=${targetOrgId}` } })

    expect((await GET(request)).status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(
      expect.objectContaining({ request, selectedId: undefined, tenantId }),
    )
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(adminId, ['customer_accounts.view'], { tenantId, organizationId: targetOrgId })
    expect(mockEmFindAndCount).toHaveBeenCalledWith(CustomerRole, { tenantId, organizationId: targetOrgId, deletedAt: null }, expect.anything())
  })

  it('keeps the all-organizations view scoped to the verified home organization', async () => {
    mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId: null, actorOrgId: orgId, isSuperAdmin: true })
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, organizations: null })
    const request = new Request(rolesRequest(), { headers: { cookie: 'om_selected_org=__all__' } })

    expect((await GET(request)).status).toBe(200)
    expect(mockEmFindAndCount).toHaveBeenCalledWith(CustomerRole, { tenantId, organizationId: orgId, deletedAt: null }, expect.anything())
  })

  it('returns 403 before loading roles when the selected organization lacks the view grant', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    const request = new Request(rolesRequest(), { headers: { cookie: `om_selected_org=${targetOrgId}` } })

    expect((await GET(request)).status).toBe(403)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(adminId, ['customer_accounts.view'], { tenantId, organizationId: targetOrgId })
    expect(mockEmFindAndCount).not.toHaveBeenCalled()
  })

  it.each([
    ['a rejected selection', { selectedId: orgId, tenantId, selectionRejected: true }, 400],
    ['a different tenant', { selectedId: targetOrgId, tenantId: 'other-tenant' }, 400],
    ['an empty scope', { selectedId: null, filterIds: [], allowedIds: [], tenantId }, 403],
  ])('stops before RBAC or role lookup for %s', async (_label, scope, status) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope)

    expect((await GET(rolesRequest())).status).toBe(status)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockEmFindAndCount).not.toHaveBeenCalled()
  })

  it('lists roles of a requested organization within the caller scope', async () => {
    const res = await GET(rolesRequest(`?pageSize=100&organizationId=${targetOrgId}`))

    expect(res.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(
      expect.objectContaining({ selectedId: targetOrgId, tenantId }),
    )
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(
      adminId,
      ['customer_accounts.view'],
      { tenantId, organizationId: targetOrgId },
    )
    expect(mockEmFindAndCount.mock.calls[0][1]).toMatchObject({ tenantId, organizationId: targetOrgId })
  })

  it('rejects an organization outside the caller scope without listing roles', async () => {
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [orgId] })

    const res = await GET(rolesRequest(`?organizationId=${targetOrgId}`))

    expect(res.status).toBe(400)
    expect(mockEmFindAndCount).not.toHaveBeenCalled()
  })

  it('answers 400 instead of a database error for a malformed organizationId', async () => {
    const res = await GET(rolesRequest('?organizationId=not-a-uuid'))

    expect(res.status).toBe(400)
    expect(mockResolveOrganizationScopeForRequest).not.toHaveBeenCalled()
    expect(mockEmFindAndCount).not.toHaveBeenCalled()
  })

  it('checks the caller permission before resolving a requested organization', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)

    const res = await GET(rolesRequest(`?organizationId=${targetOrgId}`))

    expect(res.status).toBe(403)
    expect(mockResolveOrganizationScopeForRequest).not.toHaveBeenCalled()
    expect(mockEmFindAndCount).not.toHaveBeenCalled()
  })

  it('creates a role in the selected organization with the target manage grant', async () => {
    mockEm.findOne.mockResolvedValue(null)
    mockEm.create.mockImplementation((_entity, values) => ({ id: 'new-role', ...values }))
    const request = new Request(rolesRequest(), {
      method: 'POST',
      headers: { cookie: `om_selected_org=${targetOrgId}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Reviewer', slug: 'reviewer' }),
    })

    expect((await POST(request)).status).toBe(201)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(adminId, ['customer_accounts.roles.manage'], { tenantId, organizationId: targetOrgId })
    expect(mockEm.findOne).toHaveBeenCalledWith(CustomerRole, { tenantId, slug: 'reviewer', deletedAt: null }, undefined)
    expect(mockEm.create).toHaveBeenCalledWith(CustomerRole, expect.objectContaining({ tenantId, organizationId: targetOrgId }))
  })
})
