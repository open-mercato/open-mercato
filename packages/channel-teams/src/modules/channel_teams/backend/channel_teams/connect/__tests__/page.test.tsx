/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import ConnectTeamsAccountPage from '../page'

const mockApiCall = jest.fn()
const mockScopedHeaders = jest.fn()
const mockFlash = jest.fn()
const mockSurfaceConflict = jest.fn()
let mockToken: string | null

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mockToken ? { token: mockToken } : {}),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (headers: unknown, run: () => unknown) => {
    mockScopedHeaders(headers)
    return run()
  },
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => {
  const runMutation = ({ operation }: { operation: () => unknown }) => operation()
  return { useGuardedMutation: () => ({ runMutation, retryLastMutation: jest.fn() }) }
})
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceConflict(...args),
}))

const UPDATED_AT = '2026-12-02T10:00:00.000Z'
const preview = {
  ok: true,
  status: 200,
  result: { linkId: 'link-1', displayName: 'Ada Teams', expiresAt: UPDATED_AT, updatedAt: UPDATED_AT },
}

function respond(confirm: unknown) {
  mockApiCall.mockImplementation(async (url: string) => (url === '/api/channel_teams/link/confirm' ? confirm : preview))
}

describe('Connect Microsoft Teams confirm page', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockToken = 'one-time-token'
  })

  it('previews the account with a warning and confirms with the token and lock header', async () => {
    respond({ ok: true, status: 200, result: { ok: true } })
    renderWithProviders(<ConnectTeamsAccountPage />)

    expect(await screen.findByTestId('teams-link-display-name')).toHaveTextContent('Ada Teams')
    expect(screen.getByText(/your own Open Mercato notifications are sent to this Teams account/)).toBeInTheDocument()
    expect(mockApiCall).toHaveBeenCalledWith('/api/channel_teams/link?token=one-time-token')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm connection' }))
    expect(await screen.findByTestId('teams-link-success')).toBeInTheDocument()
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/channel_teams/link/confirm',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ token: 'one-time-token' }) }),
    )
    expect(Object.values(mockScopedHeaders.mock.calls[0][0])).toEqual([UPDATED_AT])
    expect(mockFlash).toHaveBeenCalledWith('Microsoft Teams connected.', 'success')
  })

  it('confirms with Cmd+Enter', async () => {
    respond({ ok: true, status: 200, result: { ok: true } })
    renderWithProviders(<ConnectTeamsAccountPage />)

    await screen.findByTestId('teams-link-preview')
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
    expect(await screen.findByTestId('teams-link-success')).toBeInTheDocument()
  })

  it('explains an invalid or expired token', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 404, result: { error: 'not_found' } })
    renderWithProviders(<ConnectTeamsAccountPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid, expired or already used/)
    expect(screen.queryByRole('button', { name: 'Confirm connection' })).not.toBeInTheDocument()
  })

  it('tells the user to reopen the Teams link when the token is missing', async () => {
    mockToken = null
    renderWithProviders(<ConnectTeamsAccountPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent(/has no connect token/)
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it.each([
    [404, { error: 'not_found' }, /invalid, expired or already used/],
    [409, { error: 'already_linked' }, /already connected to another user/],
  ])('explains a %s confirm response', async (status, result, message) => {
    respond({ ok: false, status, result })
    renderWithProviders(<ConnectTeamsAccountPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm connection' }))
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.queryByTestId('teams-link-preview')).not.toBeInTheDocument()
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('surfaces a stale confirm as a record conflict and reloads the preview', async () => {
    const body = { code: 'optimistic_lock_conflict' }
    respond({ ok: false, status: 409, result: body })
    mockSurfaceConflict.mockReturnValue(true)
    renderWithProviders(<ConnectTeamsAccountPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm connection' }))
    await waitFor(() =>
      expect(mockSurfaceConflict).toHaveBeenCalledWith({ status: 409, body }, expect.any(Function), expect.anything()),
    )
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(3))
  })
})
