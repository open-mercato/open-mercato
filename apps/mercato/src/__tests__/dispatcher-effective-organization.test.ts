import { NextRequest } from 'next/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createLogger } from '@open-mercato/shared/lib/logger'

jest.mock('@/bootstrap-api', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({
  apiRouteFacades: [],
}))

jest.mock('@/.mercato/generated/backend-routes.generated', () => ({
  backendRoutes: [],
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ t: (_key: string, fallback?: string) => fallback ?? _key })),
}))

const rbacMock = {
  userHasAllFeatures: jest.fn(async () => true),
  loadAcl: jest.fn(async () => ({ features: [], isSuperAdmin: false, organizations: null })),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: jest.fn(() => rbacMock) })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
}))

import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { checkAuthorization } from '@/app/api/[...slug]/route'

const resolveFeatureCheckContextMock = resolveFeatureCheckContext as jest.MockedFunction<typeof resolveFeatureCheckContext>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'

function buildAuth(): AuthContext {
  return { sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID }
}

function buildRequest(method: string): NextRequest {
  return new NextRequest('http://localhost:3001/api/example/items', { method })
}

function mockFeatureContext(flags: { adjusted?: boolean; outsideScope?: boolean }) {
  resolveFeatureCheckContextMock.mockResolvedValue({
    organizationId: ORGANIZATION_ID,
    allowedOrganizationIds: [ORGANIZATION_ID],
    scope: { selectedId: ORGANIZATION_ID, filterIds: [ORGANIZATION_ID], allowedIds: [ORGANIZATION_ID], tenantId: TENANT_ID },
    ...flags,
  })
}

describe('checkAuthorization effective organization', () => {
  beforeEach(() => {
    resolveFeatureCheckContextMock.mockReset()
    rbacMock.userHasAllFeatures.mockClear()
    rbacMock.loadAcl.mockClear()
  })

  it('binds the route feature context without an adjustment', async () => {
    mockFeatureContext({})
    const request = buildRequest('POST')

    const response = await checkAuthorization({ requireFeatures: ['example.manage'] }, buildAuth(), request)

    expect(response).toBeNull()
    expect(resolveFeatureCheckContextMock).toHaveBeenCalledWith(expect.objectContaining({ requiredFeatures: ['example.manage'] }))
    expect(getRouteFeatureContext(request)).toEqual({
      requireFeatures: ['example.manage'],
      effectiveOrganizationId: ORGANIZATION_ID,
    })
  })

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('rejects an adjusted selection on %s with 409', async (method) => {
    mockFeatureContext({ adjusted: true })

    const response = await checkAuthorization({ requireFeatures: ['example.manage'] }, buildAuth(), buildRequest(method))

    expect(response?.status).toBe(409)
    await expect(response?.json()).resolves.toMatchObject({ code: 'ORGANIZATION_SELECTION_ADJUSTED' })
  })

  it('lets an adjusted read through and marks the route context', async () => {
    mockFeatureContext({ adjusted: true })
    const request = buildRequest('GET')

    const response = await checkAuthorization({ requireFeatures: ['example.view'] }, buildAuth(), request)

    expect(response).toBeNull()
    expect(getRouteFeatureContext(request)?.organizationAdjusted).toBe(true)
  })

  it('rejects an organization outside the scope with 403 without reloading ACL or logging denial details', async () => {
    mockFeatureContext({ outsideScope: true })
    const debugSpy = jest.spyOn(createLogger('api'), 'debug').mockImplementation(() => {})
    const warnSpy = jest.spyOn(createLogger('api'), 'warn').mockImplementation(() => {})

    try {
      const response = await checkAuthorization({ requireFeatures: ['example.view'] }, buildAuth(), buildRequest('GET'))

      expect(response?.status).toBe(403)
      await expect(response?.json()).resolves.toMatchObject({ code: 'ORGANIZATION_OUTSIDE_SCOPE' })
      expect(rbacMock.userHasAllFeatures).not.toHaveBeenCalled()
      expect(rbacMock.loadAcl).not.toHaveBeenCalled()
      expect(debugSpy).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      debugSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })
})
