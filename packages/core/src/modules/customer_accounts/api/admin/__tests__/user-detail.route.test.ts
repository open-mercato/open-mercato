/** @jest-environment node */
import { CommandBus } from '@open-mercato/shared/lib/commands'
import '@open-mercato/core/modules/customer_accounts/commands'
import { LockMode } from '@mikro-orm/core'
import {
  CustomerRole,
  CustomerUser,
} from '@open-mercato/core/modules/customer_accounts/data/entities'

const mockGetAuth = jest.fn()
const mockRbac = { userHasAllFeatures: jest.fn() }
const mockEmFind = jest.fn()
const mockEmFindOne = jest.fn()
const mockEmCreate = jest.fn()
const mockEmPersist = jest.fn()
const mockEmFlush = jest.fn()
const mockEmNativeUpdate = jest.fn()
const mockEmNativeDelete = jest.fn()
const mockInvalidateUserCache = jest.fn()
const mockSoftDelete = jest.fn()
const mockRevokeAllUserSessions = jest.fn()
const mockEmit = jest.fn(async () => undefined)

const mockEm: Record<string, unknown> = {
  transactional: jest.fn(async <Result>(work: (manager: typeof mockEm) => Promise<Result>): Promise<Result> => work(mockEm)),
  find: mockEmFind,
  findOne: mockEmFindOne,
  getMetadata: () => ({ find: (entity: unknown) => ({ class: entity }) }),
  create: mockEmCreate,
  persist: mockEmPersist,
  flush: mockEmFlush,
  nativeUpdate: mockEmNativeUpdate,
  nativeDelete: mockEmNativeDelete,
}

const mockServiceFactories = new Map<string, () => unknown>([
  ['commandBus', () => new CommandBus()],
  ['rbacService', () => mockRbac],
  ['em', () => mockEm],
  ['customerRbacService', () => ({ invalidateUserCache: mockInvalidateUserCache })],
  ['customerUserService', () => ({ softDelete: mockSoftDelete })],
  ['customerSessionService', () => ({ revokeAllUserSessions: mockRevokeAllUserSessions })],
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

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: any, entity: any, where: any, options?: any) => em.find(entity, where, options),
  findOneWithDecryption: (em: any, entity: any, where: any, options?: any) => em.findOne(entity, where, options),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

const mockResolveOrganizationScope = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string, params?: { id: string }) => params ? fallback.replace('{id}', params.id) : fallback }),
}))

import { DELETE, GET, PUT } from '@open-mercato/core/modules/customer_accounts/api/admin/users/[id]'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const foreignOrgId = '55555555-5555-4555-8555-555555555555'
const adminId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const roleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const targetUser = {
  id: userId,
  email: 'target@example.com',
  displayName: 'Target',
  isActive: true,
  tenantId,
  organizationId: orgId,
  updatedAt: new Date('2026-01-01T00:00:00Z'),
}

const foreignTargetUser = {
  ...targetUser,
  organizationId: foreignOrgId,
}

function buildRequest(body: unknown) {
  return new Request(`http://localhost/api/customer_accounts/admin/users/${userId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function buildMethodRequest(method: 'GET' | 'PUT' | 'DELETE', body?: unknown) {
  return new Request(`http://localhost/api/customer_accounts/admin/users/${userId}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function organizationScope(filterIds: string[] | null) {
  return { selectedId: filterIds?.[0] ?? null, filterIds, allowedIds: filterIds, tenantId }
}

function matchesOrganizationFilter(filter: unknown, organizationId: string): boolean {
  if (filter === undefined) return true
  if (typeof filter === 'string') return filter === organizationId
  const candidates = (filter as { $in?: unknown })?.$in
  return Array.isArray(candidates) && candidates.includes(organizationId)
}

function findForeignUserWhenInScope(entity: unknown, where: Record<string, unknown>) {
  if (entity !== CustomerUser || where?.id !== userId || where.tenantId !== tenantId) return null
  return matchesOrganizationFilter(where.organizationId, foreignOrgId) ? foreignTargetUser : null
}

function grantFeaturesOnlyIn(grantedOrganizationId: string) {
  return async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
    scope.organizationId === grantedOrganizationId
}

beforeEach(() => {
  mockResolveOrganizationScope.mockResolvedValue(organizationScope([orgId]))
})

describe('admin customer-user detail routes — target organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockEmFind.mockResolvedValue([])
    mockEmFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) =>
      findForeignUserWhenInScope(entity, where),
    )
  })

  it('returns 404 for a same-tenant user outside the caller organization scope (GET)', async () => {
    const res = await GET(buildMethodRequest('GET'), { params: { id: userId } })

    expect(res.status).toBe(404)
    expect(mockEmFind).not.toHaveBeenCalled()
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 404 before updating a same-tenant user outside the caller organization scope (PUT)', async () => {
    const res = await PUT(
      buildMethodRequest('PUT', { displayName: 'Cross-org overwrite' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(404)
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmNativeDelete).not.toHaveBeenCalled()
    expect(mockEmCreate).not.toHaveBeenCalled()
    expect(mockEmPersist).not.toHaveBeenCalled()
    expect(mockEmFlush).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 404 before deleting or revoking sessions for a same-tenant user outside the caller organization scope (DELETE)', async () => {
    const res = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })

    expect(res.status).toBe(404)
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('anonymizes/soft-deletes, revokes sessions, invalidates RBAC cache, and emits delete event for an in-scope DELETE target', async () => {
    mockEmFindOne.mockResolvedValue(targetUser)

    const res = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true })
    expect(mockSoftDelete).toHaveBeenCalledWith(userId, { tenantId, organizationId: orgId }, { deletedBy: adminId })
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(userId)
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(userId)
    expect(mockEmit).toHaveBeenCalledWith('customer_accounts.user.deleted', {
      id: userId,
      email: targetUser.email,
      tenantId,
      organizationId: orgId,
      deletedBy: adminId,
    }, { tenantId, organizationId: orgId, persistent: true })
  })

  it('returns 403 without querying users when the caller has no accessible organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([]))

    const res = await GET(buildMethodRequest('GET'), { params: { id: userId } })
    const putRes = await PUT(buildMethodRequest('PUT', { displayName: 'Blocked' }), { params: { id: userId } })
    const delRes = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })

    expect(res.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(delRes.status).toBe(403)
    expect(mockEmFindOne).not.toHaveBeenCalled()
  })

  it('opens a user from another organization selected in the organization switcher (#5577)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))

    const res = await GET(buildMethodRequest('GET'), { params: { id: userId } })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ ok: true, id: userId, email: foreignTargetUser.email })
    expect(mockResolveOrganizationScope).toHaveBeenCalledWith(
      expect.objectContaining({ auth: expect.objectContaining({ tenantId, orgId }), request: expect.any(Request) }),
    )
    const userLookup = mockEmFindOne.mock.calls.find((call) => call[0] === CustomerUser)
    expect(userLookup?.[1]).toMatchObject({ id: userId, tenantId, organizationId: { $in: [foreignOrgId] }, deletedAt: null })
  })

  it('opens a user from any organization of the tenant under "All organizations" (#5577)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope(null))

    const res = await GET(buildMethodRequest('GET'), { params: { id: userId } })

    expect(res.status).toBe(200)
    const userLookup = mockEmFindOne.mock.calls.find((call) => call[0] === CustomerUser)
    expect(userLookup?.[1]).toMatchObject({ id: userId, tenantId, deletedAt: null })
    expect(userLookup?.[1]).not.toHaveProperty('organizationId')
  })

  it('resolves roles in the target user organization when updating an in-scope user (#5577)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([orgId, foreignOrgId]))
    mockEmCreate.mockImplementation((_entity: unknown, data: unknown) => data)
    mockEmFind.mockImplementation(async (entity: unknown) => {
      if (entity === CustomerRole) return [{ id: roleId, name: 'Alpha' }]
      return []
    })

    const res = await PUT(buildMethodRequest('PUT', { roleIds: [roleId] }), { params: { id: userId } })

    expect(res.status).toBe(200)
    const roleFinds = mockEmFind.mock.calls.filter((call) => call[0] === CustomerRole)
    expect(roleFinds[0][1]).toMatchObject({ tenantId, organizationId: foreignOrgId })
    expect(mockEmNativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: userId, tenantId, organizationId: foreignOrgId },
      expect.any(Object),
    )
  })

  it('deletes an in-scope user from another organization within that organization (#5577)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))

    const res = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })

    expect(res.status).toBe(200)
    expect(mockSoftDelete).toHaveBeenCalledWith(userId, { tenantId, organizationId: foreignOrgId }, { deletedBy: adminId })
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(userId)
  })

  it('returns 403 when the caller lacks customer_accounts.view in the target user organization (GET)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))
    mockRbac.userHasAllFeatures.mockImplementation(grantFeaturesOnlyIn(orgId))

    const res = await GET(buildMethodRequest('GET'), { params: { id: userId } })

    expect(res.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).toHaveBeenLastCalledWith(
      adminId,
      ['customer_accounts.view'],
      { tenantId, organizationId: foreignOrgId },
    )
    expect(mockEmFind).not.toHaveBeenCalled()
  })

  it('returns 403 before writing when the caller lacks customer_accounts.manage in the target user organization (PUT)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope(null))
    mockRbac.userHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === null || scope.organizationId === orgId,
    )

    const res = await PUT(buildMethodRequest('PUT', { displayName: 'Changed', roleIds: [roleId] }), { params: { id: userId } })

    expect(res.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).toHaveBeenLastCalledWith(
      adminId,
      ['customer_accounts.manage'],
      { tenantId, organizationId: foreignOrgId },
    )
    expect(foreignTargetUser.displayName).toBe('Target')
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmNativeDelete).not.toHaveBeenCalled()
    expect(mockEmPersist).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 403 before deleting when the caller lacks customer_accounts.manage in the target user organization (DELETE)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))
    mockRbac.userHasAllFeatures.mockImplementation(grantFeaturesOnlyIn(orgId))

    const res = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })

    expect(res.status).toBe(403)
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('does not re-check features for a user in the caller home organization', async () => {
    mockEmFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) =>
      entity === CustomerUser && where?.id === userId ? targetUser : null,
    )

    const res = await GET(buildMethodRequest('GET'), { params: { id: userId } })

    expect(res.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledTimes(1)
  })

  it('allows GET, PUT, and DELETE when permissions exist only in the selected non-home organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))
    mockRbac.userHasAllFeatures.mockImplementation(grantFeaturesOnlyIn(foreignOrgId))

    const getRes = await GET(buildMethodRequest('GET'), { params: { id: userId } })
    expect(getRes.status).toBe(200)

    const putRes = await PUT(buildMethodRequest('PUT', { displayName: 'Allowed cross-org' }), { params: { id: userId } })
    expect(putRes.status).toBe(200)

    const delRes = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })
    expect(delRes.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalledWith(
      adminId,
      expect.anything(),
      expect.objectContaining({ organizationId: orgId }),
    )
  })

  it('denies PUT and DELETE with 403 for a home-org user under All organizations when manage is only granted in another organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [orgId, foreignOrgId],
      allowedIds: [orgId, foreignOrgId],
      tenantId,
    })
    mockEmFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) =>
      entity === CustomerUser && where?.id === userId ? targetUser : null,
    )
    mockRbac.userHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === null || scope.organizationId === foreignOrgId,
    )

    const putRes = await PUT(buildMethodRequest('PUT', { displayName: 'Escalated' }), { params: { id: userId } })
    expect(putRes.status).toBe(403)
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()

    const delRes = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })
    expect(delRes.status).toBe(403)
    expect(mockSoftDelete).not.toHaveBeenCalled()
  })

  describe('when the organization switcher selection was rejected', () => {
    beforeEach(() => {
      // The resolver refused the explicit selection and fell back to a scope that
      // still contains the target user organization.
      mockResolveOrganizationScope.mockResolvedValue({ ...organizationScope([foreignOrgId]), selectionRejected: true })
    })

    it('returns 422 without expiring cookie before looking up or updating the user (PUT)', async () => {
      const res = await PUT(
        buildMethodRequest('PUT', { displayName: 'Fallback-scope overwrite' }),
        { params: { id: userId } },
      )

      expect(res.status).toBe(422)
      expect(await res.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockEmFindOne).not.toHaveBeenCalled()
      expect(targetUser.displayName).toBe('Target')
      expect(mockEmNativeUpdate).not.toHaveBeenCalled()
      expect(mockEmNativeDelete).not.toHaveBeenCalled()
      expect(mockEmCreate).not.toHaveBeenCalled()
      expect(mockEmFlush).not.toHaveBeenCalled()
      expect(mockInvalidateUserCache).not.toHaveBeenCalled()
      expect(mockEmit).not.toHaveBeenCalled()
    })

    it('returns 422 without expiring cookie before looking up or deleting the user (DELETE)', async () => {
      const res = await DELETE(buildMethodRequest('DELETE'), { params: { id: userId } })

      expect(res.status).toBe(422)
      expect(await res.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockEmFindOne).not.toHaveBeenCalled()
      expect(mockSoftDelete).not.toHaveBeenCalled()
      expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
      expect(mockEmit).not.toHaveBeenCalled()
    })

    it('returns 422 and expires om_selected_org before looking up the user (GET)', async () => {
      const res = await GET(buildMethodRequest('GET'), { params: { id: userId } })

      expect(res.status).toBe(422)
      expect(await res.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
      expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
      expect(mockEmFindOne).not.toHaveBeenCalled()
    })
  })
})

describe('admin PUT /api/customer_accounts/admin/users/[id] — scoped role + company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockEmCreate.mockImplementation((_entity: unknown, data: unknown) => data)
  })

  it('scopes the role lookup to tenant AND organization', async () => {
    mockEmFindOne.mockResolvedValue(targetUser)
    mockEmFind.mockImplementation(async (entity: unknown) => {
      if (entity === CustomerRole) return [{ id: roleId, name: 'Alpha' }]
      return []
    })

    const res = await PUT(buildRequest({ roleIds: [roleId] }), { params: { id: userId } })

    expect(res.status).toBe(200)
    const roleFinds = mockEmFind.mock.calls.filter((call) => call[0] === CustomerRole)
    expect(roleFinds).toHaveLength(1)
    expect(roleFinds[0][1]).toMatchObject({
      id: { $in: [roleId] },
      tenantId,
      organizationId: orgId,
      deletedAt: null,
    })
    expect(roleFinds[0][2]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } })
  })

  it('rejects with 400 when a requested role is out of scope', async () => {
    mockEmFindOne.mockResolvedValue(targetUser)
    mockEmFind.mockResolvedValue([])

    const res = await PUT(buildRequest({ roleIds: [roleId], displayName: 'Rejected', isActive: false }), { params: { id: userId } })
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.ok).toBe(false)
    expect(body.error).toContain(roleId)
    expect(mockEmFlush).not.toHaveBeenCalled()
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmNativeDelete).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('leaves the profile and native fields untouched when a requested role is rejected', async () => {
    mockEmFindOne.mockResolvedValue(targetUser)
    mockEmFind.mockResolvedValue([])

    const res = await PUT(
      buildRequest({ displayName: 'Renamed', isActive: false, roleIds: [roleId] }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(400)
    expect(targetUser.displayName).toBe('Target')
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmNativeDelete).not.toHaveBeenCalled()
    expect(mockEmFlush).not.toHaveBeenCalled()
  })

  it('rejects with 400 when customerEntityId is not an owned company in the caller scope', async () => {
    const foreignCompanyId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    mockEmFindOne.mockImplementation(async (entity: unknown) => entity === CustomerUser ? targetUser : null)

    const res = await PUT(buildRequest({ customerEntityId: foreignCompanyId }), { params: { id: userId } })
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.ok).toBe(false)
    const companyLookup = mockEmFindOne.mock.calls.find(
      (call) => (call[1] as any)?.id === foreignCompanyId,
    )
    expect(companyLookup).toBeDefined()
    expect(companyLookup![1]).toMatchObject({
      id: foreignCompanyId,
      tenantId,
      organizationId: orgId,
      kind: 'company',
      deletedAt: null,
    })
    // The user row is never updated when the company link is rejected.
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
  })

  it('persists customerEntityId when it is an owned company in the caller scope', async () => {
    const ownedCompanyId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    mockEmFindOne.mockImplementation(async (entity: unknown) => entity === CustomerUser ? targetUser : { id: ownedCompanyId, kind: 'company' })

    const res = await PUT(buildRequest({ customerEntityId: ownedCompanyId }), { params: { id: userId } })

    expect(res.status).toBe(200)
    const userUpdate = mockEmNativeUpdate.mock.calls.find(
      (call) => (call[2] as any)?.customerEntityId === ownedCompanyId,
    )
    expect(userUpdate).toBeDefined()
  })
})
