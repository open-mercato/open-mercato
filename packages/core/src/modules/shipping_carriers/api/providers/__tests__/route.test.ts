/** @jest-environment node */
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '11111111-1111-4111-8111-222222222222'
const homeOrgId = '22222222-2222-4222-8222-222222222222'
const selectedOrgId = '33333333-3333-4333-8333-333333333333'
const outsideOrgId = '44444444-4444-4444-8444-444444444444'
const userId = '55555555-5555-4555-8555-555555555555'

type MockAuth = {
  sub?: string | null
  tenantId?: string | null
  actorTenantId?: string | null
  orgId?: string | null
  isSuperAdmin?: boolean
  isApiKey?: boolean
} | null

let authValue: MockAuth = { sub: userId, tenantId, orgId: homeOrgId }
let scopeValue: OrganizationScope = {
  selectedId: homeOrgId,
  filterIds: [homeOrgId],
  allowedIds: [homeOrgId],
  tenantId,
}
let featureRejected = false
let features: string[] = ['shipping_carriers.manage']
let featuresByOrg: Record<string, string[]> | null = null
let isSuperAdminAcl = false

const loadAclMock = jest.fn(async () => ({ isSuperAdmin: isSuperAdminAcl }))
const userHasAllFeaturesMock = jest.fn(
  async (_subject: string, required: string[], scope: { tenantId: string | null; organizationId: string | null }) => {
    if (isSuperAdminAcl) return true
    const granted = (featuresByOrg && scope.organizationId ? featuresByOrg[scope.organizationId] : undefined) ?? features
    return hasAllFeatures(granted, required)
  },
)

const rbacServiceMock: {
  loadAcl?: typeof loadAclMock
  userHasAllFeatures?: typeof userHasAllFeaturesMock
} = {
  loadAcl: loadAclMock,
  userHasAllFeatures: userHasAllFeaturesMock,
}

const containerResolveMock = jest.fn((key: string) => {
  if (key === 'rbacService') return rbacServiceMock
  throw new Error(`[internal] Unexpected service: ${key}`)
})

const createRequestContainerMock = jest.fn(async () => ({
  resolve: containerResolveMock,
}))

const resolveOrganizationScopeForRequestMock = jest.fn(async () => scopeValue)
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => featureRejected)
const listShippingAdaptersMock = jest.fn(() => [
  { providerKey: 'mock_carrier' },
  { providerKey: 'inpost' },
])
const translateMock = jest.fn((_key: string, fallback?: string) => fallback ?? _key)
const reportErrorMock = jest.fn()
const loggerWarnMock = jest.fn()

const getAuthFromRequestMock = jest.fn(async () => authValue)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('../../../lib/adapter-registry', () => ({
  listShippingAdapters: (...args: unknown[]) => listShippingAdaptersMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: translateMock, t: translateMock })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    warn: (...args: unknown[]) => loggerWarnMock(...args),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: function child() { return this },
  }),
}))

import { GET } from '../route'

function buildRequest(method = 'GET'): Request {
  return new Request('http://localhost/api/shipping-carriers/providers', { method })
}

describe('GET /api/shipping-carriers/providers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    authValue = { sub: userId, tenantId, orgId: homeOrgId }
    scopeValue = {
      selectedId: homeOrgId,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
    }
    featureRejected = false
    features = ['shipping_carriers.manage']
    featuresByOrg = null
    isSuperAdminAcl = false
    rbacServiceMock.loadAcl = loadAclMock
    rbacServiceMock.userHasAllFeatures = userHasAllFeaturesMock
  })

  it.each<MockAuth>([
    null,
    {},
    { tenantId },
    { sub: userId },
    { sub: userId, tenantId: null, isSuperAdmin: false },
  ])('returns 401 when auth is missing required identity or tenant: %j', async (candidate) => {
    authValue = candidate
    const res = await GET(buildRequest())
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('authorizes in the resolved selected organization rather than home auth.orgId', async () => {
    scopeValue = {
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [homeOrgId, selectedOrgId],
      tenantId,
    }
    featuresByOrg = {
      [homeOrgId]: ['shipping_carriers.view'],
      [selectedOrgId]: ['shipping_carriers.manage'],
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      providers: [{ providerKey: 'mock_carrier' }, { providerKey: 'inpost' }],
    })
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: selectedOrgId,
    })
  })

  it('allows an authorized floating user whose home auth.orgId is null', async () => {
    authValue = { sub: userId, tenantId, orgId: null }
    scopeValue = {
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [selectedOrgId],
      tenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      providers: [{ providerKey: 'mock_carrier' }, { providerKey: 'inpost' }],
    })
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: selectedOrgId,
    })
  })

  it('allows unrestricted tenant-wide callers under __all__ selection', async () => {
    authValue = { sub: userId, tenantId, orgId: null }
    scopeValue = {
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(200)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: null,
    })
  })

  it('allows verified superadmin under __all__ and cross-tenant selection', async () => {
    authValue = { sub: userId, tenantId, orgId: null, isSuperAdmin: true }
    isSuperAdminAcl = true
    scopeValue = {
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: otherTenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(200)
    expect(loadAclMock).toHaveBeenCalledWith(userId, { tenantId, organizationId: null })
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId: otherTenantId,
      organizationId: null,
    })
  })

  it('returns 422 organization_selection_invalid and expires cookie on GET when selection is rejected', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
      selectionRejected: true,
    }

    const res = await GET(buildRequest('GET'))
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).toContain('om_selected_org=;')
    expect(setCookie).toContain('Max-Age=0')
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid for superadmin with a stale selected org cookie', async () => {
    authValue = { sub: userId, tenantId, orgId: homeOrgId, isSuperAdmin: true }
    isSuperAdminAcl = true
    scopeValue = {
      selectedId: null,
      filterIds: [homeOrgId],
      allowedIds: null,
      tenantId,
      selectionRejected: true,
    }

    const res = await GET(buildRequest('GET'))
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when selection was rejected by feature scope', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [],
      allowedIds: [homeOrgId],
      tenantId,
      selectionRejected: true,
    }
    featureRejected = true

    const res = await GET(buildRequest('GET'))
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when allowedIds is explicitly empty even if selectionRejected is set', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
      selectionRejected: true,
    }

    const res = await GET(buildRequest('GET'))
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when filterIds is explicitly empty', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId,
    }

    const res = await GET(buildRequest('GET'))
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when derived selectedId is outside allowedIds or filterIds', async () => {
    scopeValue = {
      selectedId: outsideOrgId,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
    }

    const res = await GET(buildRequest('GET'))
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 403 when resolved tenant does not match non-superadmin tenant', async () => {
    scopeValue = {
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [selectedOrgId],
      tenantId: otherTenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(403)
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('fails closed when forged isSuperAdmin token has no tenant and loadAcl denies superadmin', async () => {
    authValue = { sub: userId, tenantId: null, orgId: null, isSuperAdmin: true }
    isSuperAdminAcl = false
    scopeValue = {
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [selectedOrgId],
      tenantId: otherTenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(401)
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 403 when caller lacks shipping_carriers.manage in effective organization scope', async () => {
    scopeValue = {
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [homeOrgId, selectedOrgId],
      tenantId,
    }
    featuresByOrg = {
      [homeOrgId]: ['shipping_carriers.manage'],
      [selectedOrgId]: ['shipping_carriers.view'],
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(403)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: selectedOrgId,
    })
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 and reports telemetry error when rbacService cannot be resolved', async () => {
    containerResolveMock.mockImplementationOnce(() => {
      throw new Error('Missing registration: rbacService')
    })

    const res = await GET(buildRequest())
    expect(res.status).toBe(403)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'shipping_carriers',
        code: 'shipping_carriers.providers.rbac_resolve_failed',
      }),
    )
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 and reports telemetry error when loadAcl throws', async () => {
    authValue = { sub: userId, tenantId, orgId: homeOrgId, isSuperAdmin: true }
    loadAclMock.mockRejectedValueOnce(new Error('RBAC backend unavailable'))

    const res = await GET(buildRequest())
    expect(res.status).toBe(403)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'shipping_carriers',
        code: 'shipping_carriers.providers.acl_load_failed',
      }),
    )
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 503 with Retry-After on transient DB error during loadAcl or feature check', async () => {
    const transientErr = Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' })
    authValue = { sub: userId, tenantId, orgId: homeOrgId, isSuperAdmin: true }
    loadAclMock.mockRejectedValueOnce(transientErr)

    const aclRes = await GET(buildRequest())
    expect(aclRes.status).toBe(503)
    expect(aclRes.headers.get('retry-after')).toBe('2')
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()

    authValue = { sub: userId, tenantId, orgId: homeOrgId }
    userHasAllFeaturesMock.mockRejectedValueOnce(transientErr)

    const featureRes = await GET(buildRequest())
    expect(featureRes.status).toBe(503)
    expect(featureRes.headers.get('retry-after')).toBe('2')
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 and reports telemetry error when userHasAllFeatures throws', async () => {
    userHasAllFeaturesMock.mockRejectedValueOnce(new Error('Feature check failed'))

    const res = await GET(buildRequest())
    expect(res.status).toBe(403)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'shipping_carriers',
        code: 'shipping_carriers.providers.feature_check_failed',
      }),
    )
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('uses dispatcher-provided ctx.auth without re-resolving getAuthFromRequest (including null auth)', async () => {
    const okRes = await GET(buildRequest(), {
      auth: { sub: userId, tenantId, orgId: homeOrgId, roles: [] },
    })
    expect(okRes.status).toBe(200)
    expect(getAuthFromRequestMock).not.toHaveBeenCalled()
    expect(await okRes.json()).toEqual({
      providers: [{ providerKey: 'mock_carrier' }, { providerKey: 'inpost' }],
    })

    const unauthRes = await GET(buildRequest(), { auth: null })
    expect(unauthRes.status).toBe(401)
    expect(getAuthFromRequestMock).not.toHaveBeenCalled()
  })

  it('handles malformed cookie scope with 422 and expires cookie on GET without treating it as 403', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId,
      selectionRejected: true,
    }

    const res = await GET(buildRequest('GET'))
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('returns 422 without set-cookie on non-GET method when selection is rejected', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
      selectionRejected: true,
    }

    const res = await GET(buildRequest('HEAD'))
    expect(res.status).toBe(422)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('authorizes api_key subjects in their resolved organization scope', async () => {
    const apiKeySub = `api_key:${userId}`
    authValue = { sub: apiKeySub, tenantId, orgId: homeOrgId, isApiKey: true }
    scopeValue = {
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [selectedOrgId],
      tenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(200)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(apiKeySub, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: selectedOrgId,
    })
  })

  it('verifies concrete candidate organizations rather than null when multiple live orgs are in scope', async () => {
    authValue = { sub: userId, tenantId, orgId: null }
    scopeValue = {
      selectedId: null,
      filterIds: [homeOrgId, selectedOrgId],
      allowedIds: [homeOrgId, selectedOrgId],
      tenantId,
    }
    featuresByOrg = {
      [homeOrgId]: ['shipping_carriers.view'],
      [selectedOrgId]: ['shipping_carriers.view'],
    }

    const deniedRes = await GET(buildRequest())
    expect(deniedRes.status).toBe(403)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: homeOrgId,
    })
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: selectedOrgId,
    })
    expect(userHasAllFeaturesMock).not.toHaveBeenCalledWith(userId, ['shipping_carriers.manage'], {
      tenantId,
      organizationId: null,
    })

    featuresByOrg = {
      [homeOrgId]: ['shipping_carriers.view'],
      [selectedOrgId]: ['shipping_carriers.manage'],
    }
    const allowedRes = await GET(buildRequest())
    expect(allowedRes.status).toBe(200)
  })

  it('fails closed with 401 when loadAcl is missing for a tenantless superadmin claim', async () => {
    authValue = { sub: userId, tenantId: null, orgId: null, isSuperAdmin: true }
    rbacServiceMock.loadAcl = undefined
    scopeValue = {
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [selectedOrgId],
      tenantId: otherTenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(401)
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })

  it('uses actorTenantId when verifying cross-tenant superadmin ACL', async () => {
    authValue = { sub: userId, tenantId: otherTenantId, actorTenantId: tenantId, orgId: null, isSuperAdmin: true }
    isSuperAdminAcl = true
    scopeValue = {
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: otherTenantId,
    }

    const res = await GET(buildRequest())
    expect(res.status).toBe(200)
    expect(loadAclMock).toHaveBeenCalledWith(userId, { tenantId, organizationId: null })
  })

  it('fails closed with 403 when rbacService lacks userHasAllFeatures', async () => {
    rbacServiceMock.userHasAllFeatures = undefined

    const res = await GET(buildRequest())
    expect(res.status).toBe(403)
    expect(listShippingAdaptersMock).not.toHaveBeenCalled()
  })
})
