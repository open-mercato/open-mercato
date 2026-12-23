/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const navigateWithPageReloadMock = jest.fn()
const replaceWithPageReloadMock = jest.fn()
const portalContextState: { tenant: any } = { tenant: { tenantId: 't-1', organizationId: 'o-1', organizationName: 'Acme', loading: false, error: null } }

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

jest.mock('@open-mercato/core/modules/portal/lib/navigation', () => ({
  navigateWithPageReload: (...args: unknown[]) => navigateWithPageReloadMock(...args),
  replaceWithPageReload: (...args: unknown[]) => replaceWithPageReloadMock(...args),
}))

import PortalLoginPage from '../frontend/[orgSlug]/portal/login/page'

describe('PortalLoginPage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    portalContextState.tenant = { tenantId: 't-1', organizationId: 'o-1', organizationName: 'Acme', loading: false, error: null }
  })

  it('submits credentials + organizationId to /api/customer_accounts/login on success', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } })

    const { getByLabelText, getByRole, queryByText } = renderWithProviders(<PortalLoginPage params={{ orgSlug: 'acme' }} />)
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'u@example.com' } })
    fireEvent.change(getByLabelText(/^password$/i), { target: { value: 'pw12345' } })
    await act(async () => {
      fireEvent.click(getByRole('button', { name: /sign in/i }))
    })

    await waitFor(() => expect(apiCallMock).toHaveBeenCalled())
    expect(apiCallMock).toHaveBeenCalledWith(
      '/api/customer_accounts/login',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'u@example.com', password: 'pw12345', organizationId: 'o-1' }),
      }),
    )
    // No error rendered on success — the page issues a navigation we don't assert
    // here (jsdom Location replacement is brittle); negative-path tests cover the
    // error-rendering branches.
    expect(queryByText(/invalid email or password/i)).toBeNull()
    expect(navigateWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/dashboard')
    expect(replaceWithPageReloadMock).not.toHaveBeenCalled()
  })

  const submitLogin = async () => {
    const rendered = renderWithProviders(<PortalLoginPage params={{ orgSlug: 'acme' }} />)
    fireEvent.change(rendered.getByLabelText(/email/i), { target: { value: 'u@example.com' } })
    fireEvent.change(rendered.getByLabelText(/^password$/i), { target: { value: 'pw12345' } })
    await act(async () => {
      fireEvent.click(rendered.getByRole('button', { name: /sign in/i }))
    })
    await waitFor(() => expect(apiCallMock).toHaveBeenCalled())
    return rendered
  }

  it('follows the second-factor redirect instead of opening the dashboard when mfa_required is returned', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { ok: true, mfa_required: true, mfa_step: 'challenge', redirect: '/acme/portal/mfa/challenge' },
    })

    const { queryByText } = await submitLogin()

    await waitFor(() => expect(replaceWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/mfa/challenge'))
    expect(navigateWithPageReloadMock).not.toHaveBeenCalled()
    expect(queryByText(/login failed/i)).toBeNull()
    expect(queryByText(/invalid email or password/i)).toBeNull()
  })

  it('ignores an off-origin second-factor redirect and keeps the normal post-login navigation', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { ok: true, mfa_required: true, redirect: '//evil.example/phish' },
    })

    await submitLogin()

    await waitFor(() => expect(navigateWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/dashboard'))
    expect(replaceWithPageReloadMock).not.toHaveBeenCalled()
  })

  it('renders the generic invalid-credentials message on every HTTP 401 (no account enumeration)', async () => {
    // The login API collapses unknown, inactive, locked, and unverified accounts into a
    // single generic 401 so the UI must not reveal which case occurred. Any prior
    // account-specific body (e.g. a deactivated/locked marker) must still render generically.
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 401, result: { ok: false, error: 'Account is deactivated' } })

    const { getByLabelText, getByRole, findByText, queryByText } = renderWithProviders(<PortalLoginPage params={{ orgSlug: 'acme' }} />)
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'u@example.com' } })
    fireEvent.change(getByLabelText(/^password$/i), { target: { value: 'pw' } })
    await act(async () => {
      fireEvent.click(getByRole('button', { name: /sign in/i }))
    })

    await findByText(/invalid email or password/i)
    expect(queryByText(/not active/i)).toBeNull()
    expect(queryByText(/account locked/i)).toBeNull()
  })

  it('renders the service-unavailable message, not invalid credentials, when the login API is overloaded (503)', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      result: { ok: false, error: 'Service temporarily unavailable. Please try again in a moment.' },
    })

    const { findByText, queryByText } = await submitLogin()

    await findByText('Service temporarily unavailable. Please try again in a moment.')
    expect(queryByText(/invalid email or password/i)).toBeNull()
    expect(navigateWithPageReloadMock).not.toHaveBeenCalled()
  })

  it('shows the org-not-found state immediately without credentials or signup options', () => {
    portalContextState.tenant = { tenantId: undefined, organizationId: undefined, loading: false, error: null }
    const { getByText, queryByLabelText, queryByRole } = renderWithProviders(<PortalLoginPage params={{ orgSlug: 'missing' }} />)
    expect(getByText(/organization not found/i)).toBeVisible()
    expect(queryByLabelText(/email/i)).toBeNull()
    expect(queryByRole('link', { name: /sign up/i })).toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it.each([
    [{ loading: true, error: null }, false],
    [{ loading: false, error: 'lookup failed' }, true],
  ])('preserves pending and error states: %j', (state, notFound) => {
    portalContextState.tenant = { ...portalContextState.tenant, ...state }
    const { queryByLabelText, queryByText } = renderWithProviders(<PortalLoginPage params={{ orgSlug: 'acme' }} />)
    expect(queryByLabelText(/email/i)).toBeNull()
    expect(!!queryByText(/organization not found/i)).toBe(notFound)
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('renders a generic error when apiCall throws', async () => {
    apiCallMock.mockRejectedValueOnce(new Error('network'))

    const { getByLabelText, getByRole, findByText } = renderWithProviders(<PortalLoginPage params={{ orgSlug: 'acme' }} />)
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'u@example.com' } })
    fireEvent.change(getByLabelText(/^password$/i), { target: { value: 'pw' } })
    await act(async () => {
      fireEvent.click(getByRole('button', { name: /sign in/i }))
    })

    await findByText(/login failed/i)
  })
})
