/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const portalContextState: { tenant: any } = { tenant: { tenantId: 't-1', organizationId: 'o-1', organizationName: 'Acme', loading: false, error: null } }

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/portal/PortalContext', () => ({
  usePortalContext: () => portalContextState,
}))

const navigateWithPageReloadMock = jest.fn()
const searchParamsState: { value: URLSearchParams } = { value: new URLSearchParams() }

jest.mock('next/navigation', () => ({
  useSearchParams: () => searchParamsState.value,
}))

jest.mock('@open-mercato/core/modules/portal/lib/navigation', () => ({
  navigateWithPageReload: (...args: unknown[]) => navigateWithPageReloadMock(...args),
  replaceWithPageReload: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/spotIds', () => ({
  PortalInjectionSpots: { pageBefore: () => 'before', pageAfter: () => 'after' },
}))

import PortalLoginPage from '../frontend/[orgSlug]/portal/login/page'

describe('PortalLoginPage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    searchParamsState.value = new URLSearchParams()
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

  it('shows the org-not-found guard when tenantId is missing and never calls the API', async () => {
    portalContextState.tenant = { tenantId: undefined, organizationId: undefined, organizationName: undefined, loading: false, error: null }

    const { getByLabelText, getByRole, findByText } = renderWithProviders(<PortalLoginPage params={{ orgSlug: 'acme' }} />)
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'u@example.com' } })
    fireEvent.change(getByLabelText(/^password$/i), { target: { value: 'pw' } })
    await act(async () => {
      fireEvent.click(getByRole('button', { name: /sign in/i }))
    })

    await findByText(/organization not found/i)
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

  async function signIn(orgSlug = 'acme') {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } })
    const { getByLabelText, getByRole } = renderWithProviders(<PortalLoginPage params={{ orgSlug }} />)
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'u@example.com' } })
    fireEvent.change(getByLabelText(/^password$/i), { target: { value: 'pw12345' } })
    await act(async () => {
      fireEvent.click(getByRole('button', { name: /sign in/i }))
    })
    await waitFor(() => expect(navigateWithPageReloadMock).toHaveBeenCalledTimes(1))
    return navigateWithPageReloadMock.mock.calls[0][0]
  }

  it('lands on the dashboard after a password login without returnTo', async () => {
    await expect(signIn()).resolves.toBe('/acme/portal/dashboard')
  })

  it('lands on the portal page named by a safe returnTo after a password login', async () => {
    searchParamsState.value = new URLSearchParams({ returnTo: '/quotes/q-1' })
    await expect(signIn()).resolves.toBe('/acme/portal/quotes/q-1')
  })

  it.each(['//evil.example', '/\\evil.example', 'https://evil.example', '/../evil', '/%2F%2Fevil.example', '/login'])(
    'lands on the dashboard for the malicious returnTo %s',
    async (returnTo) => {
      searchParamsState.value = new URLSearchParams({ returnTo })
      await expect(signIn()).resolves.toBe('/acme/portal/dashboard')
    },
  )
})
