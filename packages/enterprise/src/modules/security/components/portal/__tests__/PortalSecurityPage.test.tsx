/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/types'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'
import PortalSecurityPage from '../PortalSecurityPage'

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()
const mockReplace = jest.fn()
const mockStartAuthentication = jest.fn()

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
  startAuthentication: (...args: unknown[]) => mockStartAuthentication(...args),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => <span role="img" aria-label={alt} data-src={src} />,
}))

jest.mock('@open-mercato/ui/portal/PortalContext', () => ({
  usePortalContext: () => ({
    auth: { user: { id: 'customer-1', email: 'jane@example.com' }, loading: false },
  }),
}))

type SecurityFixture = {
  methods: Array<{ id: string; type: string; label: string | null; createdAt: string; lastUsedAt: string | null }>
  enforced?: boolean
  deadline?: string | null
  passkeyAvailable?: boolean
}

function mockSecurityData({ methods, enforced = false, deadline = null, passkeyAvailable = false }: SecurityFixture) {
  mockApiCall.mockImplementation(async (url: string) => {
    if (url.endsWith('/methods')) {
      return { ok: true, status: 200, result: { methods, recoveryCodesRemaining: 8 } }
    }
    if (url.endsWith('/status')) {
      return { ok: true, status: 200, result: { enrolled: methods.length > 0, enforced, deadline, compliant: methods.length > 0 } }
    }
    return {
      ok: true,
      status: 200,
      result: {
        providers: [
          { type: 'totp', label: 'Authenticator app', icon: 'Smartphone', allowMultiple: true },
          ...(passkeyAvailable ? [{ type: 'passkey', label: 'Passkey', icon: 'Fingerprint', allowMultiple: true }] : []),
        ],
        policy: { enforced, allowedMethods: null, deadline },
      },
    }
  })
}

const totpMethod = { id: '11111111-1111-4111-8111-111111111111', type: 'totp', label: 'Work phone', createdAt: '2026-11-13T10:00:00.000Z', lastUsedAt: null }

function httpError(status: number): Error {
  return Object.assign(new Error(`failed ${status}`), { status })
}

function renderPage() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <PortalSecurityPage orgSlug="acme" />
    </I18nProvider>,
  )
}

beforeEach(() => {
  mockApiCall.mockReset()
  mockReadApiResultOrThrow.mockReset()
  mockReplace.mockReset()
  mockStartAuthentication.mockReset()
})

describe('PortalSecurityPage', () => {
  it('lists enrolled methods and the remaining recovery codes', async () => {
    mockSecurityData({ methods: [totpMethod] })

    renderPage()

    const rows = await screen.findAllByTestId('portal-mfa-method-row')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]).getByText('Authenticator app · Work phone')).toBeInTheDocument()
    expect(within(rows[0]).getByText(/Never used/)).toBeInTheDocument()
    expect(screen.getByTestId('portal-mfa-recovery-remaining')).toHaveTextContent('8 remaining')
    expect(screen.queryByTestId('portal-mfa-grace-notice')).not.toBeInTheDocument()
  })

  it('offers passkeys when the effective portal policy is disabled and the provider is available', async () => {
    mockSecurityData({ methods: [], enforced: false, passkeyAvailable: true })

    renderPage()

    expect(await screen.findByRole('button', { name: 'Add passkey' })).toBeEnabled()
  })

  it('collects a fresh passkey assertion when the only enrolled factor is a passkey', async () => {
    mockSecurityData({ methods: [{ ...totpMethod, type: 'passkey' }] })
    const assertion = { id: 'test-credential' }
    mockStartAuthentication.mockResolvedValue(assertion)
    mockReadApiResultOrThrow
      .mockResolvedValueOnce({ challengeToken: 'test-challenge-token', clientData: { challenge: 'test-challenge' } })
      .mockResolvedValueOnce({ recoveryCodes: ['test-recovery-code'] })

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Verify with passkey' }))

    await screen.findByText('New recovery codes generated. Your old codes no longer work.')
    expect(mockReadApiResultOrThrow).toHaveBeenNthCalledWith(
      1, '/api/security/portal/mfa/reauth/prepare', { method: 'POST' },
    )
    expect(mockStartAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: 'test-challenge' } })
    expect(mockReadApiResultOrThrow).toHaveBeenNthCalledWith(
      2,
      '/api/security/portal/mfa/recovery-codes/regenerate',
      expect.objectContaining({
        body: JSON.stringify({ reauth: {
          methodType: 'passkey', challengeToken: 'test-challenge-token', payload: { response: assertion },
        } }),
      }),
    )
  })

  it('opens the re-auth dialog when adding a method answers 403 and retries with the re-auth body', async () => {
    mockSecurityData({ methods: [totpMethod] })
    mockReadApiResultOrThrow
      .mockRejectedValueOnce(httpError(403))
      .mockResolvedValueOnce({ providerType: 'totp', setupId: 'setup-2', clientData: { secret: 'NEWSECRET' } })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Add authenticator app' }))

    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Verification code'), { target: { value: '654321' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByTestId('portal-mfa-totp-secret')).toHaveValue('NEWSECRET')
    const retryBody = JSON.parse(String(mockReadApiResultOrThrow.mock.calls[1][1].body))
    expect(retryBody).toEqual({ reauth: { methodType: 'totp', payload: { code: '654321' } } })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('asks for the current password before adding the first method', async () => {
    mockSecurityData({ methods: [] })
    mockReadApiResultOrThrow.mockResolvedValueOnce({ providerType: 'totp', setupId: 'setup-1', clientData: { secret: 'FIRSTSECRET' } })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Add authenticator app' }))

    const dialog = await screen.findByRole('dialog')
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
    expect(within(dialog).getByText('Enter your current password to add your first verification method.')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Use a code from my authenticator app instead' })).not.toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Current password'), { target: { value: 'secret-password' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByTestId('portal-mfa-totp-secret')).toHaveValue('FIRSTSECRET')
    const [url, init] = mockReadApiResultOrThrow.mock.calls[0]
    expect(url).toBe('/api/security/portal/mfa/provider/totp')
    expect(JSON.parse(String(init.body))).toEqual({ reauth: { currentPassword: 'secret-password' } })
  })

  it('tells a passwordless customer to set a password when the first-method re-auth answers password_required', async () => {
    mockSecurityData({ methods: [] })
    mockReadApiResultOrThrow.mockRejectedValueOnce(Object.assign(httpError(403), { code: 'password_required' }))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Add authenticator app' }))

    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Current password'), { target: { value: 'anything' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))

    expect(await within(dialog).findByText('Set a password for your account before adding a sign-in method.')).toBeInTheDocument()
    expect(within(dialog).queryByText('We could not verify it is you. Please try again.')).not.toBeInTheDocument()
  })

  it('shows the organization requirement message when removal answers 409', async () => {
    mockSecurityData({ methods: [totpMethod, { ...totpMethod, id: '22222222-2222-4222-8222-222222222222', label: 'Tablet' }], enforced: true })
    mockReadApiResultOrThrow.mockRejectedValueOnce(httpError(409))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Work phone' }))

    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use my password instead' }))
    fireEvent.change(within(dialog).getByLabelText('Current password'), { target: { value: 'secret-password' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByText('This method is required by your organization. Add another method before removing it.')).toBeInTheDocument()
    const [url, init] = mockReadApiResultOrThrow.mock.calls[0]
    expect(url).toBe(`/api/security/portal/mfa/methods/${totpMethod.id}`)
    expect(init.method).toBe('DELETE')
    expect(JSON.parse(String(init.body))).toEqual({ reauth: { currentPassword: 'secret-password' } })
  })

  it('disables removing the last method while MFA is enforced', async () => {
    mockSecurityData({ methods: [totpMethod], enforced: true })

    renderPage()

    expect(await screen.findByRole('button', { name: 'Remove Work phone' })).toBeDisabled()
  })

  it('shows the grace warning when enforcement starts in the future and nothing is enrolled', async () => {
    mockSecurityData({ methods: [], enforced: true, deadline: '2999-01-01T00:00:00.000Z' })

    renderPage()

    expect(await screen.findByTestId('portal-mfa-grace-notice')).toBeInTheDocument()
  })

  it('formats method createdAt and lastUsedAt using tenant DateLocaleSettings', async () => {
    const settings: ResolvedDateLocaleSettings = {
      locale: 'en-GB',
      dateFormat: "dd.MM.yyyy 'PORTAL'",
      dateTimeFormat: 'yyyy-MM-dd HH:mm',
      timeFormat: 'HH:mm',
      timeZone: 'Pacific/Kiritimati',
      firstDayOfWeek: 1,
    }
    mockSecurityData({
      methods: [{
        ...totpMethod,
        createdAt: '2026-07-12T22:30:00.000Z',
        lastUsedAt: '2026-07-14T22:15:00.000Z',
      }],
    })

    render(
      <I18nProvider locale="en" dict={{}}>
        <DateLocaleSettingsProvider value={settings}>
          <PortalSecurityPage orgSlug="acme" />
        </DateLocaleSettingsProvider>
      </I18nProvider>,
    )

    const row = (await screen.findAllByTestId('portal-mfa-method-row'))[0]
    expect(row).toHaveTextContent('13.07.2026 PORTAL')
    expect(row).toHaveTextContent('15.07.2026 PORTAL')
  })
})
