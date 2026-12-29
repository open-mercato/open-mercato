/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const replaceWithPageReloadMock = jest.fn()
const searchParamsState: { token: string | null } = { token: 'magic-token-123' }

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (key: string) => (key === 'token' ? searchParamsState.token : null) }),
}))

jest.mock('@open-mercato/core/modules/portal/lib/navigation', () => ({
  replaceWithPageReload: (...args: unknown[]) => replaceWithPageReloadMock(...args),
}))

import PortalMagicLinkPage from '../frontend/[orgSlug]/portal/magic-link/page'

describe('PortalMagicLinkPage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    searchParamsState.token = 'magic-token-123'
  })

  const submit = async () => {
    const rendered = renderWithProviders(<PortalMagicLinkPage params={{ orgSlug: 'acme' }} />)
    await act(async () => {
      fireEvent.click(rendered.getByRole('button', { name: 'Sign in' }))
    })
    await waitFor(() => expect(apiCallMock).toHaveBeenCalled())
    return rendered
  }

  it('verifies the token and replaces the page with the dashboard on success', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } })

    await submit()

    expect(apiCallMock).toHaveBeenCalledWith(
      '/api/customer_accounts/magic-link/verify',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ token: 'magic-token-123' }) }),
    )
    await waitFor(() => expect(replaceWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/dashboard'))
  })

  it('follows the second-factor redirect when mfa_required is returned', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { ok: true, mfa_required: true, mfa_step: 'challenge', redirect: '/acme/portal/mfa/challenge' },
    })

    const { queryByText } = await submit()

    await waitFor(() => expect(replaceWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/mfa/challenge'))
    expect(replaceWithPageReloadMock).toHaveBeenCalledTimes(1)
    expect(queryByText(/invalid or has expired/i)).toBeNull()
  })

  it('ignores an unsafe second-factor redirect and keeps the dashboard navigation', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { ok: true, mfa_required: true, redirect: '//evil.example/phish' },
    })

    await submit()

    await waitFor(() => expect(replaceWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/dashboard'))
    expect(replaceWithPageReloadMock).not.toHaveBeenCalledWith('//evil.example/phish')
  })

  it('renders the invalid-token message when verification fails', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 400, result: { ok: false } })

    const { findByText } = await submit()

    await findByText(/invalid or has expired/i)
    expect(replaceWithPageReloadMock).not.toHaveBeenCalled()
  })

  it('renders the translated server message instead of the invalid-link text on HTTP 503', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      result: { ok: false, error: 'Sign-in is temporarily unavailable. Go to the sign-in page and start again in a moment.' },
    })

    const { findByText, queryByText } = await submit()

    await findByText('Sign-in is temporarily unavailable. Go to the sign-in page and start again in a moment.')
    expect(queryByText(/invalid or has expired/i)).toBeNull()
    expect(replaceWithPageReloadMock).not.toHaveBeenCalled()
  })

  it('falls back to the generic sign-in error on HTTP 503 without a server message', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 503, result: { ok: false } })

    const { findByText, queryByText } = await submit()

    await findByText(/sign-in failed\. please try again\./i)
    expect(queryByText(/invalid or has expired/i)).toBeNull()
  })
})
