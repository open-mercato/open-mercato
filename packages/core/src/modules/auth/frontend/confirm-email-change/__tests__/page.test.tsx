/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ConfirmEmailChangePage from '../[token]/page'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, string>) => {
    if (!params) return fallback
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, v), fallback)
  },
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

const VALID_TOKEN = 'a'.repeat(64)

beforeEach(() => {
  jest.clearAllMocks()
})

describe('ConfirmEmailChangePage', () => {
  it('validates without mutating on mount and confirms only after explicit button click', async () => {
    mockApiCall
      .mockResolvedValueOnce({ ok: true, result: { ok: true, valid: true } })
      .mockResolvedValueOnce({ ok: true, result: { ok: true, email: 'new@example.test', redirect: '/login?tenant=t1' } })

    render(<ConfirmEmailChangePage params={{ token: VALID_TOKEN }} />)

    const button = await screen.findByRole('button', { name: 'Confirm new email address' })
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/auth/profile/email-change/validate',
      expect.objectContaining({ method: 'POST' }),
    )

    await act(async () => {
      fireEvent.click(button)
    })

    await waitFor(() => expect(screen.getByText('Email address updated')).toBeInTheDocument())
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(mockApiCall).toHaveBeenNthCalledWith(
      2,
      '/api/auth/profile/email-change/confirm',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ token: VALID_TOKEN }),
      }),
    )
    expect(screen.getByText(/new@example\.test/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute('href', '/login?tenant=t1')
  })

  it('renders invalid state when the validation endpoint rejects the token', async () => {
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { ok: true, valid: false } })

    render(<ConfirmEmailChangePage params={{ token: VALID_TOKEN }} />)

    expect(await screen.findByText('This confirmation link is no longer valid')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm new email address' })).not.toBeInTheDocument()
  })

  it('shows server errors when confirmation fails', async () => {
    mockApiCall
      .mockResolvedValueOnce({ ok: true, result: { ok: true, valid: true } })
      .mockResolvedValueOnce({ ok: false, result: { ok: false, error: 'Email already in use' } })

    render(<ConfirmEmailChangePage params={{ token: VALID_TOKEN }} />)
    const button = await screen.findByRole('button', { name: 'Confirm new email address' })

    await act(async () => {
      fireEvent.click(button)
    })

    expect(await screen.findByText('Email already in use')).toBeInTheDocument()
  })
})
