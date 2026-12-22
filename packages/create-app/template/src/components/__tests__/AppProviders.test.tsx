/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { serializeDictionary, type DictionaryPayload } from '@open-mercato/shared/lib/i18n/dictionary-payload'
import { AppProviders } from '../AppProviders'

let mockPathname = '/login'

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}))

jest.mock('@open-mercato/ui/theme/ThemeProvider', () => ({
  ThemeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/theme/QueryProvider', () => ({
  QueryProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/frontend/Layout', () => ({
  FrontendLayout: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => (
    <div data-testid="frontend-layout">{children}{footer}</div>
  ),
}))

jest.mock('@open-mercato/ui/frontend/AuthFooter', () => ({
  AuthFooter: ({ hideOnLogin }: { hideOnLogin?: boolean }) => <footer data-hide-on-login={hideOnLogin} />,
}))

jest.mock('@/components/ClientBootstrap', () => ({
  resolveClientBootstrapProfile: (pathname: string) => pathname.startsWith('/backend') ? 'backend' : 'public',
  ClientBootstrapProvider: ({ children, profile }: { children: React.ReactNode; profile: string }) => (
    <div data-testid="client-bootstrap" data-profile={profile}>{children}</div>
  ),
}))

jest.mock('@/components/ComponentOverridesBootstrap', () => ({
  ComponentOverridesBootstrap: ({ children, profile }: { children: React.ReactNode; profile: string }) => (
    <div data-testid="component-overrides" data-profile={profile}>{children}</div>
  ),
}))

jest.mock('@/components/GlobalNoticeBars', () => ({
  GlobalNoticeBars: () => <div data-testid="global-notice-bars" />,
}))

describe('AppProviders', () => {
  const localeProps = { locale: 'en', dict: { test: 'value' }, localeLocked: false, supportedLocales: ['en'] } as const

  it('renders locale changes from serialized server dictionaries', () => {
    function Greeting() {
      const t = useT()
      return <span>{t('extensions.test.greeting', { name: 'Ada' })}</span>
    }

    const renderGreeting = (locale: 'pl' | 'en', greeting: string) => {
      const payload = serializeDictionary({ 'extensions.test.greeting': greeting })
      const received: DictionaryPayload = [payload[0]]
      return <AppProviders {...localeProps} locale={locale} dict={received} noticeBarsEnabled={false}><Greeting /></AppProviders>
    }

    const { rerender } = render(renderGreeting('pl', 'Witaj, {name}'))
    expect(screen.getByText('Witaj, Ada')).toBeInTheDocument()
    rerender(renderGreeting('en', 'Hello, {name}'))
    expect(screen.getByText('Hello, Ada')).toBeInTheDocument()
  })

  it('opts out of the shared footer on the redesigned login page', () => {
    render(<AppProviders {...localeProps} noticeBarsEnabled={false}>{null}</AppProviders>)

    expect(screen.getByRole('contentinfo')).toHaveAttribute('data-hide-on-login', 'true')
  })

  it('renders GlobalNoticeBars when notice bars are enabled', () => {
    render(
      <AppProviders {...localeProps} noticeBarsEnabled={true}>
        <div>content</div>
      </AppProviders>,
    )

    expect(screen.getByTestId('global-notice-bars')).toBeInTheDocument()
  })

  it('does not render GlobalNoticeBars when notice bars are disabled', () => {
    render(
      <AppProviders {...localeProps} noticeBarsEnabled={false}>
        <div>content</div>
      </AppProviders>,
    )

    expect(screen.queryByTestId('global-notice-bars')).not.toBeInTheDocument()
  })

  it('passes the pathname-scoped profile to both bootstrap providers', () => {
    mockPathname = '/backend/customers'
    render(
      <AppProviders {...localeProps} noticeBarsEnabled={false}>
        <div>content</div>
      </AppProviders>,
    )

    expect(screen.getByTestId('client-bootstrap')).toHaveAttribute('data-profile', 'backend')
    expect(screen.getByTestId('component-overrides')).toHaveAttribute('data-profile', 'backend')
    mockPathname = '/login'
  })
})
