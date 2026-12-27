/**
 * @jest-environment node
 */

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const mockCreateRequestContainer = jest.fn()
const mockCookies = jest.fn()
const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(),
}))

jest.mock('next/headers', () => ({
  cookies: () => mockCookies(),
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => React.createElement('img', { src: props.src, alt: props.alt }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}))

jest.mock('@/components/StartPageContent', () => ({
  StartPageContent: (props: Record<string, unknown>) =>
    React.createElement('div', { 'data-testid': 'start-page-content', 'data-api-base-url': props.apiBaseUrl }),
}))

jest.mock('@/lib/metadata', () => ({
  resolveLocalizedAppMetadata: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/api_docs/lib/resources', () => ({
  resolveApiDocsBaseUrl: jest.fn(() => 'https://erp.example.com/api'),
}))

jest.mock('@open-mercato/shared/lib/email/config', () => ({
  isEmailDeliveryConfigured: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (_key: string, fallback?: string, params?: Record<string, string>) => {
      let text = fallback ?? _key
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          text = text.replace(`{${k}}`, v)
        }
      }
      return text
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    child: () => ({
      error: (...args: unknown[]) => mockLoggerError(...args),
      warn: (...args: unknown[]) => mockLoggerWarn(...args),
    }),
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({
    reportError: (...args: unknown[]) => mockReportError(...args),
  }),
}))

jest.mock('@/.mercato/generated/modules.app.generated', () => ({
  modules: [
    {
      id: 'auth',
      info: { title: 'Authentication', version: '0.12.0', description: 'Auth and RBAC' },
      translations: { en: {}, pl: {} },
    },
    {
      id: 'catalog',
      info: { title: 'Catalog', version: '2.3.4', description: 'Product catalog' },
      translations: { en: {} },
    },
  ],
}))

jest.mock('@/.mercato/generated/frontend-routes.generated', () => ({
  frontendRoutes: [{ moduleId: 'auth', path: '/login' }],
}))

jest.mock('@/.mercato/generated/backend-route-metadata.generated', () => ({
  backendRouteMetadata: [{ moduleId: 'auth', path: '/backend/users' }],
}))

jest.mock('@/.mercato/generated/api-route-metadata.generated', () => ({
  apiRouteMetadata: [{ moduleId: 'auth', methods: ['GET', 'POST'] }],
}))

describe('StartPage public information redaction (#13970)', () => {
  const originalNodeEnv = process.env.NODE_ENV
  const mockCount = jest.fn()
  const mockExecute = jest.fn()
  const fakeEm = {
    count: mockCount,
    getConnection: () => ({ execute: mockExecute }),
  }
  const fakeContainer = {
    resolve: jest.fn(() => fakeEm),
    dispose: jest.fn(async () => undefined),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockCookies.mockResolvedValue({ get: jest.fn(() => undefined) })
    mockCreateRequestContainer.mockResolvedValue(fakeContainer)
    mockExecute.mockResolvedValue([{ '?column?': 1 }])
    mockCount.mockReset()
  })

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete (process.env as Record<string, string | undefined>).NODE_ENV
    } else {
      (process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
    }
  })

  it('hides instance-wide counts and active modules/versions in production and uses SELECT 1 probe', async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production'

    const { default: StartPage } = await import('../start/page')
    const tree = await StartPage()
    const html = renderToStaticMarkup(tree as React.ReactElement)

    expect(mockExecute).toHaveBeenCalledTimes(1)
    expect(mockExecute).toHaveBeenCalledWith('SELECT 1')
    expect(mockCount).not.toHaveBeenCalled()

    expect(html).toContain('Database Status')
    expect(html).toContain('Connected')
    expect(html).not.toContain('Users:')
    expect(html).not.toContain('Tenants:')
    expect(html).not.toContain('Organizations:')
    expect(html).not.toContain('Active Modules')
    expect(html).not.toContain('v0.12.0')
    expect(html).not.toContain('v2.3.4')
    expect(html).not.toContain('FE:1')
    expect(html).not.toContain('BE:1')
    expect(html).not.toContain('API:2')
    expect(html).not.toContain('i18n:2')
  })

  it('also hides instance-wide counts and active modules/versions when NODE_ENV is not development', async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test'

    const { default: StartPage } = await import('../start/page')
    const tree = await StartPage()
    const html = renderToStaticMarkup(tree as React.ReactElement)

    expect(mockExecute).toHaveBeenCalledWith('SELECT 1')
    expect(mockCount).not.toHaveBeenCalled()
    expect(html).not.toContain('Users:')
    expect(html).not.toContain('Active Modules')
    expect(html).not.toContain('v0.12.0')
  })

  it('replaces raw database errors with a fixed message and reports them in production', async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    const dbError = new Error('password authentication failed for user "mercato" at pg-internal.corp:5432')
    mockExecute.mockRejectedValueOnce(dbError)

    const { default: StartPage } = await import('../start/page')
    const tree = await StartPage()
    const html = renderToStaticMarkup(tree as React.ReactElement)

    expect(html).toContain('Error: no connection')
    expect(html).not.toContain('password authentication failed')
    expect(html).not.toContain('pg-internal.corp')
    expect(html).not.toContain('5432')
    expect(mockLoggerError).toHaveBeenCalledWith('Start page database probe failed', { err: dbError })
    expect(mockReportError).toHaveBeenCalledWith(dbError, {
      module: 'app',
      code: 'app.start_page_db_probe_failed',
    })
  })

  it('shows counts and active modules with versions in development mode', async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development'
    mockCount
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(3)

    const { default: StartPage } = await import('../start/page')
    const tree = await StartPage()
    const html = renderToStaticMarkup(tree as React.ReactElement)

    expect(mockCount).toHaveBeenCalledTimes(3)
    expect(mockExecute).not.toHaveBeenCalled()

    expect(html).toContain('Database Status')
    expect(html).toContain('Connected')
    expect(html).toContain('Users:')
    expect(html).toContain('>5<')
    expect(html).toContain('Tenants:')
    expect(html).toContain('>2<')
    expect(html).toContain('Organizations:')
    expect(html).toContain('>3<')
    expect(html).toContain('Active Modules')
    expect(html).toContain('Authentication')
    expect(html).toContain('v0.12.0')
    expect(html).toContain('v2.3.4')
    expect(html).toContain('FE:1')
    expect(html).toContain('BE:1')
    expect(html).toContain('API:2')
    expect(html).toContain('i18n:2')
  })

  it('replaces raw database errors with a fixed message in development mode too', async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development'
    const dbError = new Error('connect ECONNREFUSED 10.0.0.42:5432')
    mockCount.mockRejectedValueOnce(dbError)

    const { default: StartPage } = await import('../start/page')
    const tree = await StartPage()
    const html = renderToStaticMarkup(tree as React.ReactElement)

    expect(html).toContain('Error: no connection')
    expect(html).not.toContain('ECONNREFUSED')
    expect(html).not.toContain('10.0.0.42')
    expect(mockReportError).toHaveBeenCalledWith(dbError, {
      module: 'app',
      code: 'app.start_page_db_probe_failed',
    })
  })

  it('keeps the create-app template copy of start/page.tsx in parity without exposing error.message', () => {
    const appStartPage = join(__dirname, '..', 'start', 'page.tsx')
    const templateStartPage = join(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      '..',
      'packages',
      'create-app',
      'template',
      'src',
      'app',
      'start',
      'page.tsx',
    )
    const appSource = readFileSync(appStartPage, 'utf8')
    expect(appSource).not.toContain('error.message')
    if (existsSync(templateStartPage)) {
      const templateSource = readFileSync(templateStartPage, 'utf8')
      expect(templateSource).toBe(appSource)
    }
  })
})
