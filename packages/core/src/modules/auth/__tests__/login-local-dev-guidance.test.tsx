/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import LoginPage from '../frontend/login'

const mockTranslate = (_key: string, fallback?: string, params?: Record<string, string | number>) => {
  if (!fallback) return _key
  if (!params) return fallback
  return Object.entries(params).reduce(
    (acc, [name, value]) => acc.replace(`{${name}}`, String(value)),
    fallback,
  )
}

const mockApiCall = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => <img alt={String(props.alt ?? '')} />,
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => <a href={typeof href === 'string' ? href : '#'} {...rest}>{children}</a>,
}))

jest.mock('@open-mercato/ui/frontend/LanguageSwitcher', () => ({
  LanguageSwitcher: () => null,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/shared/lib/i18n/translate', () => ({
  translateWithFallback: (_t: unknown, _key: string, fallback: string, params?: Record<string, string | number>) =>
    mockTranslate(_key, fallback, params),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/backend/operations/store', () => ({
  clearAllOperations: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/AuthSessionGuard', () => ({
  notifyAuthIdentityChange: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_handle: string, Fallback: any) => Fallback,
}))

beforeAll(() => {
  ;(globalThis as any).fetch = jest.fn(async () => ({ ok: true, json: async () => ({}), text: async () => '' }))
})

beforeEach(() => {
  jest.clearAllMocks()
})

describe('LoginPage — local development sign-in guidance', () => {
  it('shows verified default demo accounts and local credential source hint in local development', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/auth/demo-accounts') {
        return {
          ok: true,
          result: {
            accounts: [{ role: 'admin', email: 'admin@acme.com', password: 'secret' }],
            localDevGuidance: {
              envFile: 'apps/mercato/.env',
              setupLogPattern: '.mercato/logs/*-dev-setup-runner.log',
              hasCustomInitPasswords: false,
              hasScopedDemoAccounts: true,
            },
          },
        }
      }
      return { ok: false, result: {} }
    })

    await act(async () => {
      render(<LoginPage />)
    })

    await waitFor(() => {
      expect(screen.getByTestId('login-demo-accounts')).toBeTruthy()
      expect(screen.getByTestId('login-local-dev-guidance').textContent).toContain('apps/mercato/.env')
      expect(screen.getByTestId('login-local-dev-guidance').textContent).toContain('.mercato/logs/*-dev-setup-runner.log')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Fill in admin@acme.com' }))
    expect((document.querySelector('input[name="email"]') as HTMLInputElement).value).toBe('admin@acme.com')
    expect((document.querySelector('input[name="password"]') as HTMLInputElement).value).toBe('secret')
  })

  it('shows secret-free local guidance when custom init passwords are configured', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/auth/demo-accounts') {
        return {
          ok: true,
          result: {
            accounts: [],
            localDevGuidance: {
              envFile: '.env',
              setupLogPattern: '.mercato/logs/*-dev-setup-runner.log',
              hasCustomInitPasswords: true,
              hasScopedDemoAccounts: true,
            },
          },
        }
      }
      return { ok: false, result: {} }
    })

    await act(async () => {
      render(<LoginPage />)
    })

    await waitFor(() => {
      expect(screen.getByTestId('login-local-dev-guidance').textContent).toContain('OM_INIT_*_PASSWORD')
      expect(screen.getByTestId('login-local-dev-guidance').textContent).toContain('.env')
    })
  })

  it('hides demo accounts and local guidance completely in non-local profiles', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/auth/demo-accounts') {
        return { ok: true, result: { accounts: [] } }
      }
      return { ok: false, result: {} }
    })

    await act(async () => {
      render(<LoginPage />)
    })

    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith('/api/auth/demo-accounts', { cache: 'no-store' })
    })
    expect(screen.queryByTestId('login-demo-accounts')).toBeNull()
    expect(screen.queryByTestId('login-local-dev-guidance')).toBeNull()
  })
})
