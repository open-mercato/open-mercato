/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const navigateWithPageReloadMock = jest.fn()
const replaceWithPageReloadMock = jest.fn()
const portalContextState: { tenant: unknown } = {
  tenant: { tenantId: 't-1', organizationId: 'o-1', organizationName: 'Acme', loading: false, error: null },
}
const searchParamsState: { token: string | null } = { token: 'invite-token-123' }

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/portal/PortalContext', () => ({
  usePortalContext: () => portalContextState,
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/spotIds', () => ({
  PortalInjectionSpots: { pageBefore: () => 'before', pageAfter: () => 'after' },
}))

jest.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (key: string) => (key === 'token' ? searchParamsState.token : null) }),
}))

jest.mock('@open-mercato/core/modules/portal/lib/navigation', () => ({
  navigateWithPageReload: (...args: unknown[]) => navigateWithPageReloadMock(...args),
  replaceWithPageReload: (...args: unknown[]) => replaceWithPageReloadMock(...args),
}))

import PortalInvitePage from '../frontend/[orgSlug]/portal/invite/page'

describe('PortalInvitePage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    portalContextState.tenant = { tenantId: 't-1', organizationId: 'o-1', organizationName: 'Acme', loading: false, error: null }
    searchParamsState.token = 'invite-token-123'
  })

  const fillForm = (
    getByLabelText: (matcher: string) => HTMLElement,
    displayName = 'Buyer User',
    password = 'pw12345678',
    confirm = 'pw12345678',
  ) => {
    fireEvent.change(getByLabelText('Display Name'), { target: { value: displayName } })
    fireEvent.change(getByLabelText('Password'), { target: { value: password } })
    fireEvent.change(getByLabelText('Confirm Password'), { target: { value: confirm } })
  }

  it('submits the invite token, password, and displayName before reloading the authenticated dashboard', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } })

    const { getByLabelText, getByRole } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText)
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await waitFor(() => expect(apiCallMock).toHaveBeenCalled())
    expect(apiCallMock).toHaveBeenCalledWith(
      '/api/customer_accounts/invitations/accept',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          token: 'invite-token-123',
          password: 'pw12345678',
          displayName: 'Buyer User',
        }),
      }),
    )
    expect(navigateWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/dashboard')
  })

  it('follows the second-factor redirect after accepting the invitation when mfa_required is returned', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { ok: true, mfa_required: true, mfa_step: 'enroll', redirect: '/acme/portal/mfa/enroll' },
    })

    const { getByLabelText, getByRole, queryByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText)
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await waitFor(() => expect(replaceWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/mfa/enroll'))
    expect(navigateWithPageReloadMock).not.toHaveBeenCalled()
    expect(queryByText(/invitation acceptance failed/i)).toBeNull()
  })

  it('ignores an absolute second-factor redirect and keeps the dashboard navigation', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { ok: true, mfa_required: true, redirect: 'https://evil.example/phish' },
    })

    const { getByLabelText, getByRole } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText)
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await waitFor(() => expect(navigateWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/dashboard'))
    expect(replaceWithPageReloadMock).not.toHaveBeenCalled()
  })

  it('renders the no-token error and disables the form when ?token= is missing', async () => {
    searchParamsState.token = null

    const { getByLabelText, getByRole, findByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)

    await findByText(/invalid or missing invitation token/i)
    expect((getByLabelText('Display Name') as HTMLInputElement).disabled).toBe(true)
    expect((getByLabelText('Password') as HTMLInputElement).disabled).toBe(true)
    expect((getByLabelText('Confirm Password') as HTMLInputElement).disabled).toBe(true)
    expect((getByRole('button', { name: 'Accept Invitation' }) as HTMLButtonElement).disabled).toBe(true)
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('blocks submission when display name is blank', async () => {
    const { getByLabelText, getByRole, findByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText, '  ')
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await findByText(/display name is required/i)
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('blocks submission and surfaces a mismatch error when passwords do not match', async () => {
    const { getByLabelText, getByRole, findByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText, 'Buyer User', 'pw12345678', 'different1')
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await findByText(/passwords do not match/i)
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('renders invalid-token message on HTTP 400', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 400, result: { ok: false, error: 'Invalid or expired invitation' } })

    const { getByLabelText, getByRole, findByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText)
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await findByText(/invalid or expired invitation/i)
  })

  it('keeps a valid invitation usable after a password-policy rejection', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: false, status: 400, result: { ok: false, error: 'Validation failed', details: { password: ['Password does not meet the requirements.'] } } })
      .mockResolvedValueOnce({ ok: true, status: 201, result: { ok: true } })
    const { getByLabelText, getByRole, findByText, queryByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText, 'Buyer User', 'longpassword', 'longpassword')
    await act(async () => { fireEvent.click(getByRole('button', { name: 'Accept Invitation' })) })
    await findByText(/check the password requirements/i)
    expect(queryByText(/invalid or expired invitation/i)).toBeNull()
    fillForm(getByLabelText, 'Buyer User', 'Compliant-Password-123!', 'Compliant-Password-123!')
    await act(async () => { fireEvent.click(getByRole('button', { name: 'Accept Invitation' })) })
    await waitFor(() => expect(navigateWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/dashboard'))
    expect(apiCallMock).toHaveBeenLastCalledWith('/api/customer_accounts/invitations/accept', expect.objectContaining({
      body: JSON.stringify({ token: 'invite-token-123', password: 'Compliant-Password-123!', displayName: 'Buyer User' }),
    }))
  })

  it('renders the translated server message when session issuance is temporarily unavailable (HTTP 503)', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      result: { ok: false, error: 'Sign-in is temporarily unavailable. Go to the sign-in page and start again in a moment.' },
    })

    const { getByLabelText, getByRole, findByText, queryByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText)
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await findByText('Sign-in is temporarily unavailable. Go to the sign-in page and start again in a moment.')
    expect(queryByText(/invitation acceptance failed/i)).toBeNull()
    expect(navigateWithPageReloadMock).not.toHaveBeenCalled()
  })

  it('falls back to the generic invitation error on HTTP 503 without a server message', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 503, result: { ok: false } })

    const { getByLabelText, getByRole, findByText } = renderWithProviders(<PortalInvitePage params={{ orgSlug: 'acme' }} />)
    fillForm(getByLabelText)
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await findByText(/invitation acceptance failed/i)
  })

  it('renders the localized generic message instead of the raw English server text on other failures', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 500, result: { ok: false, error: 'Internal Server Error' } })

    const { getByLabelText, getByRole, findByText, queryByText } = renderWithProviders(
      <PortalInvitePage params={{ orgSlug: 'acme' }} />,
      { locale: 'pl', dict: { 'portal.invite.error.generic': 'Nie udało się przyjąć zaproszenia. Spróbuj ponownie.' } },
    )
    fillForm(getByLabelText)
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Accept Invitation' }))
    })

    await findByText('Nie udało się przyjąć zaproszenia. Spróbuj ponownie.')
    expect(queryByText(/internal server error/i)).toBeNull()
  })
})
