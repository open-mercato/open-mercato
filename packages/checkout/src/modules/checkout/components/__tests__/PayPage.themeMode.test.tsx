/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import '@testing-library/jest-dom'
import { ContentSecurityPolicyProvider } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'

const capturedInjectionContexts: Array<Record<string, unknown>> = []

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return new Proxy(
    { __esModule: true },
    { get: (target, prop) => (prop in target ? (target as Record<string | symbol, unknown>)[prop] : IconStub) },
  )
})

jest.mock('next/navigation', () => ({
  useParams: () => ({ slug: 'theme-mode-test' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/markdown/MarkdownContent', () => ({
  MarkdownContent: ({ body }: { body?: string }) => <div>{body}</div>,
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: ({ spotId, context }: { spotId: string; context?: Record<string, unknown> }) => {
    if (spotId === 'checkout.pay-page:header:before' && context) {
      capturedInjectionContexts.push(context)
    }
    return null
  },
  useInjectionWidgets: () => ({ widgets: [] }),
  useInjectionSpotEvents: () => ({
    triggerEvent: jest.fn(async (_event: string, data: unknown) => ({ ok: true, data })),
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_handle: string, fallback: React.ComponentType) => fallback,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: async (_headers: unknown, fn: () => Promise<unknown>) => fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key),
  useLocale: () => 'en',
  useSupportedLocales: () => ['en'],
}))

import { PayPage, type PayLinkPayload } from '../PayPage'

function buildPayload(overrides?: Partial<PayLinkPayload>): PayLinkPayload {
  return {
    id: 'link-theme-14769',
    slug: 'theme-mode-test',
    name: 'Dark Mode Pay Link',
    title: 'Dark Mode Pay Link',
    subtitle: 'Public payment link subtitle',
    description: 'Payment description',
    pricingMode: 'custom_amount',
    customAmountCurrencyCode: 'PLN',
    customAmountMin: 10,
    customAmountMax: 500,
    collectCustomerDetails: false,
    gatewayProviderKey: 'mock',
    status: 'active',
    available: true,
    themeMode: 'auto',
    ...overrides,
  }
}

function mockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches
  const listeners = new Set<(event: MediaQueryListEvent) => void>()

  const mediaQueryList = {
    get matches() {
      return matches
    },
    media: '(prefers-color-scheme: dark)',
    onchange: null,
    addEventListener: jest.fn((event: string, listener: (event: MediaQueryListEvent) => void) => {
      if (event === 'change') listeners.add(listener)
    }),
    removeEventListener: jest.fn((event: string, listener: (event: MediaQueryListEvent) => void) => {
      if (event === 'change') listeners.delete(listener)
    }),
    addListener: jest.fn((listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener)
    }),
    removeListener: jest.fn((listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener)
    }),
    dispatchEvent: jest.fn(),
  }

  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: jest.fn(() => mediaQueryList),
  })

  return {
    setMatches(nextMatches: boolean) {
      matches = nextMatches
      const event = { matches: nextMatches, media: '(prefers-color-scheme: dark)' } as MediaQueryListEvent
      listeners.forEach((listener) => listener(event))
    },
  }
}

describe('PayPage dark-mode theme rendering without FOUC (issue #14769)', () => {
  beforeEach(() => {
    capturedInjectionContexts.length = 0
  })

  it('emits SSR @media (prefers-color-scheme: dark) custom properties and CSP nonce for themeMode=auto', () => {
    const html = renderToString(
      <ContentSecurityPolicyProvider nonce="test-csp-nonce">
        <PayPage initialPayload={buildPayload({ themeMode: 'auto' })} />
      </ContentSecurityPolicyProvider>,
    )

    expect(html).toContain('data-pay-theme-scope=')
    expect(html).toContain('data-pay-theme-style=')
    expect(html).toContain('nonce="test-csp-nonce"')
    expect(html).toContain('@media (prefers-color-scheme: dark)')
    expect(html).toContain('--om-pay-page-bg:')
    expect(html).toContain('--om-pay-surface-rgb:')
    expect(html).toContain('--om-pay-shell-bg-rgb:')
    expect(html).toContain('#0B1020')
    expect(html).toContain('#F8FAFC')
    expect(html).toContain('#F5EFE6')
    expect(html).toContain('#111827')
    // Surface uses CSS custom properties rather than light-only inline fallback colors.
    expect(html).toContain('background:var(--om-pay-page-bg)')
    expect(html).toContain('color:var(--om-pay-text)')
    expect(html).toContain('rgba(var(--om-pay-surface-rgb), 0.96)')
    expect(html).toContain('rgba(var(--om-pay-shell-bg-rgb), 0.94)')
  })

  it('hydrates in dark mode with zero React hydration warnings and tracks live color-scheme changes', async () => {
    const media = mockMatchMedia(true)
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    const element = (
      <ContentSecurityPolicyProvider nonce="hydrate-nonce">
        <PayPage initialPayload={buildPayload({ themeMode: 'auto' })} />
      </ContentSecurityPolicyProvider>
    )

    const ssrHtml = renderToString(element)
    const container = document.createElement('div')
    container.innerHTML = ssrHtml
    document.body.appendChild(container)

    let root: ReturnType<typeof hydrateRoot> | null = null
    try {
      await act(async () => {
        root = hydrateRoot(container, element)
      })

      expect(consoleErrorSpy).not.toHaveBeenCalled()
      expect(capturedInjectionContexts.at(-1)?.themeMode).toBe('dark')

      const styleEl = container.querySelector('style[data-pay-theme-style]')
      expect(styleEl).not.toBeNull()
      expect(styleEl?.textContent).toContain('@media (prefers-color-scheme: dark)')

      await act(async () => {
        media.setMatches(false)
      })
      expect(capturedInjectionContexts.at(-1)?.themeMode).toBe('light')

      await act(async () => {
        media.setMatches(true)
      })
      expect(capturedInjectionContexts.at(-1)?.themeMode).toBe('dark')
    } finally {
      await act(async () => {
        root?.unmount()
      })
      container.remove()
      consoleErrorSpy.mockRestore()
    }
  })

  it('preserves explicit themeMode=light and themeMode=dark without emitting auto media queries', () => {
    mockMatchMedia(true)

    const lightHtml = renderToString(<PayPage initialPayload={buildPayload({ themeMode: 'light' })} />)
    expect(lightHtml).not.toContain('data-pay-theme-style=')
    expect(lightHtml).not.toContain('@media (prefers-color-scheme: dark)')
    expect(lightHtml).toContain('class="light"')
    expect(lightHtml).toContain('#F5EFE6')
    expect(lightHtml).toContain('color:#111827')

    const darkHtml = renderToString(<PayPage initialPayload={buildPayload({ themeMode: 'dark' })} />)
    expect(darkHtml).not.toContain('data-pay-theme-style=')
    expect(darkHtml).not.toContain('@media (prefers-color-scheme: dark)')
    expect(darkHtml).toContain('class="dark"')
    expect(darkHtml).toContain('#0B1020')
    expect(darkHtml).toContain('color:#F8FAFC')
  })

  it('preserves custom merchant brand colors across auto light/dark rules and explicit modes', () => {
    mockMatchMedia(true)
    const customColors = {
      primaryColor: '#123456',
      secondaryColor: '#ABCDEF',
      backgroundColor: '#223344',
    }

    const { container } = render(
      <PayPage initialPayload={buildPayload({ themeMode: 'auto', ...customColors })} />,
    )

    const styleEl = container.querySelector('style[data-pay-theme-style]')
    expect(styleEl).not.toBeNull()
    const css = styleEl?.textContent ?? ''
    const [lightSection, darkSection] = css.split('@media (prefers-color-scheme: dark)')

    expect(lightSection).toContain('#223344')
    expect(lightSection).toContain('rgba(18, 52, 86, 0.12)')
    expect(lightSection).toContain('rgba(171, 205, 239, 0.15)')
    expect(darkSection).toContain('#223344')
    expect(darkSection).toContain('rgba(18, 52, 86, 0.2)')
    expect(darkSection).toContain('rgba(171, 205, 239, 0.24)')
  })

  it('applies auto-theme CSS scope to password-protected pay links on SSR', () => {
    const html = renderToString(
      <PayPage initialPayload={buildPayload({ themeMode: 'auto', requiresPassword: true })} />,
    )

    expect(html).toContain('data-pay-theme-scope=')
    expect(html).toContain('data-pay-theme-style=')
    expect(html).toContain('@media (prefers-color-scheme: dark)')
    expect(html).toContain('background:var(--om-pay-page-bg)')
    expect(html).toContain('color:var(--om-pay-text)')
  })
})
