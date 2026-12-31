/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'

const mockResolveOrganizationScope = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockTranslate = jest.fn((key: string, fallback?: string) => `t:${key}:${fallback ?? ''}`)
const mockUserHasAllFeatures = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: mockTranslate }),
}))

import { resolveAuthorizedAdminCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminUserRequestScope'

const tenantId = '11111111-1111-4111-8111-111111111111'
const homeOrgId = '22222222-2222-4222-8222-222222222222'
const otherOrgId = '33333333-3333-4333-8333-333333333333'
const adminId = '44444444-4444-4444-8444-444444444444'
const userId = '55555555-5555-4555-8555-555555555555'

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
    throw new Error(`Unexpected token: ${token}`)
  }),
} as unknown as AwilixContainer

const mockEm = {} as EntityManager

describe('adminUserRequestScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUserHasAllFeatures.mockResolvedValue(true)
  })

  it('resolves scope once and checks RBAC once when target matches the selected non-home organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: otherOrgId,
      filterIds: [otherOrgId],
      allowedIds: [otherOrgId],
      tenantId,
    })
    const target = { id: userId, tenantId, organizationId: otherOrgId }
    mockFindOneWithDecryption.mockResolvedValue(target)

    const result = await resolveAuthorizedAdminCustomerUser({
      container: mockContainer,
      auth: { sub: adminId, tenantId, orgId: homeOrgId },
      request: new Request(`http://localhost/api/customer_accounts/admin/users/${userId}`),
      em: mockEm,
      userId,
      requiredFeatures: ['customer_accounts.view'],
    })

    expect(result.ok).toBe(true)
    expect(mockResolveOrganizationScope).toHaveBeenCalledTimes(1)
    expect(mockUserHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(adminId, ['customer_accounts.view'], {
      tenantId,
      organizationId: otherOrgId,
    })
  })

  it('checks target RBAC exactly once (never twice) when target is the home organization under All organizations', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [homeOrgId, otherOrgId],
      allowedIds: [homeOrgId, otherOrgId],
      tenantId,
    })
    mockFindOneWithDecryption.mockResolvedValue({ id: userId, tenantId, organizationId: homeOrgId })
    mockUserHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === null || scope.organizationId === otherOrgId,
    )

    const result = await resolveAuthorizedAdminCustomerUser({
      container: mockContainer,
      auth: { sub: adminId, tenantId, orgId: homeOrgId },
      request: new Request(`http://localhost/api/customer_accounts/admin/users/${userId}`, { method: 'PUT' }),
      em: mockEm,
      userId,
      requiredFeatures: ['customer_accounts.manage'],
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.response.status).toBe(403)
      expect(await result.response.json()).toEqual({
        ok: false,
        error: 't:customer_accounts.admin.errors.insufficientPermissions:Insufficient permissions',
      })
    }
    expect(mockResolveOrganizationScope).toHaveBeenCalledTimes(1)
    expect(mockUserHasAllFeatures).toHaveBeenCalledTimes(2)
    expect(mockUserHasAllFeatures).toHaveBeenNthCalledWith(1, adminId, ['customer_accounts.manage'], {
      tenantId,
      organizationId: null,
    })
    expect(mockUserHasAllFeatures).toHaveBeenNthCalledWith(2, adminId, ['customer_accounts.manage'], {
      tenantId,
      organizationId: homeOrgId,
    })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      CustomerUser,
      { id: userId, tenantId, deletedAt: null, organizationId: { $in: [homeOrgId, otherOrgId] } },
      undefined,
      { tenantId, organizationId: null },
    )
  })

  it('localizes 403 on empty scope and 422 on selectionRejected (expiring cookie on GET only)', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })
    const emptyRes = await resolveAuthorizedAdminCustomerUser({
      container: mockContainer,
      auth: { sub: adminId, tenantId, orgId: homeOrgId },
      request: new Request(`http://localhost/api/customer_accounts/admin/users/${userId}`),
      em: mockEm,
      userId,
      requiredFeatures: ['customer_accounts.view'],
    })
    expect(emptyRes.ok).toBe(false)
    if (!emptyRes.ok) {
      expect(emptyRes.response.status).toBe(403)
      expect(await emptyRes.response.json()).toEqual({
        ok: false,
        error: 't:customer_accounts.admin.errors.insufficientPermissions:Insufficient permissions',
      })
    }

    mockResolveOrganizationScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
      selectionRejected: true,
    })
    const rejectedGet = await resolveAuthorizedAdminCustomerUser({
      container: mockContainer,
      auth: { sub: adminId, tenantId, orgId: homeOrgId },
      request: new Request(`http://localhost/api/customer_accounts/admin/users/${userId}`, { method: 'GET' }),
      em: mockEm,
      userId,
      requiredFeatures: ['customer_accounts.view'],
    })
    expect(rejectedGet.ok).toBe(false)
    if (!rejectedGet.ok) {
      expect(rejectedGet.response.status).toBe(422)
      expect(rejectedGet.response.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(await rejectedGet.response.json()).toMatchObject({
        ok: false,
        code: 'organization_selection_invalid',
        error: expect.stringContaining('t:directory.errors.organizationSelectionInvalid:'),
      })
    }
  })
})
