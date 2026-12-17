/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/types'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'
import PortalUserMfaSectionWidget from '../widget.client'
import widget from '../widget'
import { injectionTable } from '../../../injection-table'

const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockRequireSudo = jest.fn()
const mockFlash = jest.fn()
const mockRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: mockRunMutation,
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('../../../../components/SudoProvider', () => ({
  SudoProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('../../../../components/hooks/useSudoChallenge', () => ({
  useSudoChallenge: () => ({ requireSudo: mockRequireSudo, isSudoActive: false }),
}))

jest.mock('@simplewebauthn/browser', () => ({
  startRegistration: jest.fn(),
}))

const CUSTOMER_USER_ID = '55555555-5555-4555-8555-555555555555'

const enrolledStatus = {
  enrolled: true,
  methods: [{ type: 'totp', label: 'Work phone', lastUsedAt: '2026-11-01T10:00:00.000Z' }],
  recoveryCodesRemaining: 8,
  enforced: true,
  compliant: true,
}

function renderWidget() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <PortalUserMfaSectionWidget context={{ customerUserId: CUSTOMER_USER_ID, tenantId: 't', organizationId: 'o' }} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockApiCall.mockResolvedValue({ ok: true, status: 200, result: enrolledStatus })
  mockApiCallOrThrow.mockResolvedValue({ ok: true, status: 200, result: { ok: true } })
  mockRequireSudo.mockResolvedValue('sudo-token')
})

describe('portal user MFA section widget', () => {
  it('is injected into the customer user detail sections and gated by the reset feature', () => {
    expect(injectionTable['customer_accounts.portal-user.detail:sections']).toEqual([
      { widgetId: 'security.injection.portal-user-mfa-section', priority: 100 },
    ])
    expect(widget.metadata.id).toBe('security.injection.portal-user-mfa-section')
    expect(widget.metadata.features).toEqual(['security.portal_mfa.reset'])
  })

  it('renders the customer user MFA status', async () => {
    renderWidget()

    expect(await screen.findByText('Authenticator app')).toBeInTheDocument()
    expect(screen.getByText('Multi-factor authentication')).toBeInTheDocument()
    expect(screen.getByText('Work phone')).toBeInTheDocument()
    expect(screen.getByText('Enrolled')).toBeInTheDocument()
    expect(screen.getByText('Required by policy')).toBeInTheDocument()
    expect(screen.getByTestId('portal-user-mfa-recovery-codes')).toHaveTextContent('8')
    expect(mockApiCall).toHaveBeenCalledWith(`/api/security/portal/users/${CUSTOMER_USER_ID}/mfa/status`)
  })

  it('shows a neutral not-enrolled state when MFA is optional and not set up', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { enrolled: false, methods: [], recoveryCodesRemaining: 0, enforced: false, compliant: true },
    })
    renderWidget()

    expect(await screen.findByText('Not enrolled')).toBeInTheDocument()
    expect(screen.getByText('No verification methods enrolled.')).toBeInTheDocument()
  })

  it('shows Pending instead of Overdue when unenrolled inside an active grace period', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        enrolled: false,
        methods: [],
        recoveryCodesRemaining: 0,
        enforced: true,
        compliant: false,
        deadline: '2999-12-01T00:00:00.000Z',
      },
    })
    renderWidget()

    expect(await screen.findByText('Pending')).toBeInTheDocument()
    expect(screen.queryByText('Overdue')).not.toBeInTheDocument()
  })

  it('shows Overdue when unenrolled after the enforcement deadline has expired', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        enrolled: false,
        methods: [],
        recoveryCodesRemaining: 0,
        enforced: true,
        compliant: false,
        deadline: '2000-01-01T00:00:00.000Z',
      },
    })
    renderWidget()

    expect(await screen.findByText('Overdue')).toBeInTheDocument()
    expect(screen.queryByText('Pending')).not.toBeInTheDocument()
  })

  it('renders an error message when the status cannot be loaded', async () => {
    mockApiCall.mockResolvedValueOnce({ ok: false, status: 404, result: null })
    renderWidget()

    expect(await screen.findByText('Failed to load multi-factor authentication status.')).toBeInTheDocument()
  })

  it('requires a reason before submitting the reset', async () => {
    renderWidget()
    fireEvent.click(await screen.findByRole('button', { name: 'Reset MFA' }))

    const dialog = await screen.findByRole('dialog')
    const confirm = Array.from(dialog.querySelectorAll('button[type="submit"]'))[0] as HTMLButtonElement
    expect(confirm).toBeDisabled()

    const reason = screen.getByLabelText('Reason')
    fireEvent.keyDown(reason, { key: 'Enter', metaKey: true })

    expect(await screen.findByText('Reason is required.')).toBeInTheDocument()
    expect(mockRequireSudo).not.toHaveBeenCalled()
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
  })

  it('challenges sudo, posts the reset and flashes success', async () => {
    renderWidget()
    fireEvent.click(await screen.findByRole('button', { name: 'Reset MFA' }))
    await screen.findByRole('dialog')

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: '  Lost device  ' } })
    fireEvent.keyDown(screen.getByLabelText('Reason'), { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Multi-factor authentication was reset.', 'success'))
    expect(mockRequireSudo).toHaveBeenCalledWith('security.admin.portal_mfa.reset')
    expect(mockApiCallOrThrow).toHaveBeenCalledWith(
      `/api/security/portal/users/${CUSTOMER_USER_ID}/mfa/reset`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-sudo-token': 'sudo-token' }),
        body: JSON.stringify({ reason: 'Lost device' }),
      }),
    )
    expect(mockRunMutation).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))
  })

  it('does not reset when the sudo challenge is cancelled', async () => {
    mockRequireSudo.mockResolvedValueOnce(null)
    renderWidget()
    fireEvent.click(await screen.findByRole('button', { name: 'Reset MFA' }))
    await screen.findByRole('dialog')

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Lost device' } })
    fireEvent.keyDown(screen.getByLabelText('Reason'), { key: 'Enter', metaKey: true })

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Sudo challenge cancelled.', 'error'))
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
  })

  it('formats method lastUsedAt using tenant DateLocaleSettings', async () => {
    const settings: ResolvedDateLocaleSettings = {
      locale: 'en-GB',
      dateFormat: 'dd.MM.yyyy',
      dateTimeFormat: "yyyy-MM-dd HH:mm 'MFA-W'",
      timeFormat: 'HH:mm',
      timeZone: 'Pacific/Kiritimati',
      firstDayOfWeek: 1,
    }
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        ...enrolledStatus,
        methods: [{ type: 'totp', label: 'Work phone', lastUsedAt: '2026-07-12T22:30:00.000Z' }],
      },
    })

    render(
      <I18nProvider locale="en" dict={{}}>
        <DateLocaleSettingsProvider value={settings}>
          <PortalUserMfaSectionWidget context={{ customerUserId: CUSTOMER_USER_ID, tenantId: 't', organizationId: 'o' }} />
        </DateLocaleSettingsProvider>
      </I18nProvider>,
    )

    expect(await screen.findByText(/2026-07-13 12:30 MFA-W/)).toBeInTheDocument()
  })
})
