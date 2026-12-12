/** @jest-environment node */

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'

const authState: { auth: AuthContext } = { auth: null }
const mockIsLiveInstallationSuperAdmin = jest.fn(async () => false)
const mockEm = { marker: 'em' }
const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return mockEm
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: jest.fn(async () => authState.auth),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/auth/lib/installationSuperAdmin', () => ({
  isLiveInstallationSuperAdmin: (...args: unknown[]) => mockIsLiveInstallationSuperAdmin(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => React.createElement('div', { 'data-testid': 'page' }, children),
  PageBody: ({ children }: { children: React.ReactNode }) => React.createElement('div', { 'data-testid': 'page-body' }, children),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  AccessDeniedMessage: ({ label }: { label: string }) => React.createElement('div', { 'data-testid': 'access-denied' }, label),
}))

jest.mock('../../../../components/ModuleTelemetryPanel', () => ({
  __esModule: true,
  default: () => React.createElement('div', { 'data-testid': 'module-telemetry-panel' }, 'Telemetry Panel'),
}))

import { metadata } from '../page.meta'
import ModuleTelemetryPage from '../page'

beforeEach(() => {
  jest.clearAllMocks()
  authState.auth = null
  mockIsLiveInstallationSuperAdmin.mockResolvedValue(false)
})

describe('module-telemetry page metadata', () => {
  it('hides navigation entry when installation admin context is absent or false', async () => {
    expect(await metadata.visible()).toBe(false)
    expect(await metadata.visible({ auth: { canAccessInstallationAdmin: async () => false } })).toBe(false)
  })

  it('shows navigation entry only when canAccessInstallationAdmin resolves true', async () => {
    expect(await metadata.visible({ auth: { canAccessInstallationAdmin: async () => true } })).toBe(true)
  })
})

describe('ModuleTelemetryPage', () => {
  it('renders AccessDeniedMessage when unauthenticated', async () => {
    authState.auth = null

    const element = await ModuleTelemetryPage()
    const html = renderToStaticMarkup(element)

    expect(html).toContain('data-testid="access-denied"')
    expect(html).toContain('Installation superadmin privileges are required to view module telemetry.')
    expect(html).not.toContain('data-testid="module-telemetry-panel"')
    expect(mockIsLiveInstallationSuperAdmin).not.toHaveBeenCalled()
  })

  it('renders AccessDeniedMessage when user is not a live installation superadmin', async () => {
    authState.auth = { sub: '11111111-1111-4111-8111-111111111111', tenantId: '22222222-2222-4222-8222-222222222222', orgId: null }
    mockIsLiveInstallationSuperAdmin.mockResolvedValue(false)

    const element = await ModuleTelemetryPage()
    const html = renderToStaticMarkup(element)

    expect(mockIsLiveInstallationSuperAdmin).toHaveBeenCalledWith(mockEm, authState.auth)
    expect(html).toContain('data-testid="access-denied"')
    expect(html).not.toContain('data-testid="module-telemetry-panel"')
  })

  it('renders ModuleTelemetryPanel for a live installation superadmin', async () => {
    authState.auth = { sub: '11111111-1111-4111-8111-111111111111', tenantId: '22222222-2222-4222-8222-222222222222', orgId: null, isSuperAdmin: true }
    mockIsLiveInstallationSuperAdmin.mockResolvedValue(true)

    const element = await ModuleTelemetryPage()
    const html = renderToStaticMarkup(element)

    expect(mockIsLiveInstallationSuperAdmin).toHaveBeenCalledWith(mockEm, authState.auth)
    expect(html).toContain('data-testid="module-telemetry-panel"')
    expect(html).not.toContain('data-testid="access-denied"')
  })
})
