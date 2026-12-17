import { RawQueryFragment } from '@mikro-orm/core'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

jest.mock('@/.mercato/generated/frontend-routes.generated', () => ({
  frontendRoutes: [],
}), { virtual: true })

jest.mock('@/.mercato/generated/frontend-middleware.generated', () => ({
  frontendMiddlewareEntries: [],
}), { virtual: true })

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

const routeLoad = jest.fn(async () => (props: any) => (
  <div data-testid="portal-page">{props.params.orgSlug}</div>
))

jest.mock('@open-mercato/shared/modules/registry', () => ({
  findRouteManifestMatch: jest.fn(() => ({
    route: {
      requireCustomerAuth: true,
      requireCustomerFeatures: ['portal.dashboard.view'],
      title: 'Dashboard',
      load: routeLoad,
    },
    params: { orgSlug: 'org-b' },
  })),
  getFrontendRouteManifests: jest.fn(() => []),
  registerFrontendRouteManifests: jest.fn(),
}))

const headerStore = { get: jest.fn() }
jest.mock('next/headers', () => ({
  headers: jest.fn(() => headerStore),
  cookies: jest.fn(),
}))

const mockGetCustomerAuthFromCookies = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuthServer', () => ({
  getCustomerAuthFromCookies: (...args: unknown[]) => mockGetCustomerAuthFromCookies(...args),
}))

jest.mock('@open-mercato/core/modules/directory/data/entities', () => ({
  Organization: class Organization {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/data/entities', () => ({
  CustomerUser: class CustomerUser {},
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args),
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args),
}))

const portalShellMock = jest.fn(({ children }: { children: React.ReactNode }) => (
  <div data-testid="portal-shell">{children}</div>
))
jest.mock('@open-mercato/ui/portal/PortalLayoutShell', () => ({
  PortalLayoutShell: (props: any) => portalShellMock(props),
}))

const redirect = jest.fn((href?: string) => {
  throw new Error('REDIRECT ' + href)
})
const notFound = jest.fn(() => {
  throw new Error('NOT_FOUND')
})
jest.mock('next/navigation', () => ({
  redirect: (href?: string) => redirect(href),
  notFound: () => notFound(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  AccessDeniedMessage: (props: any) => (
    <div data-testid="access-denied">
      {props.label}
      {props.action}
    </div>
  ),
}))

jest.mock('next/link', () => (props: any) => <a href={props.href}>{props.children}</a>)

const orgs = new Map<string, { id: string; name: string; slug: string; tenant: { id: string } }>([
  ['org-a', { id: 'org-a-id', name: 'Org A', slug: 'org-a', tenant: { id: 'tenant-1' } }],
  ['org-b', { id: 'org-b-id', name: 'Org B', slug: 'org-b', tenant: { id: 'tenant-1' } }],
])

const mockEm = {
  findOne: jest.fn(async (_entity: unknown, query: { id: string }) => {
    if (query.id === 'customer-user-1') return { displayName: 'Customer One', email: 'customer@example.com' }
    return null
  }),
  find: jest.fn(async (_entity: unknown, query: Record<PropertyKey, unknown>) => {
    const slugKey = Object.getOwnPropertySymbols(query).find((key) => RawQueryFragment.isKnownFragmentSymbol(key))
    const slug = slugKey ? RawQueryFragment.getKnownFragment(query[slugKey])?.params[0] : undefined
    const org = typeof slug === 'string' ? orgs.get(slug) : undefined
    return org && (!query.id || query.id === org.id) && (!query.tenant || query.tenant === org.tenant.id)
      ? [org]
      : []
  }),
}

const mockResolveByHostname = jest.fn()

const mockCustomerRbac = {
  userHasAllFeatures: jest.fn(async () => true),
}

const mockFeatureToggles = {
  getBoolConfig: jest.fn(async () => ({ ok: true, value: true })),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'customerRbacService') return mockCustomerRbac
      if (key === 'featureTogglesService') return mockFeatureToggles
      if (key === 'domainMappingService') return { resolveByHostname: mockResolveByHostname }
      return null
    },
  })),
}))

const portalDateLocaleSettings = { locale: 'de-DE', timeZone: 'Europe/Berlin' }
const mockResolveDateLocaleSettingsForScope = jest.fn(async () => portalDateLocaleSettings)
jest.mock('@open-mercato/shared/lib/date-locale/registry', () => ({
  resolveDateLocaleSettingsForScope: (...args: unknown[]) => mockResolveDateLocaleSettingsForScope(...(args as [])),
}))

const dateLocaleProviderMock = jest.fn(({ children }: { children: React.ReactNode }) => <>{children}</>)
jest.mock('@open-mercato/ui/primitives/date-locale-settings', () => ({
  DateLocaleSettingsProvider: (props: any) => dateLocaleProviderMock(props),
}))

import FrontendLayout from '../layout'
import SiteCatchAll from '../[...slug]/page'

const customerAuth = {
  sub: 'customer-user-1',
  sid: 'session-1',
  type: 'customer' as const,
  tenantId: 'tenant-1',
  orgId: 'org-a-id',
  email: 'customer@example.com',
  displayName: 'Customer One',
  customerEntityId: null,
  personEntityId: null,
  resolvedFeatures: ['portal.dashboard.view'],
}

describe('frontend customer portal org binding', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    headerStore.get.mockReturnValue('/org-b/portal/dashboard')
    mockGetCustomerAuthFromCookies.mockResolvedValue(customerAuth)
    mockResolveByHostname.mockResolvedValue(null)
  })

  it('denies protected portal page access when URL org does not match the customer JWT org', async () => {
    await SiteCatchAll({
      params: Promise.resolve({ slug: ['org-b', 'portal', 'dashboard'] }),
    })

    expect(routeLoad).not.toHaveBeenCalled()
    expect(mockCustomerRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockEm.find).toHaveBeenCalledTimes(1)
  })

  it('allows protected portal page access when URL org matches the customer JWT org', async () => {
    await SiteCatchAll({
      params: Promise.resolve({ slug: ['org-a', 'portal', 'dashboard'] }),
    })

    expect(routeLoad).toHaveBeenCalled()
    expect(mockCustomerRbac.userHasAllFeatures).toHaveBeenCalledWith(
      'customer-user-1',
      ['portal.dashboard.view'],
      { tenantId: 'tenant-1', organizationId: 'org-a-id' },
    )
    expect(mockEm.find).toHaveBeenCalledTimes(1)
  })

  it('applies the active custom-domain mapping in both server entry points', async () => {
    headerStore.get.mockImplementation((key: string) => (
      key === 'host' ? 'portal.example.test' : '/org-a/portal/dashboard'
    ))
    mockResolveByHostname.mockResolvedValue({ tenantId: 'tenant-1', organizationId: 'org-a-id', status: 'active' })

    const layout = await FrontendLayout({ children: <div>child</div> })
    renderToStaticMarkup(layout as React.ReactElement)
    await SiteCatchAll({ params: Promise.resolve({ slug: ['org-a', 'portal', 'dashboard'] }) })

    expect(mockResolveByHostname.mock.calls).toEqual([['portal.example.test'], ['portal.example.test']])
    expect(mockEm.find.mock.calls.map(([, query]) => ({ id: query.id, tenant: query.tenant }))).toEqual([
      { id: 'org-a-id', tenant: 'tenant-1' },
      { id: 'org-a-id', tenant: 'tenant-1' },
    ])
    expect(portalShellMock).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-a-id', authenticated: true }))
    expect(routeLoad).toHaveBeenCalled()
  })

  it('requires the customer session tenant to match the resolved organization', async () => {
    headerStore.get.mockReturnValue('/org-a/portal/dashboard')
    mockGetCustomerAuthFromCookies.mockResolvedValue({ ...customerAuth, tenantId: 'different-tenant' })

    const layout = await FrontendLayout({ children: <div>child</div> })
    renderToStaticMarkup(layout as React.ReactElement)
    await SiteCatchAll({ params: Promise.resolve({ slug: ['org-a', 'portal', 'dashboard'] }) })

    expect(portalShellMock).not.toHaveBeenCalled()
    expect(routeLoad).not.toHaveBeenCalled()
  })

  it('renders authenticated organization chrome when URL org matches the customer JWT org', async () => {
    headerStore.get.mockReturnValue('/org-a/portal/dashboard')

    const element = await FrontendLayout({ children: <div>child</div> })
    renderToStaticMarkup(element as React.ReactElement)

    expect(portalShellMock).toHaveBeenCalledWith(expect.objectContaining({
      orgSlug: 'org-a',
      organizationId: 'org-a-id',
      tenantId: 'tenant-1',
      authenticated: true,
      userName: 'Customer One',
      userEmail: 'customer@example.com',
      customerAuth,
    }))
  })

  it.each(['/org-a/portal', '/org-a/portal/'])(
    'renders authenticated chrome at the portal root %s when the session matches the URL org',
    async (pathname) => {
      headerStore.get.mockReturnValue(pathname)

      const element = await FrontendLayout({ children: <div>child</div> })
      renderToStaticMarkup(element as React.ReactElement)

      expect(portalShellMock).toHaveBeenCalledWith(expect.objectContaining({
        orgSlug: 'org-a',
        organizationId: 'org-a-id',
        authenticated: true,
        userName: 'Customer One',
        userEmail: 'customer@example.com',
        customerAuth,
      }))
    },
  )

  it.each(['/org-a/portal/login', '/org-a/portal/signup', '/org-a/portal/invite'])(
    'keeps the public chrome on auth route %s even when the session matches the URL org',
    async (pathname) => {
      headerStore.get.mockReturnValue(pathname)

      const element = await FrontendLayout({ children: <div>child</div> })
      renderToStaticMarkup(element as React.ReactElement)

      // The session must be withheld too, not just the `authenticated` flag:
      // PortalShell lets a context user upgrade the chrome, so handing the
      // provider a session here would render the authenticated shell on the
      // login page.
      expect(portalShellMock).toHaveBeenCalledWith(expect.objectContaining({
        orgSlug: 'org-a',
        authenticated: false,
        customerAuth: null,
        userName: null,
        userEmail: null,
      }))
    },
  )

  it('does not render mismatched organization chrome for authenticated protected portal routes', async () => {
    const element = await FrontendLayout({ children: <div>child</div> })
    renderToStaticMarkup(element as React.ReactElement)

    expect(portalShellMock).not.toHaveBeenCalled()
  })

  it.each(['/org-b/portal', '/org-b/portal/login', '/org-b/portal/signup', '/org-b/portal/verify', '/org-b/portal/reset-password'])(
    'keeps public route %s bound to the URL org even when another customer session exists',
    async (pathname) => {
      headerStore.get.mockReturnValue(pathname)

      const element = await FrontendLayout({ children: <div>public</div> })
      renderToStaticMarkup(element as React.ReactElement)

      expect(portalShellMock).toHaveBeenCalledWith(expect.objectContaining({
        orgSlug: 'org-b',
        organizationId: 'org-b-id',
        authenticated: false,
        userName: null,
        userEmail: null,
        customerAuth: null,
      }))
    },
  )

  it('renders portal pages with the URL organization tenant date & time settings', async () => {
    mockGetCustomerAuthFromCookies.mockResolvedValue(null)
    headerStore.get.mockReturnValue('/org-b/portal/login')

    const element = await FrontendLayout({ children: <div>public</div> })
    renderToStaticMarkup(element as React.ReactElement)

    expect(mockResolveDateLocaleSettingsForScope).toHaveBeenCalledWith(expect.anything(), { tenantId: 'tenant-1' })
    expect(dateLocaleProviderMock).toHaveBeenCalledWith(expect.objectContaining({ value: portalDateLocaleSettings }))
  })

  it('leaves non-portal pages on the root layout settings', async () => {
    headerStore.get.mockReturnValue('/about')

    const element = await FrontendLayout({ children: <div>public</div> })
    renderToStaticMarkup(element as React.ReactElement)

    expect(mockResolveDateLocaleSettingsForScope).not.toHaveBeenCalled()
    expect(dateLocaleProviderMock).not.toHaveBeenCalled()
  })
})
