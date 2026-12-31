import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '44444444-4444-4444-8444-444444444444'

const mockCreateRequestContainer = jest.fn()
const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockTranslate = jest.fn((key: string, fallback?: string) => fallback ?? key)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: mockTranslate }),
}))

type Acl = {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
}

const em = { findOne: jest.fn(async () => null), find: jest.fn(async () => []) }

const rbacService = {
  loadAcl: jest.fn<Promise<Acl>, [string, { tenantId: string | null; organizationId: string | null }]>(
    async () => ({ isSuperAdmin: false, features: ['documents.view'], organizations: null }),
  ),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') return rbacService
    if (name === 'organizationScopeService') {
      return {
        resolve: jest.fn(),
        resolveFresh: jest.fn(),
        resolveForRequest: (input: unknown) => mockResolveOrganizationScopeForRequest(input),
      }
    }
    if (name === 'authPrincipalService') {
      return {
        principalExists: jest.fn(),
        resolveLabels: jest.fn(),
        filterActiveRoleIds: jest.fn(async (ids: string[]) => ids),
        listSuperAdminUserIds: jest.fn(async () => []),
        resolveActiveUserRoleIds: jest.fn(async () => []),
      }
    }
    if (name === 'apiKeyPrincipalService') {
      return {
        resolveAssignedRoleIds: jest.fn(async () => []),
      }
    }
    throw new Error(`Unexpected dependency: ${name}`)
  }),
}

function makeAuth(overrides: Record<string, unknown> = {}) {
  return {
    sub: USER_ID,
    userId: USER_ID,
    tenantId: TENANT_ID,
    orgId: HOME_ORG_ID,
    roles: [],
    ...overrides,
  }
}

describe('documents API authorized organization scope enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateRequestContainer.mockResolvedValue(container)
    mockGetAuthFromRequest.mockResolvedValue(makeAuth())
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: TENANT_ID,
    })
    rbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['documents.view', 'documents.create'],
      organizations: [ALLOWED_ORG_ID],
    })
  })

  async function resolveWith(request: Request, features = ['documents.view']) {
    const { resolveDocumentsContext } = await import('../_shared')
    return resolveDocumentsContext(request, features)
  }

  it('loads preliminary actorAcl with organizationId: null instead of raw auth.orgId', async () => {
    const ctx = await resolveWith(
      new Request('http://localhost/api/documents', {
        headers: { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${ALLOWED_ORG_ID}` },
      }),
    )

    expect(ctx.organizationId).toBe(ALLOWED_ORG_ID)
    expect(rbacService.loadAcl).toHaveBeenNthCalledWith(1, USER_ID, {
      tenantId: TENANT_ID,
      organizationId: null,
    })
    expect(rbacService.loadAcl).toHaveBeenNthCalledWith(2, USER_ID, {
      tenantId: TENANT_ID,
      organizationId: ALLOWED_ORG_ID,
    })
  })

  it('fails closed with 403 when organizationScopeService returns null or missing tenantId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(null)
    await expect(resolveWith(new Request('http://localhost/api/documents'))).rejects.toMatchObject({
      status: 403,
    })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: null,
    })
    await expect(resolveWith(new Request('http://localhost/api/documents'))).rejects.toMatchObject({
      status: 403,
    })
  })

  it('fails closed with 403 when non-superadmin resolved scope tenant differs from auth.tenantId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: FOREIGN_TENANT_ID,
    })

    await expect(resolveWith(new Request('http://localhost/api/documents'))).rejects.toMatchObject({
      status: 403,
    })
  })

  it('never falls back to home auth.orgId when scope has no selectedId for a restricted user', async () => {
    mockGetAuthFromRequest.mockResolvedValue(makeAuth({ orgId: HOME_ORG_ID }))
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const ctx = await resolveWith(new Request('http://localhost/api/documents'))
    expect(ctx.organizationId).toBe(ALLOWED_ORG_ID)
    expect(ctx.auth.orgId).toBe(ALLOWED_ORG_ID)
  })

  it('returns 400 organization_scope_required (not home auth.orgId) when unrestricted non-superadmin selects __all__', async () => {
    mockGetAuthFromRequest.mockResolvedValue(makeAuth({
      orgId: HOME_ORG_ID,
      actorOrgId: HOME_ORG_ID,
      isSuperAdmin: false,
    }))
    rbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['documents.view'],
      organizations: null,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    await expect(resolveWith(
      new Request('http://localhost/api/documents', {
        headers: { cookie: `${SELECTED_ORGANIZATION_COOKIE}=__all__` },
      }),
    )).rejects.toMatchObject({
      status: 400,
      body: { code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
    })
  })

  it('ignores stale superadmin token claims and refuses actorOrgId fallback when live ACL is not superadmin', async () => {
    mockGetAuthFromRequest.mockResolvedValue(makeAuth({
      orgId: null,
      actorOrgId: HOME_ORG_ID,
      isSuperAdmin: true,
    }))
    rbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['documents.view'],
      organizations: null,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    await expect(resolveWith(new Request('http://localhost/api/documents'))).rejects.toMatchObject({
      status: 400,
      body: { code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
    })
  })

  it('fails closed with 403 on explicitly empty allowedIds even when selectionRejected is true', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    await expect(resolveWith(
      new Request('http://localhost/api/documents', {
        method: 'GET',
        headers: { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${HOME_ORG_ID}` },
      }),
    )).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed with 403 on explicitly empty filterIds without selectionRejected', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    await expect(resolveWith(new Request('http://localhost/api/documents'))).rejects.toMatchObject({
      status: 403,
    })
  })

  it('clears stale om_selected_org cookie on GET 422 and preserves headers through handleDocumentsRouteError', async () => {
    const { handleDocumentsRouteError, ORGANIZATION_SELECTION_INVALID_ERROR_CODE } = await import('../_shared')
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    let caught: unknown
    try {
      await resolveWith(
        new Request('http://localhost/api/documents', {
          method: 'GET',
          headers: { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${HOME_ORG_ID}` },
        }),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(CrudHttpError)
    const response = await handleDocumentsRouteError(caught, 'documents.list')
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
    await expect(response.json()).resolves.toMatchObject({
      code: ORGANIZATION_SELECTION_INVALID_ERROR_CODE,
    })
  })

  it('does not attach Set-Cookie on non-GET 422 selectionRejected', async () => {
    const { handleDocumentsRouteError, ORGANIZATION_SELECTION_INVALID_ERROR_CODE } = await import('../_shared')
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    let caught: unknown
    try {
      await resolveWith(
        new Request('http://localhost/api/documents', {
          method: 'POST',
          headers: { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${HOME_ORG_ID}` },
        }),
        ['documents.create'],
      )
    } catch (error) {
      caught = error
    }

    const response = await handleDocumentsRouteError(caught, 'documents.create')
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBeNull()
    await expect(response.json()).resolves.toMatchObject({
      code: ORGANIZATION_SELECTION_INVALID_ERROR_CODE,
    })
  })

  it('rejects concrete om_selected_org cookie that does not match scope.selectedId even without selectionRejected flag', async () => {
    const { handleDocumentsRouteError, ORGANIZATION_SELECTION_INVALID_ERROR_CODE } = await import('../_shared')
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: TENANT_ID,
    })

    let caught: unknown
    try {
      await resolveWith(
        new Request('http://localhost/api/documents', {
          method: 'GET',
          headers: { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${OTHER_ORG_ID}` },
        }),
      )
    } catch (error) {
      caught = error
    }

    const response = await handleDocumentsRouteError(caught, 'documents.list')
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    await expect(response.json()).resolves.toMatchObject({
      code: ORGANIZATION_SELECTION_INVALID_ERROR_CODE,
    })
  })

  it('rejects scope.selectedId outside scope.allowedIds', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: HOME_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: TENANT_ID,
    })

    await expect(resolveWith(new Request('http://localhost/api/documents'))).rejects.toMatchObject({
      status: 403,
    })
  })

  it('reads om_selected_org from a NextRequest-like cookies container when cookie header is absent', async () => {
    const { handleDocumentsRouteError, ORGANIZATION_SELECTION_INVALID_ERROR_CODE } = await import('../_shared')
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const nextLikeRequest = Object.assign(new Request('http://localhost/api/documents', { method: 'GET' }), {
      cookies: {
        get: (name: string) => (name === SELECTED_ORGANIZATION_COOKIE ? { value: OTHER_ORG_ID } : undefined),
      },
    })

    let caught: unknown
    try {
      await resolveWith(nextLikeRequest)
    } catch (error) {
      caught = error
    }

    const response = await handleDocumentsRouteError(caught, 'documents.list')
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    await expect(response.json()).resolves.toMatchObject({
      code: ORGANIZATION_SELECTION_INVALID_ERROR_CODE,
    })
  })

  it('returns 400 organization_scope_required for superadmin All-Organizations with no actorOrgId', async () => {
    mockGetAuthFromRequest.mockResolvedValue(makeAuth({
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    }))
    rbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: true,
      features: [],
      organizations: null,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    await expect(resolveWith(new Request('http://localhost/api/documents'))).rejects.toMatchObject({
      status: 400,
      body: { code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
    })
  })
})
