/**
 * Tests the backend catch-all route guarding for requireFeatures.
 */
import React from 'react'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

jest.mock('@/.mercato/generated/backend-route-shards.generated', () => ({
  backendRouteFacades: [],
}))

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

import BackendCatchAll from '@/app/(backend)/backend/[...slug]/page'
import * as organizationScope from '@open-mercato/core/modules/directory/utils/organizationScope'
import { PageAccessProvider, type PageAccessContextValue } from '@open-mercato/ui/backend/access/PageAccessContext'

// Mock UI breadcrumb component to avoid UI package dependency
jest.mock('@open-mercato/ui/backend/AppShell', () => ({
  ApplyBreadcrumb: () => React.createElement('div', null, 'Breadcrumb'),
}))

// Mock UI CrudForm to avoid importing ESM-only deps like remark-gfm in Jest
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: () => React.createElement('form', null, React.createElement('div', null, 'CrudFormMock')),
}))

const cookieStore = { get: jest.fn() }
const cookiesMock = jest.fn(() => cookieStore)
jest.mock('next/headers', () => ({
  cookies: () => cookiesMock(),
}))

// Mock registry to return a match with requireFeatures
jest.mock('@open-mercato/shared/modules/registry', () => ({
  findRouteManifestMatch: jest.fn(() => ({
    route: {
      requireAuth: true,
      requireRoles: [],
      requireFeatures: ['entities.records.view'],
      title: 'Test',
      load: async () => () => React.createElement('div', null, 'OK'),
      Component: () => React.createElement('div', null, 'OK'),
    },
    params: {},
  })),
  getBackendRouteManifests: jest.fn(() => []),
  registerBackendRouteManifests: jest.fn(),
}))

jest.mock('@/.mercato/generated/backend-middleware.generated', () => ({
  backendMiddlewareEntries: [
    {
      moduleId: 'security',
      middleware: [
        {
          id: 'security.backend.mfa-enforcement',
          mode: 'backend',
          target: '/backend*',
          run: async (context: { auth: { sub?: string }; ensureContainer: () => Promise<{ resolve: (key: string) => unknown }> }) => {
            if (!context.auth?.sub) return { action: 'continue' as const }
            const container = await context.ensureContainer()
            const service = container.resolve('mfaEnforcementService') as {
              checkUserCompliance: (userId: string) => Promise<{ compliant: boolean; enforced: boolean }>
            } | null
            if (!service) return { action: 'continue' as const }
            const compliance = await service.checkUserCompliance(context.auth.sub)
            if (!compliance.enforced || compliance.compliant) return { action: 'continue' as const }
            return {
              action: 'redirect' as const,
              location: '/backend/profile/security/mfa?redirect=%2Fbackend%2Fentities%2Frecords&reason=mfa_enrollment_required',
            }
          },
        },
      ],
    },
  ],
}))

// Mock auth cookie reader
jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({
  getStaffAuthForServerRender: jest.fn(),
}))

// Mock DI container
const mockRbac = {
  userHasAllFeatures: jest.fn<
    ReturnType<RbacService['userHasAllFeatures']>,
    Parameters<RbacService['userHasAllFeatures']>
  >()
}
const mockMfaEnforcement = {
  checkUserCompliance: jest.fn<Promise<{ compliant: boolean; enforced: boolean; deadline?: Date }>, [string]>(),
}
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'rbacService') return mockRbac
      if (key === 'mfaEnforcementService') return mockMfaEnforcement
      return null
    },
  }),
}))

// Mock next/navigation redirect and notFound
const redirect = jest.fn((href?: string) => { throw new Error('REDIRECT ' + href) })
const notFound = jest.fn(() => { throw new Error('NOT_FOUND') })
jest.mock('next/navigation', () => ({
  redirect: (href?: string) => redirect(href),
  notFound: () => notFound(),
}))

const mockResolveSupportedLocales = jest.fn(async () => ['en', 'de'])
const mockResolveTranslations = jest.fn(async (_options: { supportedLocales: readonly string[] }) => ({
  translate: (_key: string, fallback: string) => fallback,
}))

jest.mock('@open-mercato/shared/lib/i18n/server-render', () => ({
  resolveSupportedLocalesForServerRender: () => mockResolveSupportedLocales(),
}))

// Mock i18n translations used by renderAccessDenied
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: (options: { supportedLocales: readonly string[] }) => mockResolveTranslations(options),
}))

// Mock AccessDeniedMessage component
jest.mock('@open-mercato/ui/backend/detail', () => ({
  AccessDeniedMessage: (props: any) => React.createElement('div', { 'data-testid': 'access-denied' }, props.label),
}))

// Mock next/link
jest.mock('next/link', () => (props: any) => React.createElement('a', { href: props.href }, props.children))

type GetStaffAuthForServerRender = typeof import('@open-mercato/shared/lib/auth/server-render')['getStaffAuthForServerRender']

async function setAuthMock(value: Awaited<ReturnType<GetStaffAuthForServerRender>>) {
  const authModule = await import('@open-mercato/shared/lib/auth/server-render')
  const mocked = authModule.getStaffAuthForServerRender as jest.MockedFunction<GetStaffAuthForServerRender>
  mocked.mockResolvedValue(value)
}

function findPageAccessValue(node: unknown): PageAccessContextValue | null | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findPageAccessValue(child)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (!React.isValidElement(node)) return undefined
  const props = node.props as { value?: PageAccessContextValue | null; children?: unknown }
  if (node.type === PageAccessProvider) return props.value
  return findPageAccessValue(props.children)
}

describe('Backend requireFeatures guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockMfaEnforcement.checkUserCompliance.mockResolvedValue({ compliant: true, enforced: false })
    cookieStore.get.mockReset()
    cookieStore.get.mockReturnValue(undefined)
    cookiesMock.mockClear()
  })

  it('renders component when features are satisfied', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: [] })

    const el = await BackendCatchAll({ params: Promise.resolve({ slug: ['entities', 'records'] }) })
    expect(el).toBeTruthy()
    expect(redirect).not.toHaveBeenCalled()
  })

  it('redirects to refresh if not authenticated', async () => {
    await setAuthMock(null)

    await expect(
      BackendCatchAll({ params: Promise.resolve({ slug: ['entities', 'records'] }) })
    ).rejects.toThrow(/REDIRECT \/api\/auth\/session\/refresh/)
  })

  it('renders access denied when RBAC denies required features', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: [] })
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

    const el = await BackendCatchAll({ params: Promise.resolve({ slug: ['entities', 'records'] }) })
    expect(el).toBeTruthy()
    expect(mockResolveSupportedLocales).toHaveBeenCalledTimes(1)
    expect(mockResolveTranslations).toHaveBeenCalledWith({ supportedLocales: ['en', 'de'] })
    expect(redirect).not.toHaveBeenCalled()
  })

  it('renders access denied when user lacks required roles', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: ['employee'] })
    const { findRouteManifestMatch } = await import('@open-mercato/shared/modules/registry')
    const mocked = findRouteManifestMatch as jest.MockedFunction<typeof findRouteManifestMatch>
    mocked.mockReturnValueOnce({
      route: {
        requireAuth: true,
        requireRoles: ['admin'],
        requireFeatures: [],
        title: 'Admin Only',
        load: async () => () => React.createElement('div', null, 'Admin'),
        Component: () => React.createElement('div', null, 'Admin'),
      },
      params: {},
    } as any)

    const el = await BackendCatchAll({ params: Promise.resolve({ slug: ['admin', 'page'] }) })
    expect(el).toBeTruthy()
    expect(redirect).not.toHaveBeenCalled()
  })

  it('redirects to MFA enrollment page when enforcement is active and user is not compliant', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: [] })
    mockMfaEnforcement.checkUserCompliance.mockResolvedValueOnce({ compliant: false, enforced: true })

    await expect(
      BackendCatchAll({ params: Promise.resolve({ slug: ['entities', 'records'] }) }),
    ).rejects.toThrow(/REDIRECT \/backend\/profile\/security\/mfa\?/)
  })

  it('allows access when requireAnyFeatures matches at least one granted feature', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: [] })
    const { findRouteManifestMatch } = await import('@open-mercato/shared/modules/registry')
    const mocked = findRouteManifestMatch as jest.MockedFunction<typeof findRouteManifestMatch>
    mocked.mockReturnValueOnce({
      route: {
        requireAuth: true,
        requireAnyFeatures: ['security.admin.manage', 'security.portal_mfa.manage'],
        title: 'MFA Enforcement',
        load: async () => () => React.createElement('div', { 'data-testid': 'enforcement-page' }, 'Enforcement'),
        Component: () => React.createElement('div', null, 'Enforcement'),
      },
      params: {},
    } as any)
    mockRbac.userHasAllFeatures
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)

    const el = await BackendCatchAll({ params: Promise.resolve({ slug: ['security', 'enforcement'] }) })
    expect(el).toBeTruthy()
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('u1', ['security.admin.manage'], expect.anything())
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('u1', ['security.portal_mfa.manage'], expect.anything())
  })

  it('publishes the page features without an effective organization when no override is registered', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: [] })
    const el = await BackendCatchAll({ params: Promise.resolve({ slug: ['entities', 'records'] }) })
    expect(findPageAccessValue(el)).toEqual({ effectiveOrganizationId: null, requiredFeatures: ['entities.records.view'], pageTitle: 'Test' })
  })

  it('publishes the page title and title key from the route metadata', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: [] })
    const { findRouteManifestMatch } = await import('@open-mercato/shared/modules/registry')
    const mocked = findRouteManifestMatch as jest.MockedFunction<typeof findRouteManifestMatch>
    mocked.mockReturnValueOnce({
      route: {
        requireAuth: true,
        requireFeatures: ['entities.records.view'],
        title: 'Records',
        titleKey: 'entities.records.title',
        load: async () => () => React.createElement('div', null, 'OK'),
      },
      params: {},
    } as any)
    const el = await BackendCatchAll({ params: Promise.resolve({ slug: ['entities', 'records'] }) })
    expect(findPageAccessValue(el)).toEqual({
      effectiveOrganizationId: null,
      requiredFeatures: ['entities.records.view'],
      pageTitle: 'Records',
      pageTitleKey: 'entities.records.title',
    })
  })

  it('publishes the resolved effective organization when an rbacService override is registered', async () => {
    await setAuthMock({ sub: 'u1', tenantId: 't1', orgId: 'o1', roles: [] })
    const resolveSpy = jest.spyOn(organizationScope, 'resolveFeatureCheckContext').mockResolvedValue({
      organizationId: 'org-effective',
      allowedOrganizationIds: ['org-effective'],
      scope: { tenantId: 't1', selectedId: 'org-effective', filterIds: ['org-effective'], allowedIds: ['org-effective'] },
      adjusted: true,
    })
    const rbacWithOverride = mockRbac as typeof mockRbac & { resolveEffectiveOrganization?: () => Promise<null> }
    rbacWithOverride.resolveEffectiveOrganization = async () => null
    try {
      const el = await BackendCatchAll({ params: Promise.resolve({ slug: ['entities', 'records'] }) })
      expect(findPageAccessValue(el)).toEqual({
        effectiveOrganizationId: 'org-effective',
        requiredFeatures: ['entities.records.view'],
        adjusted: true,
        pageTitle: 'Test',
      })
    } finally {
      delete rbacWithOverride.resolveEffectiveOrganization
      resolveSpy.mockRestore()
    }
  })
})
