/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import PortalMfaSetupPage from '../PortalMfaSetupPage'

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()
const mockReplace = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

jest.mock('@open-mercato/shared/lib/navigation/pageReload', () => ({
  navigateWithPageReload: jest.fn(),
  replaceWithPageReload: (path: string) => mockReplace(path),
}))

jest.mock('@simplewebauthn/browser', () => ({
  startRegistration: jest.fn(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, className }: { children: React.ReactNode; href: string; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => <span role="img" aria-label={alt} data-src={src} />,
}))

const RECOVERY_CODES = ['aaaa-1111', 'bbbb-2222']

function mockPendingEnrollment() {
  mockApiCall.mockImplementation(async (url: string) => {
    if (url.endsWith('/challenge')) {
      return { ok: true, status: 200, result: { challengeId: 'enroll-1', step: 'enroll', flow: 'password', availableMethods: [], allowRecoveryCode: false } }
    }
    return {
      ok: true,
      status: 200,
      result: {
        providers: [
          { type: 'totp', label: 'Authenticator app', icon: 'Smartphone', allowMultiple: false },
          { type: 'otp_email', label: 'Email code', icon: 'Mail', allowMultiple: false },
        ],
        policy: { enforced: true, allowedMethods: null, deadline: null },
      },
    }
  })
}

function renderPage() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <PortalMfaSetupPage orgSlug="acme" />
    </I18nProvider>,
  )
}

beforeEach(() => {
  mockApiCall.mockReset()
  mockReadApiResultOrThrow.mockReset()
  mockReplace.mockReset()
})

describe('PortalMfaSetupPage', () => {
  it('walks the stepper and requires the saved-codes confirmation before continuing', async () => {
    mockPendingEnrollment()
    mockReadApiResultOrThrow.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        return { providerType: 'totp', setupId: 'setup-1', clientData: { secret: 'JBSWY3DPEHPK3PXP', qrDataUrl: 'data:image/png;base64,AAA' } }
      }
      return { ok: true, recoveryCodes: RECOVERY_CODES, redirect: '/acme/portal/dashboard' }
    })

    renderPage()

    expect(screen.queryByRole('button', { name: 'Email code' })).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Authenticator app' }))

    const secret = await screen.findByTestId('portal-mfa-totp-secret')
    expect(secret).toHaveValue('JBSWY3DPEHPK3PXP')
    expect(mockApiCall).toHaveBeenCalledWith('/api/security/portal/mfa/challenge', { cache: 'no-store' })
    expect(mockReadApiResultOrThrow.mock.calls[0][0]).toBe('/api/security/portal/mfa/provider/totp')

    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByText('aaaa-1111')).toBeInTheDocument()
    const confirmCall = mockReadApiResultOrThrow.mock.calls[1]
    expect(JSON.parse(String(confirmCall[1].body))).toEqual({ setupId: 'setup-1', payload: { code: '123456' } })

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    expect(continueButton).toBeDisabled()
    fireEvent.click(continueButton)
    expect(mockReplace).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('checkbox'))
    expect(continueButton).toBeEnabled()
    fireEvent.click(continueButton)

    expect(mockReplace).toHaveBeenCalledWith('/acme/portal/dashboard')
  })

  it('shows the expired state when the pending sign-in is no longer valid', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 401, result: { ok: false } })

    renderPage()

    expect(await screen.findByText('Your sign-in expired')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/acme/portal/login')
  })

  it('shows the expired state when a spent pending sign-in has no customer session behind it', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.endsWith('/challenge')) {
        return { ok: false, status: 410, result: { ok: false } }
      }
      return { ok: false, status: 401, result: { ok: false } }
    })

    renderPage()

    expect(await screen.findByText('Your sign-in expired')).toBeInTheDocument()
    expect(mockApiCall).toHaveBeenCalledWith('/api/security/portal/mfa/status')
  })

  it('falls back to grace-period enrolment when a leftover spent pending sign-in answers 410 for a signed-in customer', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.endsWith('/challenge')) {
        return { ok: false, status: 410, result: { ok: false } }
      }
      if (url.endsWith('/status')) {
        return {
          ok: true,
          status: 200,
          result: { enrolled: false, enforced: true, deadline: '2999-12-01T00:00:00.000Z', compliant: false, canManage: true },
        }
      }
      return {
        ok: true,
        status: 200,
        result: {
          providers: [{ type: 'totp', label: 'Authenticator app', icon: 'Smartphone', allowMultiple: false }],
          policy: { enforced: true, allowedMethods: ['totp'], deadline: '2999-12-01T00:00:00.000Z' },
        },
      }
    })

    renderPage()

    expect(await screen.findByRole('link', { name: 'Back to dashboard' })).toHaveAttribute('href', '/acme/portal/dashboard')
    expect(screen.queryByText('Your sign-in expired')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Authenticator app' })).toBeInTheDocument()
  })

  it('supports authenticated grace-period enrolment with re-authentication for customers without portal.security.mfa.manage', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.endsWith('/challenge')) {
        return { ok: false, status: 401, result: { ok: false } }
      }
      if (url.endsWith('/status')) {
        return {
          ok: true,
          status: 200,
          result: {
            enrolled: false,
            enforced: true,
            deadline: '2999-12-01T00:00:00.000Z',
            compliant: false,
            canManage: false,
          },
        }
      }
      return {
        ok: true,
        status: 200,
        result: {
          providers: [{ type: 'totp', label: 'Authenticator app', icon: 'Smartphone', allowMultiple: false }],
          policy: { enforced: true, allowedMethods: ['totp'], deadline: '2999-12-01T00:00:00.000Z' },
        },
      }
    })
    mockReadApiResultOrThrow.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        return { providerType: 'totp', setupId: 'setup-grace-1', clientData: { secret: 'JBSWY3DPEHPK3PXP' } }
      }
      return { ok: true, recoveryCodes: RECOVERY_CODES }
    })

    renderPage()

    expect(await screen.findByRole('link', { name: 'Back to dashboard' })).toHaveAttribute('href', '/acme/portal/dashboard')
    fireEvent.click(screen.getByRole('button', { name: 'Authenticator app' }))

    const passwordInput = await screen.findByLabelText('Current password')
    fireEvent.change(passwordInput, { target: { value: 'correct-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByTestId('portal-mfa-totp-secret')).toHaveValue('JBSWY3DPEHPK3PXP')
    expect(JSON.parse(String(mockReadApiResultOrThrow.mock.calls[0][1].body))).toEqual({
      reauth: { currentPassword: 'correct-password' },
    })

    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('aaaa-1111')).toBeInTheDocument()
  })

  it('keeps the user on the setup step when the confirmation code is rejected', async () => {
    mockPendingEnrollment()
    mockReadApiResultOrThrow.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        return { providerType: 'totp', setupId: 'setup-1', clientData: { secret: 'JBSWY3DPEHPK3PXP' } }
      }
      throw Object.assign(new Error('Invalid code'), { status: 400 })
    })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Authenticator app' }))
    fireEvent.change(await screen.findByLabelText('6-digit code'), { target: { value: '000000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByText('Invalid code')).toBeInTheDocument()
    expect(screen.queryByTestId('portal-mfa-recovery-codes')).not.toBeInTheDocument()
    expect(mockReplace).not.toHaveBeenCalled()
  })
})
