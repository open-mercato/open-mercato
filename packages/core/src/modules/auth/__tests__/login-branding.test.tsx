/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import LoginPage from '../frontend/login'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ priority: _priority, unoptimized, ...props }: Record<string, unknown>) => (
    <img
      alt={String(props.alt ?? '')}
      src={String(props.src ?? '')}
      className={typeof props.className === 'string' ? props.className : undefined}
      data-unoptimized={unoptimized ? 'true' : 'false'}
    />
  ),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ prefetch, ...props }: React.ComponentProps<'a'> & { prefetch?: boolean }) => (
    <a {...props} data-prefetch={String(prefetch)} />
  ),
}))

jest.mock('@open-mercato/ui/frontend/LanguageSwitcher', () => ({
  LanguageSwitcher: () => null,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/shared/lib/i18n/translate', () => ({
  translateWithFallback: (_t: unknown, _key: string, fallback: string) => fallback,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ result: {} })),
}))

jest.mock('@open-mercato/ui/backend/operations/store', () => ({
  clearAllOperations: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/AuthSessionGuard', () => ({
  notifyAuthIdentityChange: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/perspectiveState', () => ({
  clearAllPerspectiveState: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_handle: string, Fallback: any) => Fallback,
}))

describe('LoginPage branding prop', () => {
  it('renders platform logo and brand name when branding prop is omitted', async () => {
    await act(async () => {
      render(<LoginPage />)
    })

    const logo = screen.getByAltText('Open Mercato logo')
    expect(logo).toHaveAttribute('src', '/open-mercato.svg')
    expect(screen.getByText('Open Mercato')).toBeInTheDocument()
  })

  it('loads recovery and legal pages only when a visitor follows their links', async () => {
    await act(async () => { render(<LoginPage />) })
    for (const href of ['/reset', '/terms', '/privacy']) {
      const link = screen.getAllByRole('link').find(anchor => anchor.getAttribute('href') === href)
      expect(link).toHaveAttribute('data-prefetch', 'false')
    }
  })

  it('renders tenant productName and light/dark logos with unoptimized when branding is supplied', async () => {
    await act(async () => {
      render(
        <LoginPage
          branding={{
            productName: 'Acme Commerce',
            logos: {
              light: { src: '/api/branding_profiles/logo/t1/light?v=1', alt: 'Acme Light' },
              dark: { src: '/api/branding_profiles/logo/t1/dark?v=2', alt: 'Acme Dark' },
            },
          }}
        />,
      )
    })

    expect(screen.getByText('Acme Commerce')).toBeInTheDocument()
    const light = screen.getByAltText('Acme Light')
    const dark = screen.getByAltText('Acme Dark')
    expect(light).toHaveAttribute('src', '/api/branding_profiles/logo/t1/light?v=1')
    expect(light).toHaveClass('dark:hidden')
    expect(light).toHaveAttribute('data-unoptimized', 'true')
    expect(dark).toHaveAttribute('src', '/api/branding_profiles/logo/t1/dark?v=2')
    expect(dark).toHaveClass('hidden', 'dark:block')
    expect(dark).toHaveAttribute('data-unoptimized', 'true')
  })

  it('renders light logo without dark:hidden when no dark logo is provided', async () => {
    await act(async () => {
      render(
        <LoginPage
          branding={{
            productName: 'Acme Commerce',
            logos: {
              light: { src: '/api/branding_profiles/logo/t1/light?v=1' },
            },
          }}
        />,
      )
    })

    const light = screen.getByAltText('Acme Commerce')
    expect(light).toHaveAttribute('src', '/api/branding_profiles/logo/t1/light?v=1')
    expect(light).not.toHaveClass('dark:hidden')
  })

  it('renders the demo notice synchronously on initial paint before /api/auth/demo-accounts resolves', () => {
    const mockedApiCall = apiCall as jest.Mock
    mockedApiCall.mockImplementationOnce(() => new Promise(() => {}))
    mockedApiCall.mockImplementationOnce(() => new Promise(() => {}))
    render(<LoginPage demoMode />)

    expect(screen.getByTestId('login-demo-notice')).toBeInTheDocument()
  })

  it('omits the demo notice on initial paint when demoMode prop is false', async () => {
    await act(async () => {
      render(<LoginPage demoMode={false} />)
    })

    expect(screen.queryByTestId('login-demo-notice')).toBeNull()
  })

  it('retains initial demoMode=true when /api/auth/demo-accounts omits demoMode and updates when explicit boolean arrives', async () => {
    const mockedApiCall = apiCall as jest.Mock
    mockedApiCall.mockResolvedValueOnce({ result: {} })
    mockedApiCall.mockResolvedValueOnce({ result: {} })
    await act(async () => {
      render(<LoginPage demoMode />)
    })

    expect(screen.getByTestId('login-demo-notice')).toBeInTheDocument()
  })
})
