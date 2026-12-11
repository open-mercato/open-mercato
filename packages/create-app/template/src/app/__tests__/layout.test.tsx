/**
 * @jest-environment node
 */

import * as React from 'react'
import type { ReactElement, ReactNode } from 'react'

jest.mock('next/headers', () => ({
  headers: jest.fn(async () => new Headers({ 'x-nonce': 'trustedDocumentNonce' })),
}))

jest.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'geist-sans' }),
  Geist_Mono: () => ({ variable: 'geist-mono' }),
}))

jest.mock('../globals.css', () => ({}))

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  registerAppDictionaryLoader: jest.fn(),
  detectLocale: jest.fn(async () => 'en'),
  loadDictionary: jest.fn(async () => ({ common: 'value' })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server-render', () => ({
  resolveSupportedLocalesForServerRender: jest.fn(async () => ['en', 'pl', 'es', 'de', 'ko']),
}))

jest.mock('@/app/staff-render-settings', () => ({
  resolveStaffRenderSettings: jest.fn(async () => ({ auth: null, dateLocaleSettings: { timeZone: 'UTC' } })),
}))

jest.mock('@/components/AppProviders', () => ({
  AppProviders: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) =>
    React.createElement('app-providers', { ...props }, children),
}))

function findElementByType(node: ReactNode, targetType: unknown): ReactElement | null {
  if (!node || typeof node !== 'object') {
    return null
  }

  const element = node as ReactElement<{ children?: ReactNode }>
  if (element.type === targetType) {
    return element
  }

  const children = element.props?.children
  if (Array.isArray(children)) {
    for (const child of children) {
      const match = findElementByType(child, targetType)
      if (match) {
        return match
      }
    }
    return null
  }

  return findElementByType(children, targetType)
}

describe('RootLayout', () => {
  const originalDemoMode = process.env.DEMO_MODE
  const originalIntegrationFlag = process.env.OM_INTEGRATION_TEST

  it('passes the trusted request nonce to the theme script and client provider', async () => {
    const { default: RootLayout } = await import('../layout')
    const { AppProviders } = await import('@/components/AppProviders')
    const tree = await RootLayout({ children: 'child' })
    const script = findElementByType(tree, 'script')
    const appProviders = findElementByType(tree, AppProviders)

    expect(script?.props.id).toBe('om-theme-init')
    expect(script?.props.nonce).toBe('trustedDocumentNonce')
    expect(appProviders?.props.nonce).toBe('trustedDocumentNonce')
  })

  afterEach(() => {
    if (originalDemoMode === undefined) {
      delete process.env.DEMO_MODE
    } else {
      process.env.DEMO_MODE = originalDemoMode
    }

    if (originalIntegrationFlag === undefined) {
      delete process.env.OM_INTEGRATION_TEST
    } else {
      process.env.OM_INTEGRATION_TEST = originalIntegrationFlag
    }

    jest.resetModules()
  })

  it('disables notice bars when OM_INTEGRATION_TEST is true', async () => {
    process.env.DEMO_MODE = 'true'
    process.env.OM_INTEGRATION_TEST = 'true'

    const { default: RootLayout } = await import('../layout')
    const { AppProviders } = await import('@/components/AppProviders')
    const tree = await RootLayout({ children: 'child' })
    const appProviders = findElementByType(tree, AppProviders)

    expect(appProviders).not.toBeNull()
    expect(appProviders?.props.demoModeEnabled).toBe(true)
    expect(appProviders?.props.noticeBarsEnabled).toBe(false)
  })

  it('resolves the served locale set on the server and hands it to the client provider', async () => {
    const { default: RootLayout } = await import('../layout')
    const { AppProviders } = await import('@/components/AppProviders')
    const i18nServer = await import('@open-mercato/shared/lib/i18n/server')
    const tree = await RootLayout({ children: 'child' })
    const appProviders = findElementByType(tree, AppProviders)

    // The client bundle can read neither the app registry nor tenant config, so
    // the set has to travel down as a prop.
    expect(appProviders?.props.supportedLocales).toEqual(['en', 'pl', 'es', 'de', 'ko'])
    expect(i18nServer.detectLocale).toHaveBeenCalledWith({
      supportedLocales: ['en', 'pl', 'es', 'de', 'ko'],
    })
  })

  it('keeps notice bars enabled outside integration mode', async () => {
    process.env.DEMO_MODE = 'false'
    delete process.env.OM_INTEGRATION_TEST

    const { default: RootLayout } = await import('../layout')
    const { AppProviders } = await import('@/components/AppProviders')
    const tree = await RootLayout({ children: 'child' })
    const appProviders = findElementByType(tree, AppProviders)

    expect(appProviders).not.toBeNull()
    expect(appProviders?.props.demoModeEnabled).toBe(false)
    expect(appProviders?.props.noticeBarsEnabled).toBe(true)
  })
})
