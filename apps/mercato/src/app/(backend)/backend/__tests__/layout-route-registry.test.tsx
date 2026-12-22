import React from 'react'

const backendRouteMetadata = [
  {
    moduleId: 'auth',
    pattern: '/backend/auth/users',
    pageContext: 'settings' as const,
  },
]

jest.mock('@/.mercato/generated/backend-route-metadata.generated', () => ({
  backendRouteMetadata,
}))

jest.mock('@open-mercato/shared/modules/registry', () => ({
  findRouteManifestMatch: jest.fn(() => undefined),
}))

jest.mock('next/headers', () => ({
  cookies: jest.fn(),
  headers: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({
  getStaffAuthForServerRender: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server-render', () => ({
  resolveSupportedLocalesForServerRender: jest.fn(async () => ['en']),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  I18nProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
}))

jest.mock('@open-mercato/core/modules/auth/lib/profile-sections', () => ({
  profilePathPrefixes: [],
}))

jest.mock('@open-mercato/shared/lib/version', () => ({
  APP_VERSION: 'test',
}))

jest.mock('@open-mercato/shared/lib/boolean', () => ({
  parseBooleanToken: jest.fn(() => null),
  parseBooleanWithDefault: jest.fn(() => true),
}))

jest.mock('@open-mercato/ui/backend/injection/PageInjectionBoundary', () => ({
  PageInjectionBoundary: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
}))

jest.mock('@/components/DemoFeedbackWidget', () => ({
  DemoFeedbackWidget: () => null,
}))

jest.mock('@/components/OrganizationSwitcher', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('@/components/BackendHeaderChrome', () => ({
  BackendHeaderChrome: () => null,
}))

describe('Backend layout route registry', () => {
  beforeEach(() => {
    jest.resetModules()
  })

  it('loads route metadata without importing the route loader graph', async () => {
    await jest.isolateModulesAsync(async () => {
      const layout = await import('../layout')
      expect(typeof layout.default).toBe('function')
    })
  })
})
