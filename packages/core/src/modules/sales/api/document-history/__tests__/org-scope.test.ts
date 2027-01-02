/** @jest-environment node */
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveFeatureCheckContext,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { redactActionLogEntries } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { GET } from '../route'

const mockRbac = {
  userHasAllFeatures: jest.fn(),
}
const mockActionLogService = {
  list: jest.fn(),
}
const mockEm = {
  fork: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockActionLogService
      if (token === 'em') return mockEm
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/audit_logs/lib/actionLogRedaction', () => ({
  redactActionLogEntries: jest.fn(async (_c, _em, _scope, _user, items) => items),
}))

jest.mock('@open-mercato/core/modules/audit_logs/api/audit-logs/display', () => ({
  loadAuditLogActorNames: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/access/route', () => ({
  resolveRouteRecordReadGuard: jest.fn(() => ({
    canRead: jest.fn(async () => true),
  })),
}))

const USER_ID = '33333333-3333-4333-8333-333333333333'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const AUTHORIZED_ORG_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_ORG_ID = '55555555-5555-4555-8555-555555555555'
const DOCUMENT_ID = '66666666-6666-4666-8666-666666666666'

function makeRequest(kind: 'order' | 'quote' = 'order', cookie?: string) {
  return new Request(`http://localhost/api/sales/document-history?kind=${kind}&id=${DOCUMENT_ID}`, {
    method: 'GET',
    headers: cookie ? { cookie } : undefined,
  })
}

describe('/api/sales/document-history authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: AUTHORIZED_ORG_ID,
      allowedOrganizationIds: [AUTHORIZED_ORG_ID],
      scope: {
        selectedId: AUTHORIZED_ORG_ID,
        filterIds: [AUTHORIZED_ORG_ID],
        allowedIds: [AUTHORIZED_ORG_ID],
        tenantId: TENANT_ID,
      },
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogService.list.mockResolvedValue({ items: [] })
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: DOCUMENT_ID,
      organizationId: AUTHORIZED_ORG_ID,
    } as never)
  })

  it.each([
    ['null auth', null],
    ['missing sub', { sub: '', tenantId: TENANT_ID, orgId: HOME_ORG_ID }],
    ['missing tenantId for non-superadmin', { sub: USER_ID, tenantId: null, orgId: HOME_ORG_ID }],
  ])('returns 401 for %s', async (_label, authValue) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(authValue as never)

    const response = await GET(makeRequest('order'))

    expect(response.status).toBe(401)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockActionLogService.list).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid and clears om_selected_org cookie when selectionRejected is true', async () => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: HOME_ORG_ID,
      allowedOrganizationIds: [HOME_ORG_ID],
      scope: {
        selectedId: HOME_ORG_ID,
        filterIds: [HOME_ORG_ID],
        allowedIds: [HOME_ORG_ID],
        tenantId: TENANT_ID,
        selectionRejected: true,
      },
    })

    const response = await GET(makeRequest('order', `om_selected_org=${OTHER_ORG_ID}`))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(mockActionLogService.list).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when selectionRejected is caused by feature scope', async () => {
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: HOME_ORG_ID,
      allowedOrganizationIds: [AUTHORIZED_ORG_ID],
      scope: {
        selectedId: null,
        filterIds: [],
        allowedIds: [AUTHORIZED_ORG_ID],
        tenantId: TENANT_ID,
        selectionRejected: true,
      },
    })

    const response = await GET(makeRequest('order', `om_selected_org=${HOME_ORG_ID}`))

    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 403 when resolveFeatureCheckContext flags outsideScope', async () => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: HOME_ORG_ID,
      allowedOrganizationIds: [AUTHORIZED_ORG_ID],
      outsideScope: true,
      scope: {
        selectedId: HOME_ORG_ID,
        filterIds: [HOME_ORG_ID],
        allowedIds: [AUTHORIZED_ORG_ID],
        tenantId: TENANT_ID,
      },
    })

    const response = await GET(makeRequest('order', `om_selected_org=${HOME_ORG_ID}`))

    expect(response.status).toBe(403)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it.each([
    ['empty allowedIds', { selectedId: null, filterIds: [AUTHORIZED_ORG_ID], allowedIds: [], tenantId: TENANT_ID }],
    ['empty filterIds', { selectedId: null, filterIds: [], allowedIds: [AUTHORIZED_ORG_ID], tenantId: TENANT_ID }],
  ])('returns 403 before RBAC or DB reads on explicitly empty scope (%s)', async (_label, scope) => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: null,
      allowedOrganizationIds: scope.allowedIds,
      scope,
    })

    const response = await GET(makeRequest('order'))

    expect(response.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(mockActionLogService.list).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on unresolved scope sentinel', async () => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: null,
      allowedOrganizationIds: null,
      scope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: null,
      },
    })

    const response = await GET(makeRequest('quote'))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('returns 403 when non-superadmin scope tenantId differs from auth tenantId', async () => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: AUTHORIZED_ORG_ID,
      allowedOrganizationIds: [AUTHORIZED_ORG_ID],
      scope: {
        selectedId: AUTHORIZED_ORG_ID,
        filterIds: [AUTHORIZED_ORG_ID],
        allowedIds: [AUTHORIZED_ORG_ID],
        tenantId: FOREIGN_TENANT_ID,
      },
    })

    const response = await GET(makeRequest('order'))

    expect(response.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('resolves feature-scoped organizations via resolveFeatureCheckContext and scopes reads to authorized org under __all__', async () => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: AUTHORIZED_ORG_ID,
      allowedOrganizationIds: [AUTHORIZED_ORG_ID],
      scope: {
        selectedId: null,
        filterIds: [AUTHORIZED_ORG_ID],
        allowedIds: [AUTHORIZED_ORG_ID],
        tenantId: TENANT_ID,
      },
    })

    const response = await GET(makeRequest('quote', 'om_selected_org=__all__'))

    expect(response.status).toBe(200)
    expect(resolveFeatureCheckContext).toHaveBeenCalledWith(expect.objectContaining({
      requiredFeatures: ['sales.quotes.view'],
    }))
    expect(resolveOrganizationScopeForRequest).not.toHaveBeenCalled()
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.quotes.view'], {
      tenantId: TENANT_ID,
      organizationId: null,
    })
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.quotes.view'], {
      tenantId: TENANT_ID,
      organizationId: AUTHORIZED_ORG_ID,
    })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      {
        id: DOCUMENT_ID,
        tenantId: TENANT_ID,
        organizationId: { $in: [AUTHORIZED_ORG_ID] },
        deletedAt: null,
      },
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: undefined },
    )
    expect(resolveRouteRecordReadGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        auth: expect.objectContaining({ tenantId: TENANT_ID, orgId: null }),
        requiredFeatures: ['sales.quotes.view'],
      }),
    )
    expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: AUTHORIZED_ORG_ID,
    }))
    expect(findWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: AUTHORIZED_ORG_ID,
      }),
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: AUTHORIZED_ORG_ID },
    )
    expect(redactActionLogEntries).toHaveBeenCalledWith(
      expect.anything(),
      mockEm,
      { tenantId: TENANT_ID, organizationId: AUTHORIZED_ORG_ID },
      USER_ID,
      [],
    )
  })

  it('returns 404 when per-document-organization RBAC check denies access', async () => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: null,
      allowedOrganizationIds: [AUTHORIZED_ORG_ID, HOME_ORG_ID],
      scope: {
        selectedId: null,
        filterIds: [AUTHORIZED_ORG_ID, HOME_ORG_ID],
        allowedIds: [AUTHORIZED_ORG_ID, HOME_ORG_ID],
        tenantId: TENANT_ID,
      },
    })
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: DOCUMENT_ID,
      organizationId: HOME_ORG_ID,
    } as never)
    mockRbac.userHasAllFeatures
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)

    const response = await GET(makeRequest('order', 'om_selected_org=__all__'))

    expect(response.status).toBe(404)
    expect(mockActionLogService.list).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('allows superadmin under __all__ without imposing an organization filter', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      isSuperAdmin: true,
    })
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: null,
      allowedOrganizationIds: null,
      scope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      },
    })
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: DOCUMENT_ID,
      organizationId: OTHER_ORG_ID,
    } as never)

    const response = await GET(makeRequest('order', 'om_selected_org=__all__'))

    expect(response.status).toBe(200)
    expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: undefined,
    }))
    const noteFilter = jest.mocked(findWithDecryption).mock.calls[0]?.[2]
    expect(noteFilter).not.toHaveProperty('organizationId')
  })

  it('verifies child-organization feature access when reading a descendant document under a selected parent org', async () => {
    const childOrgId = '77777777-7777-4777-8777-777777777777'
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: AUTHORIZED_ORG_ID,
      allowedOrganizationIds: [AUTHORIZED_ORG_ID, childOrgId],
      scope: {
        selectedId: AUTHORIZED_ORG_ID,
        filterIds: [AUTHORIZED_ORG_ID, childOrgId],
        allowedIds: [AUTHORIZED_ORG_ID, childOrgId],
        tenantId: TENANT_ID,
      },
    })
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: DOCUMENT_ID,
      organizationId: childOrgId,
    } as never)

    const response = await GET(makeRequest('order', `om_selected_org=${AUTHORIZED_ORG_ID}`))

    expect(response.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.orders.view'], {
      tenantId: TENANT_ID,
      organizationId: AUTHORIZED_ORG_ID,
    })
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.orders.view'], {
      tenantId: TENANT_ID,
      organizationId: childOrgId,
    })
    expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: childOrgId,
    }))
    expect(findWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: childOrgId,
      }),
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: childOrgId },
    )
  })

  it('scopes SalesNote reads to the document organization for unrestricted non-superadmin under __all__', async () => {
    jest.mocked(resolveFeatureCheckContext).mockResolvedValue({
      organizationId: null,
      allowedOrganizationIds: null,
      scope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      },
    })
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: DOCUMENT_ID,
      organizationId: OTHER_ORG_ID,
    } as never)

    const response = await GET(makeRequest('quote', 'om_selected_org=__all__'))

    expect(response.status).toBe(200)
    expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
    }))
    expect(findWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: OTHER_ORG_ID,
      }),
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
    )
  })
})
