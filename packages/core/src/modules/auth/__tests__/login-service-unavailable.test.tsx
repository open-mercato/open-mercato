/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from '@testing-library/react'
import LoginPage from '../frontend/login'

const mockRouter = { replace: jest.fn() }
const mockSearchParams = new URLSearchParams()
const mockFetch = jest.fn()
const originalFetch = globalThis.fetch

jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
  useLocale: () => 'en',
  useLocaleLocked: () => false,
  useSupportedLocales: () => ['en'],
}))

jest.mock('@open-mercato/ui/frontend/LanguageSwitcher', () => ({
  LanguageSwitcher: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn().mockResolvedValue({ result: {} }),
}))

jest.mock('@open-mercato/ui/backend/AuthSessionGuard', () => ({
  notifyAuthIdentityChange: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_handle: string, fallback: unknown) => fallback,
}))

beforeEach(() => {
  mockFetch.mockReset()
  mockRouter.replace.mockClear()
  globalThis.fetch = mockFetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

function renderLoginForm() {
  render(<LoginPage />)
  fireEvent.change(screen.getByLabelText('auth.email'), { target: { value: 'staff@example.test' } })
  fireEvent.change(screen.getByLabelText('auth.password'), { target: { value: 'test-password' } })
}

async function submitLogin() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  })
}

function expectCredentialValidity(invalid: boolean) {
  expect(screen.getByLabelText('auth.email')).toHaveAttribute('aria-invalid', String(invalid))
  expect(screen.getByLabelText('auth.password')).toHaveAttribute('aria-invalid', String(invalid))
}

describe('staff login responses', () => {
  it.each([
    [500, 'application/json', '{"ok":false,"error":"An error occurred. Please try again."}'],
    [502, 'text/html', '<html>Upstream service error</html>'],
    [503, 'application/json', ''],
  ])('shows the same availability feedback for HTTP %i', async (status, contentType, body) => {
    mockFetch.mockResolvedValueOnce(new Response(body, {
      status,
      headers: { 'content-type': contentType },
    }))
    renderLoginForm()

    await submitLogin()

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Service temporarily unavailable. Please try again in a moment.',
    )
    expectCredentialValidity(false)
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled()
    expect(mockRouter.replace).not.toHaveBeenCalled()
  })

  it('still marks credentials invalid on a 401 after an unavailable response', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response('{"ok":false,"error":"Invalid email or password"}', {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }))
    renderLoginForm()

    await submitLogin()
    expect(screen.getByTestId('login-service-unavailable')).toBeInTheDocument()
    await submitLogin()

    expect(screen.queryByTestId('login-service-unavailable')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid email or password')
    expectCredentialValidity(true)
    expect(mockRouter.replace).not.toHaveBeenCalled()
  })

  it.each([
    ['followed redirect', { redirected: true, url: 'https://example.test/backend', ok: true, status: 200 }, 'https://example.test/backend'],
    ['JSON redirect', new Response('{"redirect":"/backend"}', {
      headers: { 'content-type': 'application/json' },
    }), '/backend'],
  ])('still navigates on a successful %s after retry', async (_kind, response, destination) => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(response)
    renderLoginForm()

    await submitLogin()
    expect(screen.getByTestId('login-service-unavailable')).toBeInTheDocument()
    await submitLogin()

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expectCredentialValidity(false)
    expect(mockRouter.replace).toHaveBeenCalledWith(destination)
  })
})
