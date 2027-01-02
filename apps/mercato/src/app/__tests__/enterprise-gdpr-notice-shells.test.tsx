/**
 * @jest-environment node
 */

import React from 'react'
import type { ReactElement, ReactNode } from 'react'

const mockCookies = jest.fn()
const mockHeaders = jest.fn()
const mockGetStaffAuthForServerRender = jest.fn()
const mockResolveEnterpriseGdprWarningState = jest.fn()

jest.mock('@/bootstrap', () => ({ bootstrap: jest.fn() }))

jest.mock('next/headers', () => ({
  cookies: () => mockCookies(),
  headers: () => mockHeaders(),
}))

jest.mock('@/.mercato/generated/backend-route-metadata.generated', () => ({
  backendRouteMetadata: [],
}))

jest.mock('@open-mercato/shared/modules/registry', () => ({
  findRouteManifestMatch: jest.fn(() => undefined),
}))

jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({
  getStaffAuthForServerRender: () => mockGetStaffAuthForServerRender(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/branding/tenantBranding', () => ({
  resolveTenantBranding: jest.fn(async () => null),
  projectTenantBrandingToChromeBrand: jest.fn(() => null),
}))

jest.mock('@open-mercato/shared/lib/enterprise/gdpr-warning-server', () => ({
  resolveEnterpriseGdprWarningState: (...args: unknown[]) => mockResolveEnterpriseGdprWarningState(...args),
}))

jest.mock('@open-mercato/ui/theme/TenantBrandStyle', () => ({
  TenantBrandStyle: () => null,
}))

jest.mock('@open-mercato/core/modules/auth/frontend/login', () => ({
  __esModule: true,
  default: () => React.createElement('div', { 'data-testid': 'login-page' }),
}))

jest.mock('@open-mercato/ui/backend/AppShell', () => ({
  AppShell: ({ children }: { children: ReactNode }) => React.createElement('div', { 'data-testid': 'app-shell' }, children),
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
  I18nProvider: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
}))

jest.mock('@open-mercato/core/modules/auth/lib/profile-sections', () => ({
  profilePathPrefixes: [],
}))

jest.mock('@open-mercato/shared/lib/version', () => ({ APP_VERSION: 'test' }))

jest.mock('@open-mercato/ui/backend/injection/PageInjectionBoundary', () => ({
  PageInjectionBoundary: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
}))

jest.mock('@open-mercato/telemetry/browser', () => ({
  BrowserTelemetry: () => null,
}))

jest.mock('@open-mercato/telemetry/browser/server', () => ({
  resolveBrowserTelemetryConfig: () => null,
}))

jest.mock('@/components/DemoFeedbackWidget', () => ({
  DemoFeedbackWidget: () => null,
}))

jest.mock('@/components/BackendHeaderChrome', () => ({
  BackendHeaderChrome: () => null,
}))

const EnterpriseGdprNoticeMarker = () => React.createElement('div', { 'data-testid': 'enterprise-gdpr-notice-marker' })

jest.mock('@/components/EnterpriseGdprNotice', () => ({
  EnterpriseGdprNotice: EnterpriseGdprNoticeMarker,
}))

function containsComponent(node: ReactNode, targetType: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) {
    return node.some((child) => containsComponent(child, targetType))
  }
  const element = node as ReactElement<{ children?: ReactNode }>
  if (element.type === targetType) return true
  return containsComponent(element.props?.children, targetType)
}

describe('EnterpriseGdprNotice server-side runtime gating on login and backend shells', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCookies.mockResolvedValue({ get: jest.fn(() => undefined), toString: () => '' })
    mockHeaders.mockResolvedValue(new Headers({ 'x-next-url': '/backend', 'x-nonce': 'nonce-1' }))
    mockGetStaffAuthForServerRender.mockResolvedValue(null)
  })

  it('renders EnterpriseGdprNotice on staff login without auth when Enterprise warning should warn', async () => {
    mockResolveEnterpriseGdprWarningState.mockReturnValue({
      shouldWarn: true,
      enterpriseAvailable: false,
      enterpriseEnabled: false,
      warningDisabled: false,
      reason: 'enterprise_unavailable',
    })

    const { default: LoginRoutePage } = await import('../login/page')
    const tree = await LoginRoutePage()

    expect(mockResolveEnterpriseGdprWarningState).toHaveBeenCalledWith({ env: process.env })
    expect(containsComponent(tree, EnterpriseGdprNoticeMarker)).toBe(true)
  })

  it('suppresses EnterpriseGdprNotice on login when warning is disabled or Enterprise is enabled', async () => {
    mockResolveEnterpriseGdprWarningState.mockReturnValue({
      shouldWarn: false,
      enterpriseAvailable: true,
      enterpriseEnabled: true,
      warningDisabled: false,
      reason: null,
    })

    const { default: LoginRoutePage } = await import('../login/page')
    const tree = await LoginRoutePage()

    expect(containsComponent(tree, EnterpriseGdprNoticeMarker)).toBe(false)
  })

  it('suppresses EnterpriseGdprNotice on login and backend when ack cookie is present', async () => {
    mockResolveEnterpriseGdprWarningState.mockReturnValue({
      shouldWarn: true,
      enterpriseAvailable: true,
      enterpriseEnabled: false,
      warningDisabled: false,
      reason: 'enterprise_disabled',
    })
    mockCookies.mockResolvedValue({
      get: jest.fn((name: string) => (name === 'om_enterprise_gdpr_notice_ack' ? { value: 'ack' } : undefined)),
      toString: () => 'om_enterprise_gdpr_notice_ack=ack',
    })

    const { default: LoginRoutePage } = await import('../login/page')
    const loginTree = await LoginRoutePage()
    expect(containsComponent(loginTree, EnterpriseGdprNoticeMarker)).toBe(false)

    const { default: BackendLayout } = await import('../(backend)/backend/layout')
    const backendTree = await BackendLayout({ children: null, params: Promise.resolve({}) })
    expect(containsComponent(backendTree, EnterpriseGdprNoticeMarker)).toBe(false)
  })

  it('renders EnterpriseGdprNotice in backend layout when warning should warn and unacknowledged', async () => {
    mockResolveEnterpriseGdprWarningState.mockReturnValue({
      shouldWarn: true,
      enterpriseAvailable: true,
      enterpriseEnabled: false,
      warningDisabled: false,
      reason: 'enterprise_disabled',
    })

    const { default: BackendLayout } = await import('../(backend)/backend/layout')
    const tree = await BackendLayout({ children: null, params: Promise.resolve({}) })

    expect(mockResolveEnterpriseGdprWarningState).toHaveBeenCalledWith({ env: process.env })
    expect(containsComponent(tree, EnterpriseGdprNoticeMarker)).toBe(true)
  })

  it('suppresses EnterpriseGdprNotice in backend layout when OM_DISABLE_GDPR_WARNING suppresses warning', async () => {
    mockResolveEnterpriseGdprWarningState.mockReturnValue({
      shouldWarn: false,
      enterpriseAvailable: false,
      enterpriseEnabled: false,
      warningDisabled: true,
      reason: 'enterprise_unavailable',
    })

    const { default: BackendLayout } = await import('../(backend)/backend/layout')
    const tree = await BackendLayout({ children: null, params: Promise.resolve({}) })

    expect(containsComponent(tree, EnterpriseGdprNoticeMarker)).toBe(false)
  })
})
