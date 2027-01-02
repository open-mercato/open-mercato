import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { bindRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import type { TenantBranding } from '@open-mercato/shared/lib/branding/projection'

const mockCreateRequestContainer = jest.fn()
const mockGetStaffAuthForServerRender = jest.fn()
const mockResolveTenantBranding = jest.fn()
const mockCookies = jest.fn()
const mockHeaders = jest.fn()
const appShellPropsSpy = jest.fn()
const loginPagePropsSpy = jest.fn()

jest.mock('@/bootstrap', () => ({ bootstrap: jest.fn() }))

jest.mock('@/.mercato/generated/backend-route-metadata.generated', () => ({
  backendRouteMetadata: [],
}))
jest.mock('@open-mercato/shared/modules/registry', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/registry'),
  findRouteManifestMatch: jest.fn(() => undefined),
}))
jest.mock('next/headers', () => ({
  cookies: () => mockCookies(),
  headers: () => mockHeaders(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))
jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({
  getStaffAuthForServerRender: (...args: unknown[]) => mockGetStaffAuthForServerRender(...args),
}))
jest.mock('@open-mercato/shared/lib/branding/tenantBranding', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/branding/projection')
  return {
    ...actual,
    resolveTenantBranding: (...args: unknown[]) => mockResolveTenantBranding(...args),
  }
})
jest.mock('@open-mercato/ui/backend/AppShell', () => ({
  AppShell: (props: any) => {
    appShellPropsSpy(props)
    return <div data-testid="app-shell">{props.children}</div>
  },
}))
jest.mock('@open-mercato/core/modules/auth/frontend/login', () => ({
  __esModule: true,
  default: (props: any) => {
    loginPagePropsSpy(props)
    return <div data-testid="login-page" />
  },
}))
jest.mock('@open-mercato/shared/lib/i18n/server-render', () => ({
  resolveSupportedLocalesForServerRender: jest.fn(async () => ['en']),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
    locale: 'en',
    dict: {},
  })),
}))
jest.mock('@open-mercato/shared/lib/i18n/locale', () => ({
  resolveForcedLocale: jest.fn(() => null),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  I18nProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('@open-mercato/core/modules/auth/lib/profile-sections', () => ({
  profilePathPrefixes: [],
}))
jest.mock('@open-mercato/shared/lib/version', () => ({ APP_VERSION: 'test' }))
jest.mock('@open-mercato/shared/lib/boolean', () => ({
  parseBooleanToken: jest.fn(() => null),
  parseBooleanWithDefault: jest.fn(() => false),
}))
jest.mock('@open-mercato/ui/backend/injection/PageInjectionBoundary', () => ({
  PageInjectionBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('@open-mercato/telemetry/browser', () => ({
  BrowserTelemetry: () => null,
}))
jest.mock('@open-mercato/telemetry/browser/server', () => ({
  resolveBrowserTelemetryConfig: () => null,
}))
jest.mock('@/components/DemoFeedbackWidget', () => ({ DemoFeedbackWidget: () => null }))
jest.mock('@/components/EnterpriseGdprNotice', () => ({ EnterpriseGdprNotice: () => null }))
jest.mock('@/components/BackendHeaderChrome', () => ({ BackendHeaderChrome: () => null }))

const TENANT_UUID = '11111111-1111-4111-8111-111111111111'
const sampleBranding: TenantBranding = {
  productName: 'Acme Commerce',
  logos: {
    light: { src: `/api/branding_profiles/logo/${TENANT_UUID}/light?v=abc`, alt: 'Acme' },
    dark: { src: `/api/branding_profiles/logo/${TENANT_UUID}/dark?v=def`, alt: 'Acme Dark' },
  },
  style: {
    version: 1,
    logo: null,
    light: { '--primary': '#0C71C6', '--primary-hover': '#095A9E', '--primary-foreground': '#FFFFFF' },
    dark: { '--primary': '#60A5FA', '--primary-hover': '#3B82F6', '--primary-foreground': '#0A0A0A' },
  },
}

describe('Server-side branding shells and single-container construction', () => {
  const fakeContainer = { resolve: jest.fn(), dispose: jest.fn() }

  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveTenantBranding.mockReset()
    mockCreateRequestContainer.mockResolvedValue(fakeContainer)
    mockCookies.mockResolvedValue({ get: jest.fn(() => undefined), toString: () => '' })
    mockHeaders.mockResolvedValue(new Headers({ 'x-next-url': '/backend', 'x-nonce': 'nonce-123', host: 'acme.local' }))
    mockGetStaffAuthForServerRender.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_UUID,
      orgId: 'org-1',
      email: 'admin@acme.test',
    })
    mockResolveTenantBranding.mockResolvedValue(sampleBranding)
  })

  it('BackendLayout authenticates before constructing a branding container and renders TenantBrandStyle + initialBrand', async () => {
    const BackendLayout = (await import('../(backend)/backend/layout')).default
    const tree = await BackendLayout({ children: <span>page</span>, params: Promise.resolve({}) })
    const html = renderToStaticMarkup(tree as React.ReactElement)

    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
    expect(mockGetStaffAuthForServerRender).toHaveBeenCalledWith()
    expect(mockGetStaffAuthForServerRender.mock.invocationCallOrder[0])
      .toBeLessThan(mockCreateRequestContainer.mock.invocationCallOrder[0])
    expect(mockResolveTenantBranding).toHaveBeenCalledWith(fakeContainer, {
      tenantId: TENANT_UUID,
      organizationId: 'org-1',
      surface: 'backend',
      host: 'acme.local',
    })
    expect(html).toContain('id="om-tenant-brand"')
    expect(html).toContain('nonce="nonce-123"')
    expect(html).toContain('--primary:#0C71C6;')
    expect(appShellPropsSpy).toHaveBeenCalledWith(expect.objectContaining({
      initialBrand: {
        name: 'Acme Commerce',
        logo: { src: `/api/branding_profiles/logo/${TENANT_UUID}/light?v=abc`, alt: 'Acme' },
        darkLogo: { src: `/api/branding_profiles/logo/${TENANT_UUID}/dark?v=def`, alt: 'Acme Dark' },
      },
    }))
  })

  it('BackendLayout reuses the request container established by canonical authentication', async () => {
    mockGetStaffAuthForServerRender.mockImplementationOnce(async () => {
      bindRequestScopeContainer(fakeContainer)
      return { sub: 'user-1', tenantId: TENANT_UUID, orgId: 'org-1' }
    })

    const BackendLayout = (await import('../(backend)/backend/layout')).default
    await BackendLayout({ children: <span>page</span>, params: Promise.resolve({}) })

    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(mockResolveTenantBranding).toHaveBeenCalledWith(
      fakeContainer,
      expect.objectContaining({ tenantId: TENANT_UUID, surface: 'backend' }),
    )
  })

  it('BackendLayout passes explicit initialBrand={null} when no branding is configured', async () => {
    mockResolveTenantBranding.mockResolvedValueOnce(null)
    const BackendLayout = (await import('../(backend)/backend/layout')).default
    const tree = await BackendLayout({ children: <span>page</span>, params: Promise.resolve({}) })
    const html = renderToStaticMarkup(tree as React.ReactElement)

    expect(html).not.toContain('id="om-tenant-brand"')
    expect(appShellPropsSpy).toHaveBeenCalledWith(expect.objectContaining({ initialBrand: null }))
  })

  it('LoginRoutePage resolves branding with one container for ?tenant=<uuid> or om_login_tenant cookie and skips container for invalid/absent tenant', async () => {
    const LoginRoutePage = (await import('../login/page')).default

    // Invalid tenant query → zero containers, no style tag
    const invalidTree = await LoginRoutePage({ searchParams: Promise.resolve({ tenant: 'not-a-uuid' }) })
    const invalidHtml = renderToStaticMarkup(invalidTree as React.ReactElement)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(invalidHtml).not.toContain('id="om-tenant-brand"')
    expect(loginPagePropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ branding: null, demoMode: false }))

    // Valid ?tenant=<uuid> → one container, surface 'auth', style rendered
    const queryTree = await LoginRoutePage({ searchParams: Promise.resolve({ tenant: TENANT_UUID }) })
    const queryHtml = renderToStaticMarkup(queryTree as React.ReactElement)
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
    expect(mockResolveTenantBranding).toHaveBeenCalledWith(fakeContainer, {
      tenantId: TENANT_UUID,
      organizationId: null,
      surface: 'auth',
      host: 'acme.local',
    })
    expect(queryHtml).toContain('id="om-tenant-brand"')
    expect(loginPagePropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ branding: sampleBranding, demoMode: false }))

    // Valid om_login_tenant cookie when query absent → one more container
    mockCookies.mockResolvedValueOnce({
      get: (name: string) => (name === 'om_login_tenant' ? { value: TENANT_UUID } : undefined),
    })
    const cookieTree = await LoginRoutePage({ searchParams: Promise.resolve({}) })
    const cookieHtml = renderToStaticMarkup(cookieTree as React.ReactElement)
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(2)
    expect(cookieHtml).toContain('id="om-tenant-brand"')
  })
})
